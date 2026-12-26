import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { terminalInputChunks } from '../../workbench/src/model/terminal-stream.ts';
import { terminalTabNumbers } from '../src/terminal-tabs.ts';
import { loggedOutput } from './helpers/terminal-log.mjs';
import {
  TerminalManager,
  type TerminalEvent,
  type TerminalManagerOptions,
  type TerminalSnapshot,
} from '../src/workspace/terminal.ts';

const owner = 'human:test-workspace';
const unix = process.platform !== 'win32';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const node = (script: string) =>
  `${quote(process.execPath)} -e ${quote(script)}\r`;

async function wait(
  check: () => boolean | Promise<boolean>,
  description: string,
  timeout = 8000,
) {
  const deadline = Date.now() + timeout;
  while (!(await check())) {
    if (Date.now() >= deadline) throw Error(`timed out: ${description}`);
    await delay(15);
  }
}

async function setup(
  t: TestContext,
  overrides: Partial<TerminalManagerOptions> = {},
  callback?: (event: TerminalEvent) => void | Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), 'circle-pty-'));
  const workspace = join(root, 'workspace');
  const logRoot = join(root, 'logs');
  const home = join(root, 'home');
  await mkdir(workspace);
  await mkdir(home);
  const events: TerminalEvent[] = [];
  const options: TerminalManagerOptions = {
    workspaceRoot: workspace,
    logRoot,
    shellAllowlist: ['/bin/sh'],
    env: {
      HOME: home,
      PS1: 'CIRCLE_TEST> ',
      HISTFILE: '/dev/null',
      ENV: '/dev/null',
    },
    stopGraceMs: 150,
    ...overrides,
  };
  const manager = new TerminalManager(options, async (event) => {
    events.push(event);
    await callback?.(event);
  });
  t.after(async () => {
    await manager.dispose();
    await rm(root, { recursive: true, force: true });
  });
  return { manager, root, workspace, logRoot, events, options };
}

async function disableEcho(
  manager: TerminalManager,
  log: TerminalEvent[],
  terminal: TerminalSnapshot,
) {
  await manager.write(
    owner,
    terminal.id,
    "stty -echo; printf '__ECHO_OFF__\\n'\r",
  );
  await wait(
    () => log.some((event) => event.data?.includes('__ECHO_OFF__\r\n')),
    'disable command echo',
    // A shell starts slowly while the whole desktop suite runs on CI.
    20000,
  );
}

async function shell(
  manager: TerminalManager,
  log: TerminalEvent[],
): Promise<TerminalSnapshot> {
  const terminal = await manager.create({ owner, sessionId: 'session-a' });
  await disableEcho(manager, log, terminal);
  return terminal;
}

function terminalOutput(events: TerminalEvent[], terminalId: string) {
  return events
    .filter((event) => event.terminalId === terminalId)
    .map((event) => event.data ?? '')
    .join('');
}

test(
  'real PTY accepts interactive input and reports both terminal streams',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const terminal = await shell(manager, events);
    await manager.write(
      owner,
      terminal.id,
      node(
        "console.log('TTY:'+process.stdin.isTTY+':'+process.stdout.isTTY); process.stdin.once('data',d=>{console.log('READ:'+d.toString().trim());process.exit(0)})",
      ),
    );
    await wait(
      () => events.some((event) => event.data?.includes('TTY:true:true')),
      'real isTTY',
    );
    await manager.write(owner, terminal.id, 'hello terminal\r');
    await wait(
      () => events.some((event) => event.data?.includes('READ:hello terminal')),
      'actual stdin delivery',
    );
    await manager.write(owner, terminal.id, "printf 'SHELL_STILL_ALIVE\\n'\r");
    await wait(
      () => events.some((event) => event.data?.includes('SHELL_STILL_ALIVE')),
      'shell remains available',
    );
    assert.equal((await manager.list(owner))[0]!.status, 'running');
  },
);

test(
  'resize reaches the real PTY and Ctrl+C interrupts foreground command without ending shell',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const terminal = await shell(manager, events);
    await manager.resize(owner, terminal.id, 119, 37);
    await manager.write(owner, terminal.id, 'stty size\r');
    await wait(
      () => events.some((event) => /37 119/.test(event.data ?? '')),
      'PTY resize',
    );
    await manager.write(
      owner,
      terminal.id,
      node("console.log('COMMAND_WAITING');setInterval(()=>{},1000)"),
    );
    await wait(
      () => events.some((event) => event.data?.includes('COMMAND_WAITING')),
      'foreground running',
    );
    const request = await manager.signal(owner, terminal.id, 'SIGINT');
    assert.equal(request.status, 'running');
    await manager.write(owner, terminal.id, "printf 'AFTER_INTERRUPT\\n'\r");
    await wait(
      () => events.some((event) => event.data?.includes('AFTER_INTERRUPT')),
      'shell returned after interrupt',
    );
    assert.equal(
      events.some((event) => event.kind === 'exit'),
      false,
    );
  },
);

test(
  'large multilingual paste crosses bounded input messages without losing bytes',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const terminal = await shell(manager, events);
    const payload = '😃中'.repeat(50000);
    const expected = createHash('sha256').update(payload).digest('hex');
    const script = `let b=Buffer.alloc(0);process.stdin.setRawMode(true);console.log('INPUT_READY');process.stdin.on('data',d=>{b=Buffer.concat([b,d]);if(b.length>=${Buffer.byteLength(payload)}){console.log('INPUT_SHA:'+require('node:crypto').createHash('sha256').update(b).digest('hex'));process.stdin.setRawMode(false);process.exit(0)}})`;
    await manager.write(owner, terminal.id, node(script));
    await wait(
      () => events.some((event) => event.data?.includes('INPUT_READY')),
      'raw input reader',
    );
    for (const part of terminalInputChunks(payload))
      await manager.write(owner, terminal.id, part);
    await wait(
      () =>
        events.some((event) => event.data?.includes(`INPUT_SHA:${expected}`)),
      'large input actual checksum',
    );
  },
);

test(
  'real exit code and stop requests are distinct and ordered',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const terminal = await shell(manager, events);
    await manager.write(owner, terminal.id, 'exit 7\r');
    await wait(
      async () => (await manager.list(owner))[0]?.status === 'exited',
      'shell exit',
    );
    const stopped = await manager.close(owner, terminal.id);
    assert.equal(stopped.exitCode, 7);
    assert.equal(stopped.signal, undefined);
    assert.equal(stopped.requestedSignal, undefined);
    const replay = await manager.replay(owner, terminal.id);
    assert.equal(replay.events.at(-1)?.kind, 'exit');
    assert.equal(replay.events.at(-1)?.snapshot?.exitCode, 7);
    assert.ok(events.every((event, index) => event.sequence === index + 1));
    await assert.rejects(
      manager.write(owner, terminal.id, 'anything'),
      /not running/,
    );
  },
);

test(
  'owner, directory and shell boundaries are enforced before any process is started',
  { skip: !unix },
  async (t) => {
    const { manager, workspace, root } = await setup(t);
    const terminal = await manager.create({ owner, sessionId: 'session-a' });
    assert.deepEqual(await manager.list('other-owner'), []);
    await assert.rejects(
      manager.write('other-owner', terminal.id, 'echo leak\r'),
      /not found/,
    );
    await assert.rejects(
      manager.resize('other-owner', terminal.id, 80, 24),
      /not found/,
    );
    await assert.rejects(
      manager.replay('other-owner', terminal.id),
      /not found/,
    );
    await assert.rejects(
      manager.close('other-owner', terminal.id),
      /not found/,
    );
    await assert.rejects(
      manager.create({ owner, sessionId: 'a', cwd: root }),
      /outside/,
    );
    const outside = join(root, 'outside');
    await mkdir(outside);
    await symlink(outside, join(workspace, 'escape'));
    await assert.rejects(
      manager.create({ owner, sessionId: 'a', cwd: join(workspace, 'escape') }),
      /outside/,
    );
    await assert.rejects(
      manager.create({ owner, sessionId: 'a', shell: '/usr/bin/env' }),
      /not allowed/,
    );
    await assert.rejects(
      manager.create({ owner, sessionId: 'a', args: ['-c', 'echo bypass'] }),
      /startup flags/,
    );
    await assert.rejects(
      manager.resize(owner, terminal.id, 0, 24),
      /dimensions/,
    );
    await assert.rejects(
      manager.write(owner, terminal.id, 'a'.repeat(300000)),
      /too large/,
    );
  },
);

test(
  'complete logs replay beyond the bounded ring and survive application restart',
  { skip: !unix },
  async (t) => {
    const { manager, logRoot, events, options } = await setup(t, {
      ringBytes: 32768,
    });
    const terminal = await shell(manager, events);
    const expected = Array.from(
      { length: 2000 },
      (_, index) =>
        `ROW_${String(index).padStart(4, '0')}_${'x'.repeat(160)}😃`,
    ).join('\r\n');
    await manager.write(
      owner,
      terminal.id,
      node(
        "for(let i=0;i<2000;i++)console.log('ROW_'+String(i).padStart(4,'0')+'_'+'x'.repeat(160)+'😃');console.log('LOG_COMPLETE')",
      ),
    );
    await wait(
      () => events.some((event) => event.data?.includes('LOG_COMPLETE')),
      'large output',
    );
    await manager.close(owner, terminal.id);
    // A terminal under load can end a line with two carriage returns
    const lines = (text: string) => text.replace(/\r+\n/g, '\r\n');
    const raw = lines(await loggedOutput(logRoot, terminal.id));
    let evidence: string | undefined;
    if (
      !raw.includes(expected) &&
      process.env.CIRCLE_NATIVE_TEST_PROGRESS_DIR
    ) {
      const directory = process.env.CIRCLE_NATIVE_TEST_PROGRESS_DIR;
      await mkdir(directory, { recursive: true });
      evidence = join(directory, `full-log-${process.platform}-${terminal.id}`);
      const offset = raw.indexOf('ROW_0000_');
      let firstMismatch = 0;
      while (
        firstMismatch < expected.length &&
        raw[offset + firstMismatch] === expected[firstMismatch]
      )
        firstMismatch++;
      await Promise.all([
        writeFile(evidence + '.raw.log', raw),
        writeFile(evidence + '.expected.log', expected),
        writeFile(evidence + '.events.json', JSON.stringify(events, null, 2)),
        writeFile(
          evidence + '.json',
          JSON.stringify(
            {
              terminal,
              stopped: (await manager.list(owner)).find(
                (item) => item.id === terminal.id,
              ),
              expectedBytes: Buffer.byteLength(expected),
              actualBytes: Buffer.byteLength(raw),
              expectedSha256: createHash('sha256')
                .update(expected)
                .digest('hex'),
              actualSha256: createHash('sha256').update(raw).digest('hex'),
              actualRows: raw.match(/ROW_\d{4}_/g),
              firstRowOffset: offset,
              firstMismatch,
              expectedContext: expected.slice(
                Math.max(0, firstMismatch - 80),
                firstMismatch + 80,
              ),
              actualContext: raw.slice(
                Math.max(0, offset + firstMismatch - 80),
                offset + firstMismatch + 80,
              ),
            },
            null,
            2,
          ),
        ),
      ]);
    }
    assert.ok(
      raw.includes(expected),
      evidence
        ? `complete raw output mismatch; original evidence: ${evidence}`
        : 'complete raw output must include all 2000 expected rows',
    );
    let cursor = 0;
    let text = '';
    const sequences: number[] = [];
    for (;;) {
      const replay = await manager.replay(owner, terminal.id, cursor, 7);
      for (const event of replay.events) {
        text += event.kind === 'data' ? (event.data ?? '') : '';
        sequences.push(event.sequence);
      }
      cursor = replay.nextSequence;
      if (!replay.hasMore) break;
    }
    assert.ok(lines(text).includes(expected));
    assert.equal(new Set(sequences).size, sequences.length);
    assert.ok(sequences.every((value, index) => value === index + 1));
    await manager.dispose();
    const restored = new TerminalManager(options, () => undefined);
    t.after(() => restored.dispose());
    const saved = (await restored.list(owner))[0]!;
    assert.equal(saved.status, 'exited');
    assert.equal(saved.id, terminal.id);
    const first = await restored.replay(owner, terminal.id, 0, 5);
    assert.equal(first.events[0]?.kind, 'created');
    assert.equal(first.hasMore, true);
    assert.deepEqual(await restored.list('other-owner'), []);
  },
);

test(
  'output with the line separators of Unicode in it is read back from the log whole',
  { skip: !unix },
  async (t) => {
    const { manager, logRoot, events, options } = await setup(t);
    const terminal = await shell(manager, events);
    const text = 'one\u2028two\u2029three\u0085four';
    await writeFile(join(options.workspaceRoot, 'text'), text);
    for (const part of ['BEFORE', 'AFTER'])
      await manager.write(owner, terminal.id, `cat text; echo; echo ${part}\r`);
    await wait(
      async () => (await loggedOutput(logRoot, terminal.id)).includes('AFTER'),
      'the output',
    );
    await manager.dispose();
    // The next run of the application has only the log
    const next = new TerminalManager(options, () => undefined);
    t.after(() => next.dispose());
    const page = await next.replay(owner, terminal.id);
    assert.deepEqual(
      page.events.map(({ sequence }) => sequence),
      page.events.map((_, index) => index + 1),
    );
    assert.equal(page.nextSequence, page.snapshot.lastSequence);
    const printed = terminalOutput(page.events, terminal.id);
    assert.equal(printed.split(text).length, 3);
    assert.match(printed.slice(printed.lastIndexOf(text)), /AFTER/);
  },
);

test(
  'a log that was cut off within its last line ends where it can be read to',
  { skip: !unix },
  async (t) => {
    const { manager, logRoot, options } = await setup(t);
    const { id } = await manager.create({ owner, sessionId: 'session-a' });
    await manager.dispose();
    const log = join(logRoot, id, 'events.jsonl');
    const { length } = await readFile(log);
    // Its last line feed, and more of the line
    for (const cut of [1, 20]) {
      await truncate(log, length - cut);
      const next = new TerminalManager(options, () => undefined);
      const { nextSequence, snapshot } = await next.replay(owner, id);
      assert.ok(nextSequence > 0);
      assert.equal(snapshot.lastSequence, nextSequence);
      await next.dispose();
    }
  },
);

test(
  'slow or failed views preserve full output and do not kill the shell',
  { skip: !unix },
  async (t) => {
    let delayed = 0;
    const { manager, logRoot, events } = await setup(
      t,
      { eventHighWaterBytes: 32768, ringBytes: 32768 },
      async (event) => {
        if (event.kind === 'data') {
          delayed++;
          await delay(3);
          if (delayed === 2) throw Error('renderer reloaded');
        }
      },
    );
    const terminal = await shell(manager, events);
    await manager.write(
      owner,
      terminal.id,
      node("process.stdout.write('START'+('😃'.repeat(100000))+'END\\n')"),
    );
    await wait(
      async () => (await loggedOutput(logRoot, terminal.id)).includes('END'),
      'output under backpressure',
    );
    await manager.close(owner, terminal.id);
    const text = await loggedOutput(logRoot, terminal.id);
    assert.ok(text.includes('START' + '😃'.repeat(100000) + 'END'));
    assert.equal(text.includes('\uFFFD'), false);
    assert.ok(delayed > 2);
  },
);

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function portAvailable(port: number): Promise<boolean> {
  const server = createServer();
  return new Promise<boolean>((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

test(
  'restarting a shell in place keeps its tab number',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const only = await manager.create({ owner, sessionId: 'session-a' });
    assert.equal(only.tabNumber, 1);
    await manager.signal(owner, only.id, 'SIGKILL');
    await wait(
      async () =>
        (await manager.list(owner)).find((item) => item.id === only.id)
          ?.status === 'exited',
      'the only shell exited',
    );
    const restarted = await manager.restart(owner, only.id);
    assert.equal(restarted.tabNumber, 1);
    assert.equal(restarted.restartOf, only.id);
    const afterOnly = await manager.list(owner);
    assert.equal(terminalTabNumbers(afterOnly).get(restarted.id), 1);
    assert.equal(terminalTabNumbers(afterOnly).has(only.id), false);
    assert.equal(afterOnly.find((item) => item.id === only.id)?.hidden, true);
    const second = await manager.create({ owner, sessionId: 'session-a' });
    assert.equal(second.tabNumber, 2);
    await manager.signal(owner, second.id, 'SIGKILL');
    await wait(
      async () =>
        (await manager.list(owner)).find((item) => item.id === second.id)
          ?.status === 'exited',
      'the second shell exited',
    );
    const kept = await manager.restart(owner, second.id);
    assert.equal(kept.tabNumber, 2);
    const numbers = terminalTabNumbers(await manager.list(owner));
    assert.equal(numbers.get(restarted.id), 1);
    assert.equal(numbers.get(kept.id), 2);
    assert.equal(numbers.has(second.id), false);
  },
);

test(
  'closing the only shell frees its number for the next one',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const first = await manager.create({ owner, sessionId: 'session-a' });
    assert.equal(first.tabNumber, 1);
    const second = await manager.create({ owner, sessionId: 'session-a' });
    assert.equal(second.tabNumber, 2);
    await manager.hide(owner, first.id);
    // The shell that is still open keeps 2. Number 1 is free, but this tab
    // is not renamed.
    assert.equal(
      terminalTabNumbers(await manager.list(owner)).get(second.id),
      2,
    );
    await manager.hide(owner, second.id);
    const hidden = (await manager.list(owner)).find(
      (item) => item.id === second.id,
    );
    assert.equal(hidden?.hidden, true);
    assert.equal(hidden?.tabNumber, undefined);
    const created = await manager.create({ owner, sessionId: 'session-a' });
    assert.equal(created.tabNumber, 1);
    assert.equal(
      terminalTabNumbers(await manager.list(owner)).get(created.id),
      1,
    );
  },
);

test(
  'resizing a shell that has exited is not a failure',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const shell = await manager.create({ owner, sessionId: 'session-a' });
    await manager.signal(owner, shell.id, 'SIGKILL');
    await wait(
      async () =>
        (await manager.list(owner)).find((item) => item.id === shell.id)
          ?.status === 'exited',
      'the shell exited',
    );
    const resized = await manager.resize(owner, shell.id, 100, 40);
    assert.equal(resized.status, 'exited');
    assert.equal(resized.cols, shell.cols);
    await assert.rejects(
      manager.write(owner, shell.id, 'exit\r'),
      /terminal is not running/,
    );
  },
);

test(
  'service readiness, stopping and restart are proven by the real port lifecycle',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const terminal = await shell(manager, events);
    const port = await freePort();
    const command = node(
      `require('node:http').createServer((q,s)=>s.end('ok')).listen(${port},'127.0.0.1',()=>console.log('SERVICE_READY'))`,
    );
    await manager.write(owner, terminal.id, command);
    await wait(
      () => events.some((event) => event.data?.includes('SERVICE_READY')),
      'real service ready',
    );
    assert.equal(await portAvailable(port), false);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'ok');
    await manager.close(owner, terminal.id);
    await wait(() => portAvailable(port), 'service port released');
    const restarted = await manager.restart(owner, terminal.id);
    assert.equal(restarted.restartOf, terminal.id);
    assert.notEqual(restarted.id, terminal.id);
    assert.equal(
      await portAvailable(port),
      true,
      'restart must not silently replay the previous command',
    );
    await disableEcho(manager, events, restarted);
    await manager.write(owner, restarted.id, command);
    await wait(
      () => terminalOutput(events, restarted.id).includes('SERVICE_READY\r\n'),
      'service ready after explicit restart input',
    );
    assert.equal(await portAvailable(port), false);
    assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'ok');
    await manager.close(owner, restarted.id);
    await wait(() => portAvailable(port), 'restarted service released');
  },
);

test(
  'restoring an unconfirmed old process never reexecutes commands or signals an old PID',
  { skip: !unix },
  async (t) => {
    const { manager, options, logRoot } = await setup(t);
    const terminal = await manager.create({ owner, sessionId: 'session-a' });
    await manager.close(owner, terminal.id);
    const path = join(logRoot, terminal.id, 'metadata.json');
    const metadata = JSON.parse(
      await readFile(path, 'utf8'),
    ) as TerminalSnapshot;
    metadata.status = 'running';
    metadata.pid = process.pid;
    const lastSequence = metadata.lastSequence;
    metadata.lastSequence = 0;
    await writeFile(path, JSON.stringify(metadata));
    await appendFile(
      join(logRoot, terminal.id, 'events.jsonl'),
      '{"sequence":999999',
    );
    const restored = new TerminalManager(options, () => undefined);
    t.after(() => restored.dispose());
    const saved = (await restored.list(owner))[0]!;
    assert.equal(saved.status, 'interrupted');
    assert.equal(saved.pid, undefined);
    assert.equal(saved.lastSequence, lastSequence);
    assert.match(saved.error!, /not confirmed/);
    await restored.close(owner, terminal.id);
  },
);

test(
  'closing owns only its PTY descendants, including background jobs that ignore graceful stop',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const terminal = await shell(manager, events);
    const port = await freePort();
    const unrelated = createServer();
    await new Promise<void>((resolve) =>
      unrelated.listen(0, '127.0.0.1', resolve),
    );
    const unrelatedPort = (unrelated.address() as { port: number }).port;
    t.after(
      () => new Promise<void>((resolve) => unrelated.close(() => resolve())),
    );
    const script = `process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});require('node:net').createServer().listen(${port},'127.0.0.1',()=>console.log('BACKGROUND_READY'))`;
    await manager.write(
      owner,
      terminal.id,
      `${quote(process.execPath)} -e ${quote(script)} &\r`,
    );
    await wait(
      () =>
        terminalOutput(events, terminal.id).includes('BACKGROUND_READY\r\n'),
      'background port ready',
    );
    assert.equal(await portAvailable(port), false);
    const stopped = await manager.close(owner, terminal.id);
    assert.equal(stopped.status, 'exited');
    assert.equal(await portAvailable(port), true);
    assert.equal(await portAvailable(unrelatedPort), false);
  },
);

test(
  'parallel owners remain independent and create limits include in-flight creation',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t, { maxActive: 2 });
    const results = await Promise.allSettled([
      manager.create({ owner, sessionId: 'session-a' }),
      manager.create({ owner: 'session-b', sessionId: 'session-b' }),
      manager.create({ owner: 'session-c', sessionId: 'session-c' }),
    ]);
    assert.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      2,
    );
    assert.equal(
      results.filter((result) => result.status === 'rejected').length,
      1,
    );
    const a = (await manager.list(owner))[0]!;
    const b = (await manager.list('session-b'))[0]!;
    await manager.close(owner, a.id);
    assert.equal((await manager.list('session-b'))[0]!.status, 'running');
    await manager.write('session-b', b.id, 'exit\r');
    await wait(
      async () => (await manager.list('session-b'))[0]?.status === 'exited',
      'independent shell exits',
    );
  },
);

test(
  'managed service readiness checks real HTTP and restart retains service identity and exact argv',
  { skip: !unix },
  async (t) => {
    const { manager, workspace, events } = await setup(t);
    const port = await freePort();
    const marker = 'spaces "quotes" $HOME $(not-a-command)';
    const script = join(workspace, 'service.cjs');
    await writeFile(
      script,
      `const [port,value]=process.argv.slice(2);require('node:http').createServer((q,s)=>s.end(value)).listen(Number(port),'127.0.0.1',()=>{process.stdout.write('SERVICE_');setTimeout(()=>console.log('READY'),20)})`,
    );
    const original = await manager.create({
      owner,
      sessionId: 'service-session',
      label: 'web preview',
      command: { file: process.execPath, args: [script, String(port), marker] },
      readiness: { pattern: 'SERVICE_READY', port, timeoutMs: 3000 },
    });
    await wait(
      async () =>
        (await manager.list(owner)).find((item) => item.id === original.id)
          ?.serviceState === 'ready',
      'managed service ready',
    );
    const ready = (await manager.list(owner)).find(
      (item) => item.id === original.id,
    )!;
    assert.equal(ready.readiness?.matchedPattern, true);
    assert.equal(ready.readiness?.portOpen, true);
    assert.ok(ready.readiness?.readyAt);
    assert.equal(
      await (await fetch(`http://127.0.0.1:${port}`)).text(),
      marker,
    );
    const restarted = await manager.restart(owner, original.id);
    assert.equal(restarted.serviceId, original.serviceId);
    assert.notEqual(restarted.epoch, original.epoch);
    assert.notEqual(restarted.id, original.id);
    assert.deepEqual(restarted.command, original.command);
    await wait(
      async () =>
        (await manager.list(owner)).find((item) => item.id === restarted.id)
          ?.serviceState === 'ready',
      'service automatically ready after restart',
    );
    assert.equal(
      await (await fetch(`http://127.0.0.1:${port}`)).text(),
      marker,
    );
    const old = (await manager.list(owner)).find(
      (item) => item.id === original.id,
    )!;
    assert.equal(old.serviceState, 'stopped');
    assert.ok(old.exitReason);
    const stopped = await manager.close(owner, restarted.id);
    assert.equal(stopped.serviceState, 'stopped');
    assert.equal(await portAvailable(port), true);
    assert.equal(events.filter((event) => event.kind === 'ready').length, 2);
  },
);

test(
  'readiness timeout is explicit while the owned service remains available to stop',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const port = await freePort();
    const service = await manager.create({
      owner,
      sessionId: 'service-session',
      command: {
        file: process.execPath,
        args: ['-e', "console.log('READY');setInterval(()=>{},1000)"],
      },
      // Long enough for Node to start and print READY on a slow runner; the
      // port never opens.
      readiness: { pattern: 'READY', port, timeoutMs: 2000 },
    });
    await wait(
      async () => (await manager.list(owner))[0]?.readiness?.state === 'failed',
      'readiness timeout',
    );
    const failed = (await manager.list(owner))[0]!;
    assert.equal(failed.status, 'running');
    assert.equal(failed.serviceState, 'failed');
    assert.equal(failed.readiness?.matchedPattern, true);
    assert.equal(failed.readiness?.portOpen, false);
    assert.match(failed.readiness!.error!, /2000ms/);
    await manager.close(owner, service.id);
  },
);

test(
  'port conflicts, command shape and early process failures have real distinct outcomes',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const server = createServer();
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    t.after(
      () => new Promise<void>((resolve) => server.close(() => resolve())),
    );
    const port = (server.address() as { port: number }).port;
    await assert.rejects(
      manager.create({
        owner,
        sessionId: 'a',
        command: { file: process.execPath },
        readiness: { port },
      }),
      /already in use/,
    );
    assert.equal((await manager.list(owner)).length, 0);
    assert.equal(await portAvailable(port), false);
    await assert.rejects(
      manager.create({
        owner,
        sessionId: 'a',
        command: { file: process.execPath },
        shell: '/bin/sh',
      }),
      /either/,
    );
    await assert.rejects(
      manager.create({
        owner,
        sessionId: 'a',
        command: { file: process.execPath },
        readiness: { pattern: '' },
      }),
      /pattern/,
    );
    const failed = await manager.create({
      owner,
      sessionId: 'a',
      command: { file: process.execPath, args: ['-e', 'process.exit(3)'] },
      readiness: { pattern: 'NEVER' },
    });
    await wait(
      async () => (await manager.list(owner))[0]?.status === 'exited',
      'early process exit',
    );
    const actual = await manager.close(owner, failed.id);
    assert.equal(actual.serviceState, 'failed');
    assert.equal(actual.exitReason, 'exit 3');
    assert.match(actual.readiness!.error!, /before readiness/);
  },
);

test(
  'an explicit interrupt cancels a pending readiness check instead of reporting service failure',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const service = await manager.create({
      owner,
      sessionId: 'service-session',
      command: {
        file: process.execPath,
        args: ['-e', "console.log('SERVICE_LIVE');setInterval(()=>{},1000)"],
      },
      readiness: { pattern: 'NEVER', timeoutMs: 3000 },
    });
    await wait(
      () => events.some((event) => event.data?.includes('SERVICE_LIVE')),
      'service actually started',
    );
    await manager.signal(owner, service.id, 'SIGINT');
    await wait(
      async () => (await manager.list(owner))[0]?.status === 'exited',
      'service actually interrupted',
    );
    const stopped = await manager.close(owner, service.id);
    assert.equal(stopped.serviceState, 'stopped');
    assert.equal(stopped.readiness?.state, 'cancelled');
    assert.equal(stopped.readiness?.error, undefined);
  },
);

test(
  'localhost services listening only on IPv6 can become ready',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const probe = createServer();
    try {
      await new Promise<void>((resolve, reject) => {
        probe.once('error', reject);
        probe.listen(0, '::1', resolve);
      });
    } catch {
      t.skip('IPv6 loopback is unavailable');
      return;
    }
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const service = await manager.create({
      owner,
      sessionId: 'ipv6-service',
      command: {
        file: process.execPath,
        args: [
          '-e',
          `require('node:http').createServer((q,s)=>s.end('ipv6')).listen(${port},'::1',()=>console.log('IPV6_READY'))`,
        ],
      },
      readiness: { port, pattern: 'IPV6_READY', timeoutMs: 3000 },
    });
    await wait(
      async () => (await manager.list(owner))[0]?.serviceState === 'ready',
      'IPv6-only service ready',
    );
    assert.equal(await (await fetch(`http://[::1]:${port}`)).text(), 'ipv6');
    await manager.close(owner, service.id);
  },
);

test(
  'a slow service can recover to ready after a reported timeout without being restarted',
  { skip: !unix },
  async (t) => {
    const { manager, events } = await setup(t);
    const port = await freePort();
    const service = await manager.create({
      owner,
      sessionId: 'late-service',
      command: {
        file: process.execPath,
        args: [
          '-e',
          `setTimeout(()=>require('node:http').createServer((q,s)=>s.end('late ready')).listen(${port},'127.0.0.1',()=>console.log('LATE_READY')),400)`,
        ],
      },
      readiness: { port, pattern: 'LATE_READY', timeoutMs: 100 },
    });
    await wait(
      async () => (await manager.list(owner))[0]?.readiness?.state === 'failed',
      'visible readiness timeout',
    );
    await wait(
      async () => (await manager.list(owner))[0]?.readiness?.state === 'ready',
      'late actual readiness',
    );
    const actual = (await manager.list(owner))[0]!;
    assert.equal(actual.pid, service.pid);
    assert.equal(actual.id, service.id);
    assert.equal(actual.readiness?.error, undefined);
    assert.equal(actual.serviceState, 'ready');
    assert.equal(events.filter((event) => event.kind === 'created').length, 1);
    assert.equal(
      await (await fetch(`http://127.0.0.1:${port}`)).text(),
      'late ready',
    );
    await manager.close(owner, service.id);
    assert.equal(await portAvailable(port), true);
  },
);

test(
  'trusted per-launch environment preserves debugger bootloader, null removals, exact argv and stdin without entering history',
  { skip: !unix },
  async (t) => {
    const { manager, workspace, logRoot, options } = await setup(t, {
      env: {
        CIRCLE_PTY_REMOVE: 'inherited',
        CIRCLE_PTY_OVERRIDE: 'manager',
        NODE_OPTIONS: '--no-warnings',
      },
    });
    const bootloader = join(workspace, 'debug bootloader.cjs');
    await writeFile(bootloader, 'global.__circleDebugBootloader=true;\n');
    const script =
      "console.log(JSON.stringify({argv:process.argv.slice(1),boot:global.__circleDebugBootloader===true,removed:process.env.CIRCLE_PTY_REMOVE??null,override:process.env.CIRCLE_PTY_OVERRIDE,added:process.env.CIRCLE_PTY_ADDED}));process.stdin.once('data',data=>{console.log('STDIN:'+data.toString().trim());process.exit(0)});";
    const env = {
      NODE_OPTIONS: `--require ${JSON.stringify(bootloader)}`,
      CIRCLE_PTY_REMOVE: null,
      CIRCLE_PTY_OVERRIDE: 'launch',
      CIRCLE_PTY_ADDED: 'per-launch',
    };
    const terminal = await manager.create({
      owner,
      sessionId: 'session-debug',
      cwd: workspace,
      command: {
        file: process.execPath,
        args: ['-e', script, '', 'space argument', ''],
      },
      env,
    });
    await wait(
      async () =>
        (await loggedOutput(logRoot, terminal.id)).includes('"boot":true'),
      'debug bootloader output',
    );
    await manager.write(owner, terminal.id, 'typed through PTY\r');
    await wait(
      async () =>
        (await manager.list(owner)).find((s) => s.id === terminal.id)
          ?.status === 'exited',
      'debug stdin exit',
    );
    const output = await loggedOutput(logRoot, terminal.id);
    assert.ok(
      output.includes(
        JSON.stringify({
          argv: ['', 'space argument', ''],
          boot: true,
          removed: null,
          override: 'launch',
          added: 'per-launch',
        }),
      ),
      output,
    );
    assert.ok(output.includes('STDIN:typed through PTY'));
    const metadata = await readFile(
      join(logRoot, terminal.id, 'metadata.json'),
      'utf8',
    );
    assert.equal(metadata.includes(bootloader), false);
    assert.equal(metadata.includes('NODE_OPTIONS'), false);
    assert.equal(
      JSON.stringify(await manager.list(owner)).includes('NODE_OPTIONS'),
      false,
    );
    const restarted = await manager.restart(owner, terminal.id);
    await wait(
      async () =>
        (await loggedOutput(logRoot, restarted.id)).includes('"boot":true'),
      'debug restart environment preserved',
    );
    await manager.write(owner, restarted.id, 'new stdin\r');
    await wait(
      async () =>
        (await manager.list(owner)).find((s) => s.id === restarted.id)
          ?.status === 'exited',
      'restart stdin exit',
    );
    await assert.rejects(
      manager.create({
        owner,
        sessionId: 'session-debug',
        env: { 'BAD=KEY': 'value' },
      }),
      /invalid terminal environment/,
    );
    await assert.rejects(
      manager.create({
        owner,
        sessionId: 'session-debug',
        env: { BAD: 'value\0suffix' },
      }),
      /invalid terminal environment/,
    );
    await manager.dispose();
    const restored = new TerminalManager(options, () => {});
    try {
      await assert.rejects(
        restored.restart(owner, restarted.id),
        /per-launch environment is unavailable/,
      );
    } finally {
      await restored.dispose();
    }
  },
);

test(
  'a startup persistence failure after spawn stops the shell before rejecting',
  { skip: !unix },
  async (t) => {
    const { manager, logRoot } = await setup(t);
    const require = createRequire(import.meta.url);
    const fsp =
      require('node:fs/promises') as typeof import('node:fs/promises');
    const original = fsp.rename;
    fsp.rename = (async (from, to) => {
      if (
        String(to).startsWith(logRoot) &&
        String(to).endsWith('metadata.json')
      )
        throw Object.assign(Error('injected metadata failure'), {
          code: 'EIO',
        });
      return original(from, to);
    }) as typeof fsp.rename;
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        manager.create({ owner, sessionId: 'session-a' }),
        /injected metadata failure/,
      );
    } finally {
      fsp.rename = original;
      syncBuiltinESMExports();
    }
    const [failed] = await manager.list(owner);
    assert.equal(failed!.status, 'failed');
    assert.ok(failed!.pid);
    assert.throws(() => process.kill(failed!.pid!, 0), { code: 'ESRCH' });
    assert.deepEqual(await manager.activeIds(owner), []);
  },
);

test('a renamed terminal keeps its shell and log under the new name', async (t) => {
  const { manager, logRoot, events } = await setup(t, {
    // The shared fixture allowlist names a unix shell; Windows renames a tab
    // of its own shell just as well.
    ...(process.platform === 'win32'
      ? {
          shellAllowlist: [
            process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe',
          ],
        }
      : {}),
  });
  let terminal;
  try {
    terminal = await manager.create({ owner, sessionId: 'session-a' });
  } catch (error) {
    // A checkout whose pty backend cannot spawn has no terminal to rename.
    t.skip(`no pty backend: ${error instanceof Error ? error.message : error}`);
    return;
  }
  const renamed = await manager.rename(owner, terminal.id, '  build logs  ');
  assert.equal(renamed.label, 'build logs');
  assert.equal(renamed.id, terminal.id);
  assert.equal(renamed.status, terminal.status);
  assert.equal(
    renamed.named,
    true,
    'a named tab shows the name, not its number',
  );
  assert.equal((await manager.list(owner))[0]!.label, 'build logs');
  // The name is saved with the terminal, and every window is told
  const saved = async () =>
    JSON.parse(
      await readFile(join(logRoot, terminal.id, 'metadata.json'), 'utf8'),
    ) as TerminalSnapshot;
  assert.equal((await saved()).label, 'build logs');
  assert.equal((await saved()).named, true);
  const told = events.filter(
    (event) => event.kind === 'changed' && event.terminalId === terminal.id,
  );
  assert.equal(told.length, 1);
  assert.equal(told[0]!.snapshot?.label, 'build logs');
  await assert.rejects(
    () => manager.rename(owner, terminal.id, '   '),
    /the terminal name is empty/,
  );
  await assert.rejects(
    () => manager.rename(owner, terminal.id, 'x'.repeat(81)),
    /the terminal name is too long/,
  );
  // What a new terminal's label refuses, a name refuses: a restart starts one under it.
  // A text field keeps a pasted tab.
  for (const name of [
    'build\tlogs',
    'build\nlogs',
    'build\x1b[31mlogs',
    'build\x7flogs',
    'build\u0085logs',
  ])
    await assert.rejects(
      () => manager.rename(owner, terminal.id, name),
      /the terminal name cannot hold tabs or control characters/,
    );
  assert.equal((await manager.list(owner))[0]!.label, 'build logs');
  assert.equal((await saved()).label, 'build logs');
  await manager.close(owner, terminal.id);
});

test(
  'restarting a named tab keeps its name, its number and its saved metadata, and the next run of the application reads the name back',
  { skip: !unix },
  async (t) => {
    const { manager, logRoot, events, options } = await setup(t);
    const first = await manager.create({ owner, sessionId: 'session-a' });
    const second = await manager.create({ owner, sessionId: 'session-a' });
    await manager.rename(owner, second.id, 'build logs');
    const saved = async (id: string) =>
      JSON.parse(
        await readFile(join(logRoot, id, 'metadata.json'), 'utf8'),
      ) as TerminalSnapshot;
    const restarted = await manager.restart(owner, second.id);
    assert.equal(restarted.restartOf, second.id);
    assert.equal(restarted.label, 'build logs');
    assert.equal(restarted.named, true);
    assert.equal(restarted.tabNumber, 2);
    assert.equal(restarted.status, 'running');
    const metadata = await saved(restarted.id);
    assert.equal(metadata.label, 'build logs');
    assert.equal(metadata.named, true);
    assert.equal(metadata.restartOf, second.id);
    // The terminal it replaced has stopped and left the row, for every window
    const old = (await manager.list(owner)).find(
      (item) => item.id === second.id,
    )!;
    assert.notEqual(old.status, 'running');
    assert.equal(old.hidden, true);
    assert.equal((await saved(second.id)).hidden, true);
    assert.ok(
      events.some(
        (event) =>
          event.kind === 'changed' &&
          event.terminalId === second.id &&
          event.snapshot?.hidden === true,
      ),
    );
    // The window hears of the replacement already knowing what it replaces
    const created = events.find(
      (event) => event.kind === 'created' && event.terminalId === restarted.id,
    );
    assert.equal(created?.snapshot?.restartOf, second.id);
    assert.equal(created?.snapshot?.label, 'build logs');
    const numbers = terminalTabNumbers(await manager.list(owner));
    assert.equal(numbers.get(first.id), 1);
    assert.equal(numbers.get(restarted.id), 2);
    // A new run of the application reads the name from the saved metadata
    await manager.close(owner, restarted.id);
    const again = new TerminalManager(options, () => undefined);
    t.after(() => again.dispose());
    const listed = (await again.list(owner)).find(
      (item) => item.id === restarted.id,
    );
    assert.equal(listed?.label, 'build logs');
    assert.equal(listed?.named, true);
  },
);

test(
  'a tab knows the first shell in it, however often that is restarted',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t);
    const { id, startedAt, first } = await manager.create({
      owner,
      sessionId: 'session-a',
    });
    assert.equal(first, undefined);
    const second = await manager.restart(owner, id);
    const third = await manager.restart(owner, second.id);
    assert.deepEqual(second.first, { id, startedAt });
    assert.deepEqual(third.first, { id, startedAt });
  },
);

test(
  'a shell whose replacement cannot start keeps running in its tab',
  { skip: !unix },
  async (t) => {
    const { manager, workspace, events } = await setup(t);
    await mkdir(join(workspace, 'build'));
    const terminal = await manager.create({
      owner,
      sessionId: 'session-a',
      cwd: 'build',
    });
    await manager.rename(owner, terminal.id, 'build logs');
    // The shell answers before its folder goes: one still starting up when its folder
    // vanishes ends, which says nothing about the restart
    await manager.write(owner, terminal.id, "printf 'UP_%s\\n' NOW\r");
    await wait(
      () => events.some((event) => event.data?.includes('UP_NOW')),
      'the shell answers',
    );
    // The folder goes while the shell runs in it: a new shell cannot start there
    await rm(join(workspace, 'build'), { recursive: true });
    await assert.rejects(() => manager.restart(owner, terminal.id), /ENOENT/);
    const list = await manager.list(owner);
    assert.equal(list.length, 1, 'no half-made terminal was left');
    const still = list[0]!;
    assert.equal(still.id, terminal.id);
    assert.equal(still.status, 'running');
    assert.equal(still.hidden, undefined);
    assert.equal(still.tabNumber, 1);
    assert.equal(still.label, 'build logs');
    await manager.write(owner, terminal.id, "printf 'STILL_%s\\n' HERE\r");
    await wait(
      () => events.some((event) => event.data?.includes('STILL_HERE')),
      'the old shell still answers',
    );
  },
);

test(
  'a running shell restarts in its tab at the limit of active terminals',
  { skip: !unix },
  async (t) => {
    const { manager } = await setup(t, { maxActive: 1 });
    const only = await manager.create({ owner, sessionId: 'session-a' });
    await assert.rejects(
      () => manager.create({ owner, sessionId: 'session-a' }),
      /too many active terminals/,
    );
    // The replacement starts while the old shell still runs: the two count as one
    const restarted = await manager.restart(owner, only.id);
    assert.equal(restarted.status, 'running');
    assert.equal(restarted.tabNumber, 1);
    const old = (await manager.list(owner)).find(
      (item) => item.id === only.id,
    )!;
    assert.notEqual(old.status, 'running');
    assert.equal(old.hidden, true);
    assert.deepEqual(await manager.activeIds(owner), [restarted.id]);
  },
);

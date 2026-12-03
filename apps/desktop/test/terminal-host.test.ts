// The desktop main process's terminal host: a real Telnet console on 127.0.0.1 driven
// through the same object main.ts wires to the supervisor and the preload bridge. The
// renderer is not in the room: what is tested is what it would see and may ask for.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createServer, type Socket } from 'node:net';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { TerminalPanelHost } from '../src/terminal.ts';
import {
  saveProfiles,
  type TerminalProfile,
} from '../../../src/terminal/profiles.ts';
import type { TerminalEvent } from '../src/contracts.ts';
import ssh2 from 'ssh2';

// Default-imported: ssh2 is CommonJS with loop-copied exports.
const { Server: SshServer } = ssh2;

async function until(check: () => boolean, description: string) {
  const end = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > end) throw Error(`timed out: ${description}`);
    await delay(10);
  }
}

/** One console server: greets a newcomer and records the lines it is given. */
async function consoleServer(t: TestContext, chatter = false) {
  const typed: string[] = [];
  let banner = 'TELNET banner\r\ncon> ';
  const sockets = new Set<Socket>();
  const timers = new Set<ReturnType<typeof setInterval>>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    // Strip telnet negotiation (IAC <cmd>, IAC SB ... IAC SE), keeping only typed data,
    // so a NAWS size byte never masquerades as a character.
    let negotiation = Buffer.alloc(0);
    let input = '';
    const strip = (chunk: Buffer): number[] => {
      const bytes = Buffer.concat([negotiation, chunk]);
      const out: number[] = [];
      let at = 0;
      while (at < bytes.length) {
        const byte = bytes[at]!;
        if (byte !== 255) {
          out.push(byte);
          at += 1;
          continue;
        }
        const start = at;
        const command = bytes[at + 1];
        if (command === undefined) break;
        at += 2;
        if (command === 255) {
          out.push(255);
          continue;
        }
        if (command === 250) {
          let end = -1;
          for (let scan = at; scan < bytes.length - 1; scan++)
            if (bytes[scan] === 255 && bytes[scan + 1] === 240) {
              end = scan + 2;
              break;
            }
          if (end === -1) {
            at = start; // an unfinished sub-negotiation: keep it for the next packet
            break;
          }
          at = end;
          continue;
        }
        if (bytes[at] === undefined) {
          at = start;
          break;
        }
        at += 1;
      }
      negotiation =
        at < bytes.length ? Buffer.from(bytes.subarray(at)) : Buffer.alloc(0);
      return out;
    };
    socket.on('data', (raw: Buffer) => {
      input += Buffer.from(strip(raw)).toString('utf8');
      let cut = input.search(/[\r\n]/);
      while (cut !== -1) {
        typed.push(input.slice(0, cut).trim());
        input = input.slice(cut + 1);
        cut = input.search(/[\r\n]/);
      }
    });
    socket.write(Buffer.from(banner, 'utf8'));
    // A device whose screen keeps moving for a second: the settle has something to
    // wait for, so a call that waits and one that does not read differently.
    if (chatter) {
      let line = 0;
      const timer = setInterval(() => {
        if (line >= 10) return clearInterval(timer);
        line += 1;
        socket.write(Buffer.from(`chatter ${line}\r\n`, 'utf8'));
      }, 100);
      timers.add(timer);
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw Error('no fixture address');
  t.after(async () => {
    for (const timer of timers) clearInterval(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return {
    port: address.port,
    typed,
    setBanner: (text: string) => {
      banner = text;
    },
  };
}

const SSH_PASSWORD = 'quick-connect-pass-never-in-a-window';

/** One SSH device on 127.0.0.1 with a key nobody trusts yet: a password login, a prompt. */
async function sshDevice(t: TestContext) {
  const authed: string[] = [];
  // ssh2 reads PKCS#1 and OpenSSH keys; PKCS#8 RSA is refused
  const hostKey = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  }).privateKey;
  const server = new SshServer({ hostKeys: [hostKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.password === SSH_PASSWORD) {
        authed.push(ctx.username);
        return ctx.accept();
      }
      ctx.reject(['password']);
    });
    client.on('session', (accept) => {
      const session = accept();
      session.on('pty', (acceptPty) => acceptPty());
      session.on('window-change', (acceptChange) => {
        if (typeof acceptChange === 'function') acceptChange();
      });
      session.on('shell', (acceptShell) => acceptShell().write('sh> '));
    });
  });
  // ssh2's Server keeps its net.Server inside _srv: close its sockets so the run ends
  const sockets = new Set<Socket>();
  (
    server as unknown as {
      _srv: { on(e: 'connection', l: (s: Socket) => void): void };
    }
  )._srv.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address !== 'object')
    throw Error('no fixture address');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return {
    port: address.port,
    authed,
    /** The device goes away: a login that has not started cannot start now. */
    stop: () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => done());
      }),
  };
}

async function makeHost(
  t: TestContext,
  profiles: TerminalProfile[],
): Promise<{ panel: TerminalPanelHost; events: TerminalEvent[] }> {
  const root = await mkdtemp(join(tmpdir(), 'circle-terminal-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'runtime-home');
  await mkdir(home, { recursive: true });
  saveProfiles(join(home, 'terminal-sessions.json'), profiles);
  const events: TerminalEvent[] = [];
  const panel = new TerminalPanelHost(
    (event) => events.push(event),
    home,
    join(root, 'terminal-host-keys.json'),
    () => '',
    () => 'manual',
  );
  t.after(() => panel.close());
  return { panel, events };
}

test('a window opened again tells a conversation which consoles ended with the one before, and gives the next console a new id', async (t) => {
  const device = await consoleServer(t);
  const profile: TerminalProfile = {
    name: 'rack',
    transport: 'telnet',
    host: '127.0.0.1',
    port: device.port,
    cols: 80,
    rows: 24,
  };
  const root = await mkdtemp(join(tmpdir(), 'circle-terminal-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'runtime-home');
  await mkdir(home, { recursive: true });
  saveProfiles(join(home, 'terminal-sessions.json'), [profile]);
  // One window's host after another over the same data, as main.ts makes one for each window it opens
  const open = (): TerminalPanelHost => {
    const panel = new TerminalPanelHost(
      () => {},
      home,
      join(root, 'terminal-host-keys.json'),
      () => '',
      () => 'manual',
    );
    t.after(() => panel.close());
    return panel;
  };
  let asked = 0;
  const ask = (
    panel: TerminalPanelHost,
    action: 'connect' | 'sessions' | 'send',
    args: Record<string, unknown> = {},
  ) =>
    panel.agent(
      { id: `ask-${++asked}`, sessionId: 'c1', action, args },
      new AbortController().signal,
    );
  const first = open();
  assert.match(
    (await ask(first, 'connect', { profile: 'rack' })).text,
    /^Connected: t1 · rack · telnet 127\.0\.0\.1:\d+ · /,
  );
  // The window is closed, which on macOS leaves the application running, and opened again
  first.close();
  const second = open();
  assert.match(
    (await ask(second, 'sessions')).text,
    /^### Terminals\n- t1 · rack · telnet 127\.0\.0\.1:\d+ · closed: Circle was closed or started again since it was connected\n### Profiles\n/,
  );
  await assert.rejects(
    ask(second, 'send', { session: 't1', text: 'show clock', enter: true }),
    /^Error: t1 \(rack, telnet 127\.0\.0\.1:\d+\) is closed: Circle was closed or started again since it was connected, and its screen went with it\. Connect to the device again with terminal_connect and the profile rack; the new terminal gets a new id\.$/,
  );
  assert.equal(device.typed.includes('show clock'), false);
  assert.match(
    (await ask(second, 'connect', { profile: 'rack' })).text,
    /^Connected: t2 · rack · telnet 127\.0\.0\.1:\d+ · /,
  );
});

test('a panel connect opens a real console; bytes arrive batched and only the holder types', async (t) => {
  const device = await consoleServer(t);
  const profile: TerminalProfile = {
    name: 'rack',
    transport: 'telnet',
    host: '127.0.0.1',
    port: device.port,
    cols: 80,
    rows: 24,
  };
  const { panel, events } = await makeHost(t, [profile]);
  const state = await panel.connect('c1', 'rack');
  const row = state.sessions[0]!;
  assert.equal(row.state, 'ready');
  assert.equal(row.target, `127.0.0.1:${device.port}`);
  // the banner reached the renderer as one data batch
  await until(
    () => events.some((event) => event.kind === 'data'),
    'a data event',
  );
  const data = events.find((event) => event.kind === 'data')!;
  assert(data.kind === 'data');
  assert.equal(data.session, row.id);
  assert.match(
    Buffer.from(data.bytes, 'base64').toString('utf8'),
    /TELNET banner/,
  );
  // A console the person opened from the panel is theirs from its first line.
  assert.equal(row.held, 'attach');
  assert.equal(panel.input('c1', row.id, 'show clock\r'), true);
  await until(() => device.typed.includes('show clock'), 'the typed line');
  // Give it back, and their keys no longer reach the device.
  panel.detach('c1', row.id);
  assert.equal(panel.input('c1', row.id, 'whois'), false);
  assert.equal(device.typed.includes('whois'), false);
  // Taking it again hands the keys back to them.
  const held = panel.attach('c1', row.id);
  assert.equal(held.sessions[0]!.held, 'attach');
  // while the person holds it, the model's next action waits
  let parkedDone = false;
  const parked = panel
    .agent(
      {
        id: 'park-1',
        sessionId: 'c1',
        action: 'send',
        args: { session: row.id, text: 'model line', enter: true },
      },
      new AbortController().signal,
    )
    .then((result) => {
      parkedDone = true;
      return result;
    });
  await delay(120);
  assert.equal(parkedDone, false);
  panel.detach('c1', row.id);
  await parked;
  assert.ok(device.typed.includes('model line'));
  // sizes reach the console; a delete releases it
  panel.resize('c1', row.id, 100, 30);
  assert.deepEqual(
    [panel.state('c1').sessions[0]!.cols, panel.state('c1').sessions[0]!.rows],
    [100, 30],
  );
  await panel.releaseSession('c1');
  assert.equal(panel.state('c1').sessions.length, 0);
});

test('a quick connect by address starts in the hands of the person who opened it', async (t) => {
  const device = await consoleServer(t);
  const { panel } = await makeHost(t, []);
  const state = await panel.connectTarget('c1', {
    transport: 'telnet',
    host: '127.0.0.1',
    port: device.port,
  });
  const row = state.sessions.at(-1)!;
  assert.equal(row.state, 'ready');
  assert.equal(row.held, 'attach');
  assert.equal(panel.input('c1', row.id, 'show version\r'), true);
  await until(() => device.typed.includes('show version'), 'the typed line');
  // Circle may still be told to read it once they give it back.
  panel.detach('c1', row.id);
  assert.equal(panel.input('c1', row.id, 'nope'), false);
});

test('a person disconnects a console they hold at once, and the model action parked on it ends', async (t) => {
  const device = await consoleServer(t);
  const { panel } = await makeHost(t, []);
  const state = await panel.connectTarget('c1', {
    transport: 'telnet',
    host: '127.0.0.1',
    port: device.port,
  });
  const row = state.sessions.at(-1)!;
  assert.equal(row.held, 'attach');
  // The model's typing waits while the person holds the console
  const parked = panel.agent(
    {
      id: 'm1',
      sessionId: 'c1',
      action: 'send',
      args: { session: row.id, text: 'show running-config', enter: true },
    },
    new AbortController().signal,
  );
  const after = panel.disconnect('c1', row.id);
  const closed = after.sessions.find((one) => one.id === row.id)!;
  assert.equal(closed.state, 'closed');
  assert.ok(!closed.held, 'a closed console is held by no one');
  await assert.rejects(
    parked,
    /is closed; connect again with terminal_connect/,
  );
  assert.ok(
    !device.typed.includes('show running-config'),
    "the model's line never reached the device",
  );
  // The model learns that the person disconnected it, and can still read its last screen
  const read = await panel.agent(
    { id: 'm2', sessionId: 'c1', action: 'read', args: { session: row.id } },
    new AbortController().signal,
  );
  assert.match(read.text, /the user disconnected the terminal/);
});

test("a person's connect takes the console it opened, by its id, not one the model opened", async (t) => {
  const modelDevice = await consoleServer(t);
  const personDevice = await consoleServer(t);
  const { panel } = await makeHost(t, []);
  // The model opened a console of its own first
  await panel.agent(
    {
      id: 'm1',
      sessionId: 'c1',
      action: 'connect',
      args: { host: '127.0.0.1', transport: 'telnet', port: modelDevice.port },
    },
    new AbortController().signal,
  );
  const state = await panel.connectTarget('c1', {
    transport: 'telnet',
    host: '127.0.0.1',
    port: personDevice.port,
  });
  const mine = state.sessions.find(
    (row) => row.target === `127.0.0.1:${personDevice.port}`,
  )!;
  const theirs = state.sessions.find(
    (row) => row.target === `127.0.0.1:${modelDevice.port}`,
  )!;
  // The answer names the console this connect opened, and only that one is the person's
  assert.equal(state.opened, mine.id);
  assert.equal(mine.held, 'attach');
  assert.ok(!theirs.held, "the model's console is not the person's");
});

test('the order a person drags the tab row into is kept for the conversation and sent to every window', async (t) => {
  const { panel, events } = await makeHost(t, []);
  const before = events.length;
  const order = ['local:b2', 'dev:t1', 'local:a1'];
  // A key named twice counts once
  const state = panel.arrange('c1', [...order, 'local:b2']);
  assert.deepEqual(state.order, order);
  const pushed = events
    .slice(before)
    .filter(
      (event): event is Extract<TerminalEvent, { kind: 'state' }> =>
        event.kind === 'state',
    );
  assert.deepEqual(pushed.at(-1)?.state.order, order);
  // A window that opens or reloads reads it from the state; another conversation has none
  assert.deepEqual(panel.state('c1').order, order);
  assert.equal(panel.state('c2').order, undefined);
  // What is not a tab's key is refused, and the order stays
  assert.throws(() => panel.arrange('c1', ['../x']), /invalid terminal order/);
  assert.throws(
    () => panel.arrange('c1', 'local:a1' as unknown as string[]),
    /invalid terminal order/,
  );
  assert.deepEqual(panel.state('c1').order, order);
  // An empty order goes back to the order the tabs were made in
  assert.equal(panel.arrange('c1', []).order, undefined);
});

test('an agent request from the runtime drives the same host and reports state', async (t) => {
  const device = await consoleServer(t);
  device.setBanner('press return\r\n');
  const { panel, events } = await makeHost(t, []);
  const result = await panel.agent(
    {
      id: 'a1',
      sessionId: 'c2',
      action: 'connect',
      args: { host: '127.0.0.1', transport: 'telnet', port: device.port },
    },
    new AbortController().signal,
  );
  assert.match(result.text, /^Connected: t1/);
  assert.equal(result.host, `127.0.0.1:${device.port}`);
  const read = await panel.agent(
    { id: 'a2', sessionId: 'c2', action: 'read', args: { session: 't1' } },
    new AbortController().signal,
  );
  assert.match(read.text, /press return/);
  const send = await panel.agent(
    {
      id: 'a3',
      sessionId: 'c2',
      action: 'send',
      args: { session: 't1', text: 'show ver', enter: true },
    },
    new AbortController().signal,
  );
  assert.match(send.text, /t1 ·/);
  assert.ok(device.typed.includes('show ver'));
  // the changes reached the renderer as state events for the right conversation
  const states = events.filter(
    (event): event is Extract<TerminalEvent, { kind: 'state' }> =>
      event.kind === 'state',
  );
  assert.ok(states.length > 0);
  assert.equal(states.at(-1)!.state.conversation, 'c2');
});

test('saved profile display names with spaces, Unicode and the full allowed length connect and carry real input', async (t) => {
  const device = await consoleServer(t);
  const names = [
    'a synthetic console with a long display name',
    '本地 console',
    'x'.repeat(100),
  ];
  const { panel } = await makeHost(
    t,
    names.map((name) => ({
      name,
      transport: 'telnet',
      host: '127.0.0.1',
      port: device.port,
      cols: 80,
      rows: 24,
    })),
  );
  assert.deepEqual(
    panel.profiles().map((profile) => profile.name),
    names,
  );
  for (const [index, name] of names.entries()) {
    const state = await panel.connect('c1', name);
    const row = state.sessions.at(-1)!;
    assert.equal(row.state, 'ready');
    panel.attach('c1', row.id);
    const mark = `profile-${index}`;
    assert.equal(panel.input('c1', row.id, mark + '\r'), true);
    await until(
      () => device.typed.includes(mark),
      'the profile console receives input',
    );
  }
  for (const name of ['', ' leading', 'bad\nname', 'x'.repeat(101), null])
    await assert.rejects(panel.connect('c1', name), /invalid terminal profile/);
  assert.equal(panel.state('c1').sessions.length, names.length);
});

test('the bridge refuses strangers: ids are gated before anything reads or writes', async (t) => {
  const { panel } = await makeHost(t, []);
  for (const bad of ['', 'x'.repeat(121), 'not an id', '../etc']) {
    assert.throws(() => panel.state(bad), /invalid conversation/);
    assert.throws(
      () => panel.input('c1', bad, 'x'),
      /invalid terminal/,
      `session ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => panel.input('c1', 't1', {} as unknown as string),
    /invalid terminal input/,
  );
  panel.resize('c1', 't1', 0, 9999); // out-of-bounds sizes are dropped, not thrown
  assert.equal(panel.snapshot('c1', 't9'), '');
});

test('a quick connect password signs in through the host key question and never reaches a window', async (t) => {
  const device = await sshDevice(t);
  const { panel, events } = await makeHost(t, []);
  const asked = await panel.connectTarget('c1', {
    transport: 'ssh',
    host: '127.0.0.1',
    port: device.port,
    user: 'operator',
    password: SSH_PASSWORD,
  });
  // the login stopped at the key: the window is asked, nothing was sent yet
  assert.equal(asked.pendingKey?.host, `127.0.0.1:${device.port}`);
  assert.deepEqual(device.authed, []);
  // connect once: the password held here for the retry signs in
  const done = await panel.hostKey('c1', 'once');
  assert.equal(done.pendingKey, undefined);
  assert.equal(done.sessions.length, 1);
  // The answer names the console it opened, so the panel can show that one: a
  // connect that stopped at a key used to leave the tab already in front on screen.
  assert.equal(done.opened, done.sessions[0]!.id);
  // A second click has nothing left to do, and says so instead of doing nothing.
  await assert.rejects(() => panel.hostKey('c1', 'once'), /no longer open/);
  assert.deepEqual(device.authed, ['operator']);
  // what the windows got, the question and every state push, never carries it
  assert(events.some((event) => event.kind === 'state'));
  assert.doesNotMatch(
    JSON.stringify([asked, done, events]),
    new RegExp(SSH_PASSWORD),
  );
});

test('an answer whose login stops again keeps its question instead of a dead button', async (t) => {
  const device = await sshDevice(t);
  const { panel } = await makeHost(t, []);
  const asked = await panel.connectTarget('c1', {
    transport: 'ssh',
    host: '127.0.0.1',
    port: device.port,
    user: 'operator',
    password: SSH_PASSWORD,
  });
  assert(asked.pendingKey);
  // The device goes away before the person answers: the login cannot go on,
  // and the question must stay where they can still reject it.
  await device.stop();
  await assert.rejects(() => panel.hostKey('c1', 'once'), /./);
  const still = panel.state('c1');
  assert.equal(
    still.pendingKey?.host,
    `127.0.0.1:${device.port}`,
    'the question is still on the panel',
  );
  // Rejecting it now works, so a stopped login never leaves the panel stuck.
  const rejected = await panel.hostKey('c1', 'reject');
  assert.equal(rejected.pendingKey, undefined);
});

test("a person's connect shows the console at once; the model's still waits", async (t) => {
  const device = await consoleServer(t, true);
  const profile: TerminalProfile = {
    name: 'rack',
    transport: 'telnet',
    host: '127.0.0.1',
    port: device.port,
    cols: 80,
    rows: 24,
  };
  const { panel } = await makeHost(t, [profile]);
  // The panel used to sit on the settle: the console was connected, and the
  // person waited seconds on a question they had already answered.
  const person = await panel.connect('c1', 'rack');
  assert.equal(person.opened, 't1');
  assert.equal(person.sessions[0]?.state, 'ready');
  // What the panel has of that console at the moment it answers: the device was
  // still talking, so a connect that waited for the screen to rest would show it.
  const atFirst = Buffer.from(panel.snapshot('c1', 't1'), 'base64').toString(
    'utf8',
  );
  assert.ok(
    !atFirst.includes('chatter 10'),
    'the console came forward while the device was still talking',
  );
  // The model keeps the wait: its result must read a screen at rest.
  const model = await panel.agent(
    {
      id: 'a1',
      sessionId: 'c2',
      action: 'connect',
      args: { host: '127.0.0.1', transport: 'telnet', port: device.port },
    },
    new AbortController().signal,
  );
  assert.match(model.text, /chatter 10/);
});

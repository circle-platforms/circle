// What a conversation is told of its device consoles by the host that comes after the one that held them: a fake device, and
// one `TerminalSessions` after another over the same record folder, as Circle started again or the desktop's window opened again.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { TerminalSessions } from '../src/terminal/sessions.js';
import {
  CONSOLE_RECORDS_FOLDER,
  ConsoleRecords,
  endedConsole,
} from '../src/terminal/console_records.js';
import type {
  Connector,
  TerminalTransport,
} from '../src/terminal/transport.js';
import type { TerminalProfile } from '../src/terminal/profiles.js';
import { scratch } from './helpers.js';

class FakeConsole implements TerminalTransport {
  private end: (reason: string) => void = () => {};
  typed: string[] = [];
  onData(): void {}
  onEnd(handler: (reason: string) => void): void {
    this.end = handler;
  }
  write(bytes: Buffer | string): void {
    this.typed.push(Buffer.from(bytes as never).toString('utf8'));
  }
  resize(): void {}
  close(): void {
    this.end('disconnected');
  }
  /** The device hangs up. */
  died(reason: string): void {
    this.end(reason);
  }
}

const signal = new AbortController().signal;
const WHY = 'Circle was closed or started again since it was connected';

/** One host of consoles over the folder: a run of Circle, or one window of the desktop. */
function host(t: TestContext, root: string, profiles: TerminalProfile[] = []) {
  const devices: FakeConsole[] = [];
  const connector: Connector = async () => {
    const device = new FakeConsole();
    devices.push(device);
    return { transport: device };
  };
  const sessions = new TerminalSessions({
    connectors: { ssh: connector, telnet: connector },
    records: new ConsoleRecords(join(root, CONSOLE_RECORDS_FOLDER)),
    profiles: () => profiles,
    secret: () => 'the value of a secret',
    keyFile: (path) => path,
    onChange: () => {},
  });
  t.after(() => sessions.close());
  const ask = (
    conversation: string,
    action: Parameters<TerminalSessions['request']>[1],
    args: Record<string, unknown> = {},
  ) => sessions.request(conversation, action, args, signal);
  const list = async (conversation: string) =>
    (await ask(conversation, 'sessions')).text.split('\n### Profiles')[0];
  return { sessions, devices, ask, list };
}
const telnet = (name: string) => ({ host: name, transport: 'telnet' });

test('a host that comes later lists the consoles that ended with the one before, refuses an action on them with how to connect again, and numbers the next console after them', async (t) => {
  const root = scratch(t);
  const first = host(t, root);
  assert.match(
    (await first.ask('c1', 'connect', telnet('a.lan'))).text,
    /^Connected: t1 · a\.lan:23 · telnet a\.lan:23 · /,
  );
  assert.match(
    (await first.ask('c1', 'connect', telnet('b.lan'))).text,
    /^Connected: t2 · b\.lan:23 · /,
  );
  // The model closes one itself: that one is no loss
  await first.ask('c1', 'disconnect', { session: 't2' });
  // Circle is closed
  first.sessions.close();
  const second = host(t, root);
  assert.equal(
    await second.list('c1'),
    `### Terminals\n- t1 · a.lan:23 · telnet a.lan:23 · closed: ${WHY}`,
  );
  const told = `t1 (a.lan:23, telnet a.lan:23) is closed: ${WHY}, and its screen went with it. Connect to the device again with terminal_connect (transport telnet, host a.lan:23); the new terminal gets a new id.`;
  for (const [action, args] of [
    ['send', { session: 't1', text: 'reload', enter: true }],
    ['press', { session: 't1', key: 'Enter' }],
    ['read', { session: 't1' }],
    ['wait', { session: 't1', idle_ms: 100 }],
    ['disconnect', { session: 't1' }],
    // By its name too, as a live console is found
    ['send', { session: 'a.lan:23', text: 'reload' }],
  ] as const)
    await assert.rejects(
      second.ask('c1', action, args),
      { message: told },
      action,
    );
  // The device is reached again, as another console: `t1` and `t2` in the conversation stay what they were
  assert.match(
    (await second.ask('c1', 'connect', telnet('b.lan'))).text,
    /^Connected: t3 · b\.lan:23 · /,
  );
  assert.deepEqual(
    second.devices.map((device) => device.typed),
    [[]],
    'nothing was typed for the refused actions',
  );
  assert.match(
    (await second.list('c1'))!,
    new RegExp(
      `^### Terminals\\n- t1 · a\\.lan:23 · telnet a\\.lan:23 · closed: ${WHY}\\n- t3 · b\\.lan:23 · telnet b\\.lan:23 · `,
    ),
  );
  // A conversation that never had one is told that, as before
  assert.equal(await second.list('c2'), '### Terminals\n- none');
  await assert.rejects(second.ask('c2', 'send', { session: 't1', text: 'x' }), {
    message:
      'this conversation has no terminal yet; connect one with terminal_connect',
  });
  // The host after that one: what ended earlier is still told, and so is what ended now
  second.sessions.close();
  const third = host(t, root);
  assert.equal(
    await third.list('c1'),
    `### Terminals\n- t1 · a.lan:23 · telnet a.lan:23 · closed: ${WHY}\n- t3 · b.lan:23 · telnet b.lan:23 · closed: ${WHY}`,
  );
  await assert.rejects(third.ask('c1', 'read', { session: 't9' }), {
    message: 'no terminal t9 in this conversation; see terminal_sessions',
  });
});

test('a host that stopped without closing leaves the same record, and a console the device hung up on is no loss of the restart', async (t) => {
  const root = scratch(t);
  const first = host(t, root);
  await first.ask('c1', 'connect', telnet('a.lan'));
  await first.ask('c1', 'connect', telnet('b.lan'));
  first.devices[1]!.died('the cable was cut');
  // No close: the process was ended, or the machine went down
  const second = host(t, root);
  assert.equal(
    await second.list('c1'),
    `### Terminals\n- t1 · a.lan:23 · telnet a.lan:23 · closed: ${WHY}`,
  );
  assert.match(
    (await second.ask('c1', 'connect', telnet('a.lan'))).text,
    /^Connected: t3 · /,
  );
});

test('every console had ended before the host did: nothing is listed, and the numbers still go on', async (t) => {
  const root = scratch(t);
  const first = host(t, root);
  await first.ask('c1', 'connect', telnet('a.lan'));
  await first.ask('c1', 'disconnect', { session: 't1' });
  first.sessions.close();
  const second = host(t, root);
  assert.equal(await second.list('c1'), '### Terminals\n- none');
  assert.match(
    (await second.ask('c1', 'connect', telnet('a.lan'))).text,
    /^Connected: t2 · /,
  );
});

test('the record goes with the conversation, also when the host that lets it go never touched it', async (t) => {
  const root = scratch(t);
  const first = host(t, root);
  await first.ask('c1', 'connect', telnet('a.lan'));
  await first.ask('c2', 'connect', telnet('b.lan'));
  first.sessions.close();
  const folder = join(root, CONSOLE_RECORDS_FOLDER);
  assert.deepEqual(readdirSync(folder).sort(), ['c1.json', 'c2.json']);
  const second = host(t, root);
  second.sessions.releaseSession('c1');
  assert.deepEqual(readdirSync(folder), ['c2.json']);
  assert.equal(await second.list('c1'), '### Terminals\n- none');
  assert.match(
    (await second.ask('c1', 'connect', telnet('a.lan'))).text,
    /^Connected: t1 · /,
  );
});

test('a record names the profile and the user and nothing a console signs in with, and says how each kind of console is reached again', async (t) => {
  const root = scratch(t);
  const profile: TerminalProfile = {
    name: 'jump-host',
    transport: 'ssh',
    host: '192.0.2.10',
    port: 22,
    user: 'operator',
    passwordSecret: 'JUMP_PASS',
    cols: 80,
    rows: 24,
  };
  const first = host(t, root, [profile]);
  await first.ask('c1', 'connect', { profile: 'jump-host' });
  first.sessions.close();
  const file = join(root, CONSOLE_RECORDS_FOLDER, 'c1.json');
  const kept = readFileSync(file, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(kept).open[0]).sort(), [
    'connectedAt',
    'id',
    'name',
    'profile',
    'target',
    'transport',
    'user',
  ]);
  for (const secret of ['JUMP_PASS', 'the value of a secret', 'password'])
    assert.ok(!kept.includes(secret), secret);
  const second = host(t, root, [profile]);
  await assert.rejects(
    second.ask('c1', 'send', { session: 't1', text: 'show version' }),
    {
      message: `t1 (jump-host, ssh 192.0.2.10:22) is closed: ${WHY}, and its screen went with it. Connect to the device again with terminal_connect and the profile jump-host; the new terminal gets a new id.`,
    },
  );
  // A console the person connected by hand, with no profile: the model cannot sign in to SSH without one
  assert.match(
    endedConsole({
      id: 't2',
      name: '192.0.2.11:22',
      transport: 'ssh',
      target: '192.0.2.11:22',
      connectedAt: 1,
    }),
    /is closed: .* It was connected without a saved profile, which terminal_connect needs for SSH: ask the user to connect it again, or to save a profile for the device\.$/,
  );
});

test('a record that cannot be read records nothing, an entry that is no console is left out, and no number on record is given twice', (t) => {
  const root = scratch(t);
  const folder = join(root, CONSOLE_RECORDS_FOLDER);
  const records = new ConsoleRecords(folder);
  assert.equal(records.read('c1'), undefined);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'c1.json'), '{ not json');
  assert.equal(records.read('c1'), undefined);
  const console = {
    id: 't7',
    name: 'rack',
    transport: 'telnet',
    target: 'rack.lan:23',
    connectedAt: 5,
  };
  writeFileSync(
    join(folder, 'c1.json'),
    JSON.stringify({
      version: 1,
      count: 2,
      open: [
        console,
        { ...console, id: '../t8' },
        { ...console, transport: 'serial' },
        'text',
        null,
      ],
      ended: [{ ...console, id: 't4', user: 7, profile: 'rack' }],
    }),
  );
  assert.deepEqual(records.read('c1'), {
    count: 7,
    open: [console],
    ended: [{ ...console, id: 't4', profile: 'rack' }],
  });
  // A conversation whose id cannot name a file has no record, and writes none elsewhere
  records.write('../outside', {
    count: 1,
    open: [console as never],
    ended: [],
  });
  assert.equal(records.read('../outside'), undefined);
  assert.ok(!existsSync(join(root, 'outside.json')));
  assert.deepEqual(readdirSync(folder), ['c1.json']);
  // No more ended consoles are kept than a list can usefully show
  const many = Array.from({ length: 40 }, (_, index) => ({
    ...console,
    id: `t${index + 1}`,
  })) as never[];
  records.write('c2', { count: 40, open: [], ended: many });
  assert.deepEqual(
    records.read('c2')!.ended.map((one) => one.id),
    Array.from({ length: 24 }, (_, index) => `t${index + 17}`),
  );
});

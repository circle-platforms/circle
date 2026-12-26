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
import { SessionApp } from '../src/tui/session_app.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { cleanup, scratch, until } from './helpers.js';

class FakeConsole implements TerminalTransport {
  private end: (reason: string) => void = () => {};
  typed: string[] = [];
  ended = false;
  onData(): void {}
  onEnd(handler: (reason: string) => void): void {
    this.end = handler;
  }
  write(bytes: Buffer | string): void {
    this.typed.push(Buffer.from(bytes as never).toString('utf8'));
  }
  resize(): void {}
  close(): void {
    this.ended = true;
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
  const ask2 = (
    conversation: string,
    action: Parameters<TerminalSessions['request']>[1],
    args: Record<string, unknown>,
    stop: AbortSignal,
  ) => sessions.request(conversation, action, args, stop);
  const ask = (
    conversation: string,
    action: Parameters<TerminalSessions['request']>[1],
    args: Record<string, unknown> = {},
  ) => ask2(conversation, action, args, signal);
  const list = async (conversation: string) =>
    (await ask(conversation, 'sessions')).text.split('\n### Profiles')[0];
  return { sessions, devices, ask, ask2, list };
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

test('a record says that a person took a console over, also after the next start and when none is left, and not of the model’s own', async (t) => {
  const root = scratch(t);
  const first = host(t, root);
  const records = new ConsoleRecords(join(root, CONSOLE_RECORDS_FOLDER));
  await first.ask('c1', 'connect', telnet('a.lan'));
  await first.ask('c2', 'connect', telnet('b.lan'));
  assert.equal(records.read('c1')?.person, undefined);
  assert.equal(first.sessions.attach('c1', 't1'), true);
  assert.equal(records.read('c1')?.person, true);
  first.sessions.detach('c1', 't1');
  await first.ask('c1', 'disconnect', { session: 't1' });
  first.sessions.close();
  const second = host(t, root);
  await second.ask('c1', 'connect', telnet('a.lan'));
  assert.equal(records.read('c1')?.person, true);
  assert.equal(records.read('c2')?.person, undefined);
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
  assert.equal(readdirSync(folder).length, 2);
  const second = host(t, root);
  second.sessions.releaseSession('c1');
  assert.deepEqual(
    readdirSync(folder).map((name) => join(folder, name)),
    [new ConsoleRecords(folder).file('c2')],
  );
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
  const file = new ConsoleRecords(join(root, CONSOLE_RECORDS_FOLDER)).file(
    'c1',
  );
  const kept = readFileSync(file, 'utf8');
  assert.deepEqual(Object.keys(JSON.parse(kept).open[0]).sort(), [
    'connectedAt',
    'id',
    'name',
    'profile',
    'target',
    'transport',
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
  writeFileSync(records.file('c1'), '{ not json');
  assert.equal(records.read('c1'), undefined);
  const console = {
    id: 't7',
    name: 'rack',
    transport: 'telnet',
    target: 'rack.lan:23',
    connectedAt: 5,
  };
  writeFileSync(
    records.file('c1'),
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
      // A user name is not kept, whatever a file says
      ended: [{ ...console, id: 't4', user: 'operator', profile: 'rack' }],
    }),
  );
  assert.deepEqual(records.read('c1'), {
    count: 7,
    open: [console],
    ended: [{ ...console, id: 't4', profile: 'rack' }],
  });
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

test('a conversation has its record whatever its id holds, in a file of the record folder and nowhere else', async (t) => {
  const root = scratch(t);
  const folder = join(root, CONSOLE_RECORDS_FOLDER);
  // What `--session-id` takes: dots, slashes that would leave the folder, any length
  const ids = ['rel.1', '../outside', 'x'.repeat(300), 'c1'];
  const first = host(t, root);
  for (const id of ids) await first.ask(id, 'connect', telnet('a.lan'));
  first.sessions.close();
  assert.equal(readdirSync(folder).length, ids.length);
  assert.deepEqual(readdirSync(root), [CONSOLE_RECORDS_FOLDER]);
  const second = host(t, root);
  for (const id of ids) {
    assert.match(
      (await second.list(id))!,
      /^### Terminals\n- t1 · a\.lan:23 · telnet a\.lan:23 · closed: /,
      id,
    );
    assert.match(
      (await second.ask(id, 'connect', telnet('a.lan'))).text,
      /^Connected: t2 · /,
      id,
    );
  }
});

test('a conversation let go while a console is connected leaves no record behind, and one whose connect was stopped in its first wait has its number on record', async (t) => {
  const root = scratch(t);
  const records = new ConsoleRecords(join(root, CONSOLE_RECORDS_FOLDER));
  const first = host(t, root);
  await first.ask('c1', 'connect', telnet('a.lan'));
  assert.ok(existsSync(records.file('c1')));
  // The console ends as it is let go, which must not write the record again
  first.sessions.releaseSession('c1');
  assert.ok(!existsSync(records.file('c1')));
  assert.ok(first.devices[0]!.ended, 'the console was closed');
  // A connect stopped while it waits for the device's first screen: the number is spent
  const stopped = new AbortController();
  const connecting = first.ask2(
    'c2',
    'connect',
    telnet('b.lan'),
    stopped.signal,
  );
  await until(() => first.devices.length === 2);
  // It has its number, and the record says so before the wait is over: a host that stops here has still given it
  await until(() => records.read('c2') !== undefined);
  assert.deepEqual(
    records.read('c2')!.open.map((one) => one.id),
    ['t1'],
  );
  stopped.abort(new Error('stopped'));
  await assert.rejects(connecting);
  assert.equal(records.read('c2')!.count, 1);
  assert.deepEqual(records.read('c2')!.open, []);
  assert.match(
    (await first.ask('c2', 'connect', telnet('b.lan'))).text,
    /^Connected: t2 · /,
  );
});

test(
  'the terminal interface keeps the record beside the profiles: a conversation opened again in another run is told of its console, and deleting it takes the record away',
  { timeout: 60_000 },
  async (t) => {
    const root = scratch(t);
    const settings = trustFolder(defaultSettings(), root);
    const device: Connector = async () => ({ transport: new FakeConsole() });
    const run = async (session?: string) => {
      const app = new SessionApp(root, root, settings);
      const ui = app as never as Record<string, any>;
      ui.screen.render = () => {};
      await app.attach({
        workspace: root,
        home: root,
        settings,
        model: new ScriptedModel([]),
        headless: true,
        ...(session ? { session } : {}),
      });
      const leave = async () => {
        ui.off?.();
        ui.offSignals?.();
        if (ui.flashTimer) clearTimeout(ui.flashTimer);
        ui.input.close();
        await app.runtime?.close();
        for (const manager of ui.terminals.values()) manager.close();
      };
      let left = false;
      cleanup(t, async () => {
        if (!left) await leave();
      });
      ui.terminalManager.options.connectors.telnet = device;
      return {
        app,
        ui,
        manager: ui.terminalManager as TerminalSessions,
        leave: async () => {
          left = true;
          await leave();
        },
      };
    };
    const first = await run();
    const id = first.app.runtime!.session.id;
    // A conversation with nothing said in it is not kept
    first.app.runtime!.store.append(id, [
      { id: 'said', role: 'user', content: 'connect the switch' },
    ]);
    await first.manager.request(
      id,
      'connect',
      telnet('sw1.lan'),
      AbortSignal.timeout(5000),
    );
    const record = new ConsoleRecords(join(root, CONSOLE_RECORDS_FOLDER)).file(
      id,
    );
    assert.ok(existsSync(record));
    await first.leave();
    const second = await run(id);
    assert.equal(second.app.runtime!.session.id, id);
    const listed = await second.manager.request(
      id,
      'sessions',
      {},
      AbortSignal.timeout(5000),
    );
    assert.match(
      listed.text,
      /^### Terminals\n- t1 · sw1\.lan:23 · telnet sw1\.lan:23 · closed: Circle was closed or started again since it was connected\n/,
    );
    await second.ui.deleteSession(id);
    assert.ok(!existsSync(record));
  },
);

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { RuntimeController } from '../src/runtime-controller.ts';
import { ScriptedModel } from '../../../src/testing.ts';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import { patience } from './helpers/patience.mjs';

// The window and its conversations outlive a workspace folder: deleted, renamed, replaced by a file, closed to this
// user, or made again at the same path.
const permissionsHold =
  process.platform !== 'win32' && process.getuid?.() !== 0;
const says = (content: string) => ({
  message: { id: randomUUID(), role: 'assistant' as const, content },
});
const calls = (name: string, args: Record<string, unknown>) => ({
  message: {
    id: randomUUID(),
    role: 'assistant' as const,
    content: '',
    tool_calls: [{ id: randomUUID(), name, args }],
  },
});
// Windows refuses to rename or make a folder while a watcher that is closing or a virus scan holds a handle in it
function patiently(act: () => void): void {
  for (let attempt = 0; ; attempt++)
    try {
      return act();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (
        process.platform !== 'win32' ||
        attempt >= 50 ||
        !['EBUSY', 'EPERM', 'EEXIST', 'ENOTEMPTY'].includes(code ?? '')
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
}
const moveFolder = (from: string, to: string) =>
  patiently(() => renameSync(from, to));
const removeFolder = (folder: string) =>
  rmSync(folder, { recursive: true, maxRetries: 20, retryDelay: 100 });
const makeFolder = (folder: string) => patiently(() => mkdirSync(folder));
type Snapshot = ReturnType<RuntimeController['snapshot']>;
type Reply = Awaited<ReturnType<RuntimeController['dispatch']>>;
interface Fixture {
  root: string;
  home: string;
  parent: string;
  workspace: string;
  model: ScriptedModel;
  controller: RuntimeController;
  /** The application closed and started again, with no folder named to it. */
  restart(): Promise<void>;
  active(): string;
  session(id?: string): Snapshot['sessions'][number];
  call(
    name: string,
    payload?: Record<string, unknown>,
    sessionId?: string,
  ): Promise<Reply>;
  /** Sends a message and gives the last message of the turn it started. */
  ask(words: string): Promise<Snapshot['sessions'][number]['messages'][number]>;
}
async function setup(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0] = [],
): Promise<Fixture> {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'circle-folder-')),
  );
  const home = join(root, 'home');
  const parent = join(root, 'parent');
  const workspace = join(parent, 'project');
  mkdirSync(home);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'a.txt'), 'hello one\n');
  saveSettings(trustFolder(defaultSettings(), workspace), home);
  const model = new ScriptedModel(replies);
  const f: Fixture = {
    root,
    home,
    parent,
    workspace,
    model,
    controller: new RuntimeController({
      home,
      workspace,
      userHome: home,
      model,
      emit: () => {},
    }),
    restart: async () => {
      await f.controller.close();
      f.controller = new RuntimeController({
        home,
        userHome: home,
        model,
        emit: () => {},
      });
    },
    active: () => f.controller.snapshot().activeSessionId,
    session: (id = f.active()) =>
      f.controller.snapshot().sessions.find((row) => row.id === id)!,
    call: (
      name: string,
      payload: Record<string, unknown> = {},
      sessionId = f.active(),
    ) =>
      f.controller.dispatch({
        id: randomUUID(),
        name: name as never,
        payload,
        sessionId,
      }),
    ask: async (words: string) => {
      const before = f.session().messages.length;
      const reply = await f.call('prompt', { text: words });
      assert.equal(reply.ok, true, reply.error);
      const until = Date.now() + patience(8000);
      while (
        f.session().state !== 'idle' ||
        f.session().messages.length <= before
      ) {
        if (Date.now() > until) throw Error('the turn did not end');
        await delay(10);
      }
      return f.session().messages.at(-1)!;
    },
  };
  t.after(async () => {
    for (const folder of [parent, workspace])
      try {
        chmodSync(folder, 0o700);
      } catch {
        /* Not there, or never closed. */
      }
    await f.controller.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  });
  return f;
}
const states: [
  name: string,
  problem: string,
  away: (f: Fixture) => void,
  back: (f: Fixture) => void,
][] = [
  [
    'deleted',
    'missing',
    (f) => removeFolder(f.workspace),
    (f) => makeFolder(f.workspace),
  ],
  [
    'renamed',
    'missing',
    (f) => moveFolder(f.workspace, f.workspace + '-moved'),
    (f) => moveFolder(f.workspace + '-moved', f.workspace),
  ],
  [
    'replaced by a file',
    'not-a-folder',
    (f) => {
      removeFolder(f.workspace);
      writeFileSync(f.workspace, 'a file now');
    },
    (f) => {
      rmSync(f.workspace);
      makeFolder(f.workspace);
    },
  ],
  [
    'under a parent that became a file',
    'missing',
    (f) => {
      moveFolder(f.parent, f.parent + '-moved');
      writeFileSync(f.parent, 'a file now');
    },
    (f) => {
      rmSync(f.parent);
      moveFolder(f.parent + '-moved', f.parent);
    },
  ],
  ...(permissionsHold
    ? ([
        [
          'closed to this user',
          'unreadable',
          (f) => chmodSync(f.workspace, 0o000),
          (f) => chmodSync(f.workspace, 0o700),
        ],
        [
          'under a parent closed to this user',
          'unreadable',
          (f) => chmodSync(f.parent, 0o000),
          (f) => chmodSync(f.parent, 0o700),
        ],
      ] as [string, string, (f: Fixture) => void, (f: Fixture) => void][])
    : []),
];

for (const [name, problem, away, back] of states)
  test(`a folder ${name}: the conversation goes on, the window's own commands work, and it recovers without a restart`, async (t) => {
    const f = await setup(t, [
      says('ready'),
      calls('execute', { command: 'echo ran' }),
      says('cannot'),
      calls('execute', { command: 'echo ran' }),
      says('back'),
    ]);
    await f.call('set-mode', { mode: 'auto' });
    assert.equal((await f.ask('hello')).text, 'ready');
    away(f);

    assert.equal(f.session().folderProblem, problem);
    assert.equal(
      f.controller.snapshot().workspaces.find((row) => row.path === f.workspace)
        ?.folderProblem,
      problem,
    );
    assert.equal((await f.ask('work on @a.txt')).text, 'cannot');
    const refused = f.model.requests
      .at(-1)!
      .messages.findLast((message) => message.role === 'tool')!;
    assert.match(refused.content, /^The workspace folder .*was not run/);

    // Nothing of these is in the folder
    for (const [command, payload] of [
      ['save-secret', { name: 'TOKEN', value: 'x' }],
      ['remove-secret', { name: 'TOKEN' }],
      ['set-mode', { mode: 'accept-edits' }],
      ['set-mode', { mode: 'auto' }],
      ['set-effort', { effort: 'high' }],
      ['reload', {}],
      ['session-automation', { name: 'loop', args: '' }],
      ['clear-queue', {}],
      ['rename-session', { id: f.active(), title: 'kept' }],
      ['workspace-service', { service: 'operations', method: 'list' }],
    ] as const) {
      const reply = await f.call(command, { ...payload });
      assert.equal(reply.ok, true, `${command}: ${reply.error}`);
    }
    // These are, and they say what is wrong with it
    for (const [command, payload] of [
      ['shell', { command: 'echo ran' }],
      ['begin-session', { workspaceId: f.session().workspaceId, text: 'new' }],
      ['new-session', {}],
      [
        'workspace-service',
        { service: 'documents', method: 'read', params: { path: 'a.txt' } },
      ],
    ] as const) {
      const reply = await f.call(command, { ...payload });
      assert.equal(reply.ok, false, command);
      assert.match(reply.error!, /^The workspace folder /, command);
    }

    back(f);
    assert.equal(f.session().folderProblem, undefined);
    saveSettings(trustFolder(loadSettings(f.home), f.workspace), f.home);
    assert.equal((await f.ask('and now?')).text, 'back');
    assert.match(
      f.model.requests
        .at(-1)!
        .messages.findLast((message) => message.role === 'tool')!.content,
      /^ran\s/,
    );

    // Signing out needs no folder either
    away(f);
    const out = await f.call('logout');
    assert.equal(out.ok, true, out.error);
  });

for (const [name, , away] of states)
  test(`the window starts with its last folder ${name}, and the conversation there is read and deleted`, async (t) => {
    const f = await setup(t, [says('ready')]);
    await f.ask('hello');
    const id = f.active();
    away(f);
    await f.restart();
    assert.notEqual(f.active(), id);
    const opened = await f.call('select-session', { id });
    assert.equal(opened.ok, true, opened.error);
    assert.equal(f.active(), id);
    assert.equal(f.session().messages.at(-1)!.text, 'ready');
    const deleted = await f.call('delete-session', { id, confirmed: true });
    assert.equal(deleted.ok, true, deleted.error);
    assert.equal(f.session(id), undefined);
  });

test('a write makes a deleted folder again in the window as in the terminal, and the model is told', async (t) => {
  const f = await setup(t, [
    says('ready'),
    calls('write_file', { file_path: 'sub/b.txt', content: 'new' }),
    calls('read_file', { file_path: 'sub/b.txt' }),
    calls('write_file', { file_path: 'sub/b.txt', content: 'newer' }),
    says('done'),
  ]);
  await f.call('set-mode', { mode: 'auto' });
  await f.ask('hello');
  removeFolder(f.workspace);
  assert.equal((await f.ask('write it')).text, 'done');
  const told = f.model.requests
    .at(-1)!
    .messages.filter((message) => message.role === 'tool')
    .map((message) => message.content);
  assert.match(told[0]!, /no longer existed\. This write created it again/);
  assert.match(told[1]!, /new/);
  assert.doesNotMatch(told[2]!, /created it again/);
  assert.equal(
    readFileSync(join(f.workspace, 'sub', 'b.txt'), 'utf8'),
    'newer',
  );
  const read = await f.call('workspace-service', {
    service: 'documents',
    method: 'read',
    params: { path: 'sub/b.txt' },
  });
  assert.equal(read.ok, true, read.error);
});

test('a conversation whose path now leads to another folder is refused there, also after a restart', async (t) => {
  const f = await setup(t, [says('ready')]);
  await f.ask('hello');
  const id = f.active();
  const other = join(f.root, 'other');
  mkdirSync(other);
  saveSettings(trustFolder(loadSettings(f.home), other), f.home);
  moveFolder(f.workspace, f.workspace + '-moved');
  symlinkSync(
    other,
    f.workspace,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.equal(f.session().folderProblem, 'elsewhere');
  const refused = await f.call('prompt', { text: 'go on' });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /workspace root changed/);
  // Nor does a loop start there, while a list or a stop is answered
  const loop = await f.call('session-automation', {
    name: 'loop',
    args: '5m check the build',
  });
  assert.equal(loop.ok, false);
  assert.match(loop.error!, /workspace root changed/);
  for (const args of ['', 'stop L1']) {
    const reply = await f.call('session-automation', { name: 'loop', args });
    assert.doesNotMatch(reply.error ?? '', /workspace root changed/);
  }
  const record = await f.call('workspace-service', {
    service: 'operations',
    method: 'list',
  });
  assert.match(record.error!, /workspace root changed/);
  await f.restart();
  const opened = await f.call('select-session', { id });
  assert.equal(opened.ok, false);
  assert.match(opened.error!, /workspace root changed/);
  // No copy of it was made in the other folder either
  assert.equal(
    f.controller.snapshot().sessions.some((row) => row.executionPath === other),
    false,
  );
  assert.equal(f.model.requests.length, 1);
  assert.equal(existsSync(join(other, 'a.txt')), false);
});

for (const when of [
  'while it is open',
  'after a restart',
  'while Circle is closed',
])
  test(`a conversation whose worktree was deleted goes on in its project: deleted ${when}`, async (t) => {
    const f = await setup(t, [
      says('ready'),
      calls('execute', { command: 'git rev-parse --show-toplevel' }),
      says('in the project'),
    ]);
    const git = (...args: string[]) =>
      execFileSync(
        'git',
        [
          '-C',
          f.workspace,
          '-c',
          'user.name=t',
          '-c',
          'user.email=t@t',
          ...args,
        ],
        { encoding: 'utf8' },
      );
    git('init', '-q');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
    await f.ask('hello');
    const id = f.active();
    const moved = await f.call('switch-checkout', { createWorktree: true });
    assert.equal(moved.ok, true, moved.error);
    await f.call('set-mode', { mode: 'auto' });
    const worktree = f.session().executionPath!;
    assert.notEqual(worktree, f.workspace);
    if (when === 'after a restart') await f.restart();
    removeFolder(worktree);
    if (when === 'while Circle is closed') {
      await f.restart();
      const selected = await f.call('select-session', { id });
      assert.equal(selected.ok, true, selected.error);
    }
    await f.call('set-mode', { mode: 'auto' });
    assert.equal((await f.ask('where are you?')).text, 'in the project');
    assert.equal(f.active(), id);
    assert.equal(f.session().executionPath, f.workspace);
    assert.equal(f.session().folderProblem, undefined);
    const last = f.model.requests.at(-1)!.messages;
    assert.equal(
      realpathSync.native(
        last
          .findLast((message) => message.role === 'tool')!
          .content.split('\n')[0]!,
      ),
      f.workspace,
    );
    assert.equal(
      last.filter((message) =>
        /worktree .* no longer exists.*in the project itself/.test(
          message.content,
        ),
      ).length,
      1,
    );
    assert.equal(
      f.session().messages.filter((row) => /worktree is gone/.test(row.text))
        .length,
      1,
    );
  });

/** Chooses a folder as the native dialog does, and trusts it. */
async function chosen(f: Fixture, path: string, trusted = true) {
  const opened = await f.call('open-workspace', { path });
  assert.equal(opened.ok, true, opened.error);
  const { workspaceId } = opened.data as { workspaceId: string };
  if (trusted) {
    const reply = await f.call('trust', { workspaceId, enabled: true });
    assert.equal(reply.ok, true, reply.error);
  }
  return workspaceId;
}

test('a conversation moves to another folder with its history, and is listed and worked in there after a restart', async (t) => {
  const f = await setup(t, [
    says('ready'),
    calls('ls', { path: '.' }),
    says('in the other'),
    says('still there'),
  ]);
  await f.ask('hello');
  await f.call('set-mode', { mode: 'accept-edits' });
  const id = f.active();
  const other = join(f.root, 'other');
  mkdirSync(other);
  writeFileSync(join(other, 'other.txt'), 'other');
  writeFileSync(join(other, 'AGENTS.md'), 'Instructions of the other.\n');

  const untrusted = await chosen(f, other, false);
  const refused = await f.call('move-session', { id, workspaceId: untrusted });
  assert.equal(refused.ok, false);
  assert.match(refused.error!, /trust this workspace first/);
  assert.equal(f.session().executionPath, f.workspace);

  const workspaceId = await chosen(f, other);
  const moved = await f.call('move-session', { id, workspaceId });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(f.active(), id);
  assert.equal(f.session().workspaceId, workspaceId);
  assert.equal(f.session().executionPath, other);
  assert.equal(f.session().mode, 'accept-edits');
  assert.equal((await f.ask('where?')).text, 'in the other');
  const last = f.model.requests.at(-1)!;
  const words = last.messages.map((message) => message.content).join('\n');
  assert.match(words, /hello/);
  assert.match(words, /moved this conversation to another folder: .*other/);
  assert.match(words, /other\.txt/);
  assert.match(last.system + words, /Instructions of the other\./);
  assert.equal(
    f.session().messages.filter((row) => /^moved to /.test(row.text)).length,
    1,
  );
  await f.restart();
  assert.equal(f.active(), id);
  assert.equal(f.session().workspaceId, workspaceId);
  assert.equal((await f.ask('and now?')).text, 'still there');
});

test('a conversation whose folder was renamed, or whose path leads elsewhere, moves to where the project is now', async (t) => {
  const f = await setup(t, [says('ready'), says('found it')]);
  await f.ask('hello');
  const id = f.active();
  const now = f.workspace + '-moved';
  renameSync(f.workspace, now);
  await f.restart();
  assert.notEqual(f.active(), id);
  symlinkSync(
    now,
    f.workspace,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  assert.equal(f.session(id).folderProblem, 'elsewhere');
  const workspaceId = await chosen(f, now);
  const moved = await f.call('move-session', { id, workspaceId });
  assert.equal(moved.ok, true, moved.error);
  assert.equal(f.session(id).folderProblem, undefined);
  const selected = await f.call('select-session', { id });
  assert.equal(selected.ok, true, selected.error);
  assert.equal((await f.ask('go on')).text, 'found it');
});

test('a conversation at work is not moved, and nor is one that is there already', async (t) => {
  const f = await setup(t, [
    calls('execute', {
      command: `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`,
      background: true,
    }),
    says('started'),
  ]);
  await f.call('set-mode', { mode: 'auto' });
  await f.ask('start it');
  const id = f.active();
  const here = await f.call('move-session', {
    id,
    workspaceId: f.session().workspaceId,
  });
  assert.match(here.error!, /in this folder already/);
  const other = join(f.root, 'other');
  mkdirSync(other);
  const busy = await f.call('move-session', {
    id,
    workspaceId: await chosen(f, other),
  });
  assert.equal(busy.ok, false);
  assert.match(busy.error!, /stop this session before moving it/);
  assert.equal(f.session().executionPath, f.workspace);
});

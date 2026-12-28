import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { canonicalPath, normalizeWorkspace } from '../src/paths.js';
import { AgentRuntime, type RuntimeOptions } from '../src/runtime.js';
import { defaultExecute } from '../src/scheduler.js';
import { Sandbox } from '../src/sandbox.js';
import {
  defaultSettings,
  isFolderTrusted,
  trustFolder,
  untrustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';
import { folderProblem, startableFolder } from '../src/workspace_folder.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

// A session outlives its folder: it can be deleted, renamed, replaced by a file or closed to this user while the
// conversation is open, and it can come back.
type Context = Parameters<typeof scratch>[0];
// A permission bit keeps nobody out on Windows, and root passes it everywhere
const permissionsHold =
  process.platform !== 'win32' && process.getuid?.() !== 0;

function layout(t: Context) {
  const root = realpathSync(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'parent', 'project');
  mkdirSync(home);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'a.txt'), 'hello one\n');
  return { root, home, workspace };
}
type Layout = ReturnType<typeof layout>;
const call = (
  name: string,
  args: Record<string, unknown>,
  id: string = crypto.randomUUID(),
): Message => ({
  id: crypto.randomUUID(),
  role: 'assistant',
  content: '',
  tool_calls: [{ id, name, args }],
});
const says = (content: string): Message => ({
  id: crypto.randomUUID(),
  role: 'assistant',
  content,
});
/** A runtime in the folder, its model answering with `replies`, each after its `before`. */
function open(
  t: Context,
  dirs: Layout,
  replies: (Message | { message: Message; before: () => void })[],
  options: Partial<RuntimeOptions> = {},
) {
  const steps = replies.map((reply) =>
    'message' in reply ? reply : { message: reply, before: undefined },
  );
  const model = new ScriptedModel(steps.map(({ message }) => ({ message })));
  const complete = model.complete.bind(model);
  let turn = 0;
  model.complete = (...args: Parameters<typeof complete>) => {
    steps[turn++]?.before?.();
    return complete(...args);
  };
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: dirs.workspace,
      home: dirs.home,
      userHome: join(dirs.root, 'user'),
      settings: trustFolder(
        { ...defaultSettings(), mcpServers: {} },
        dirs.workspace,
      ),
      model,
      ...options,
    } as RuntimeOptions),
  );
  cleanup(t, () => runtime.close());
  runtime.policy.setYolo(runtime.session.id, true);
  return { runtime, model };
}
/** What each tool answered, in order. */
const answers = (runtime: AgentRuntime): string[] =>
  runtime.store
    .messages(runtime.session.id)
    .filter((message) => message.role === 'tool')
    .map((message) => message.content);

test('a folder is told apart as there, gone, a file and closed to this user', (t) => {
  const { workspace } = layout(t);
  assert.equal(folderProblem(workspace), undefined);
  if (permissionsHold) {
    chmodSync(workspace, 0o000);
    assert.equal(folderProblem(workspace), 'unreadable');
    chmodSync(workspace, 0o700);
  }
  renameSync(workspace, workspace + '-moved');
  assert.equal(folderProblem(workspace), 'missing');
  writeFileSync(workspace, 'a file now');
  assert.equal(folderProblem(workspace), 'not-a-folder');
  assert.equal(folderProblem(join(workspace, 'inside')), 'missing');
  assert.equal(
    startableFolder(workspace, undefined, workspace + '-moved'),
    workspace + '-moved',
  );
  assert.equal(startableFolder(workspace), homedir());
});

test('the name of a folder stays its identity when what holds it became a file or closed', (t) => {
  const { workspace, root } = layout(t);
  const settings = trustFolder(defaultSettings(), workspace);
  const other = join(root, 'other');
  mkdirSync(other);
  const both = trustFolder(settings, other);
  const parent = join(root, 'parent');
  const check = (): void => {
    assert.equal(normalizeWorkspace(workspace), workspace);
    assert.equal(isFolderTrusted(both, workspace), true);
    // An unrelated folder loses its trust whatever became of this one
    assert.equal(isFolderTrusted(untrustFolder(both, other), other), false);
  };
  if (permissionsHold) {
    chmodSync(parent, 0o000);
    try {
      check();
      // A file's target is not a name: what cannot be looked at is still an error
      assert.throws(() => canonicalPath(join(workspace, 'a.txt')), {
        code: 'EACCES',
      });
    } finally {
      chmodSync(parent, 0o700);
    }
  }
  renameSync(parent, parent + '-moved');
  writeFileSync(parent, 'a file now');
  check();
});

test('a hook that guards writes still judges them after the folder is gone', async (t) => {
  const dirs = layout(t);
  const log = join(dirs.root, 'guard.log');
  const guard = join(dirs.root, 'guard.mjs');
  writeFileSync(
    guard,
    `import { appendFileSync, readFileSync } from 'node:fs';
const input = JSON.parse(readFileSync(0, 'utf8'));
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ in: process.cwd(), cwd: input.cwd }) + '\\n');
process.stderr.write('no writes here');
process.exit(2);`,
  );
  writeFileSync(
    join(dirs.home, 'settings.json'),
    JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Write|Edit|write_file',
            hooks: [
              { type: 'command', command: process.execPath, args: [guard] },
            ],
          },
        ],
      },
    }),
  );
  const { runtime } = open(t, dirs, [
    {
      message: call('write_file', { file_path: 'b.txt', content: 'x' }),
      before: () => rmSync(dirs.workspace, { recursive: true }),
    },
    says('done'),
  ]);
  await runtime.harness.run('write b.txt');
  assert.match(answers(runtime)[0]!, /no writes here/);
  assert.equal(existsSync(dirs.workspace), false);
  const ran = JSON.parse(readFileSync(log, 'utf8')) as Record<string, string>;
  assert.equal(ran.cwd, dirs.workspace);
  assert.equal(realpathSync(ran.in!), realpathSync(homedir()));
  const logged = JSON.parse(
    readFileSync(join(dirs.home, 'hooks.log'), 'utf8').trim().split('\n')[0]!,
  ) as Record<string, unknown>;
  assert.equal(logged.ran_in, homedir());
  assert.equal(logged.decision, 'block');
});

const gone = (dirs: Layout) => () =>
  rmSync(dirs.workspace, { recursive: true, force: true });

test('commands and searches in a folder that is gone say so, and nothing is found to be absent', async (t) => {
  const dirs = layout(t);
  const { runtime } = open(t, dirs, [
    call('read_file', { file_path: 'a.txt' }),
    { message: call('execute', { command: 'echo ran' }), before: gone(dirs) },
    call('execute', { command: 'echo ran', background: true }),
    call('grep', { pattern: 'hello' }),
    call('glob', { pattern: '**/*' }),
    call('ls', { path: '.' }),
    call('read_file', { file_path: 'a.txt' }),
    call('edit_file', {
      file_path: 'a.txt',
      old_string: 'one',
      new_string: 'two',
    }),
    call('delete', { file_path: 'a.txt' }),
    says('done'),
  ]);
  await runtime.harness.run('look around');
  const [read, ...rest] = answers(runtime);
  assert.match(read!, /hello one/);
  assert.equal(rest.length, 8);
  for (const answer of rest)
    assert.ok(
      answer.includes(
        `The workspace folder ${dirs.workspace} no longer exists`,
      ),
      answer,
    );
  for (const command of rest.slice(0, 2))
    assert.match(command, /The command was not run\./);
  assert.equal(runtime.jobs.list().length, 0);
  assert.equal(existsSync(dirs.workspace), false);
});

for (const [name, write] of [
  ['write_file', { file_path: 'sub/b.txt', content: 'new' }],
  [
    'apply_patch',
    {
      patchText:
        '*** Begin Patch\n*** Add File: sub/b.txt\n+new\n*** End Patch',
    },
  ],
] as const)
  test(`${name} makes a folder that is gone again and tells the model; commands then run`, async (t) => {
    const dirs = layout(t);
    const { runtime } = open(t, dirs, [
      { message: call(name, write), before: gone(dirs) },
      call('execute', { command: 'echo ran' }),
      call(name, {
        ...write,
        ...('file_path' in write ? { file_path: 'c.txt' } : {}),
        ...('patchText' in write
          ? { patchText: write.patchText.replace('sub/b.txt', 'c.txt') }
          : {}),
      }),
      says('done'),
    ]);
    await runtime.harness.run('write');
    const [wrote, ran, again] = answers(runtime);
    assert.match(wrote!, /no longer existed\. This write created it again/);
    assert.match(ran!, /^ran\s/);
    assert.doesNotMatch(again!, /created it again/);
    assert.equal(
      readFileSync(join(dirs.workspace, 'sub', 'b.txt'), 'utf8').trim(),
      'new',
    );
  });

test('a folder replaced by a file is named in every answer, and closing does not wait for a command that never started', async (t) => {
  const dirs = layout(t);
  const { runtime } = open(t, dirs, [
    {
      message: call('execute', { command: 'echo ran' }),
      before: () => {
        rmSync(dirs.workspace, { recursive: true });
        writeFileSync(dirs.workspace, 'a file now');
      },
    },
    call('write_file', { file_path: 'b.txt', content: 'x' }),
    call('grep', { pattern: 'hello' }),
    says('done'),
  ]);
  await runtime.harness.run('work');
  for (const answer of answers(runtime))
    assert.match(answer, /is not a folder any more: a file has its name/);
  assert.equal(readFileSync(dirs.workspace, 'utf8'), 'a file now');
  await runtime.close();
});

test('a write under a workspace that is a file now is refused however the system words it', (t) => {
  const dirs = layout(t);
  const sandbox = new Sandbox(dirs.workspace);
  assert.equal(sandbox.makesFolder(join(dirs.workspace, 'b.txt')), false);
  rmSync(dirs.workspace, { recursive: true });
  assert.equal(sandbox.makesFolder(join(dirs.workspace, 'b.txt')), true);
  assert.equal(sandbox.makesFolder(join(dirs.root, 'b.txt')), false);
  writeFileSync(dirs.workspace, 'a file now');
  // Windows resolves the path and says only that it is missing; nothing is thrown before this
  assert.throws(
    () => sandbox.makesFolder(join(dirs.workspace, 'b.txt')),
    /is not a folder any more/,
  );
});

test('closing ends a background command whose folder went away as it started', async (t) => {
  const dirs = layout(t);
  const { runtime } = open(t, dirs, []);
  const original = childProcess.spawn;
  // The folder is there when it is looked at and gone when the system starts the shell in it
  childProcess.spawn = ((file: string, options: object) =>
    original(file, {
      ...options,
      cwd: join(dirs.root, 'nowhere'),
    })) as typeof original;
  syncBuiltinESMExports();
  try {
    const job = await runtime.jobs.startShell('echo ran', {
      sessionId: runtime.session.id,
    });
    assert.equal(job.kind, 'shell');
    // At once: the system has not yet told that the shell did not start
    await runtime.jobs.close();
    assert.equal(
      runtime.jobs.list().some((row) => row.status === 'running'),
      false,
    );
  } finally {
    childProcess.spawn = original;
    syncBuiltinESMExports();
  }
});

test('closing does not wait for a command the system refuses to start', async (t) => {
  const dirs = layout(t);
  const { runtime } = open(t, dirs, []);
  await assert.rejects(
    runtime.jobs.startShell('echo \0', { sessionId: runtime.session.id }),
    { code: 'ERR_INVALID_ARG_VALUE' },
  );
  await runtime.jobs.close();
});

const told = (requests: { messages: Message[] }[]): string[][] =>
  requests.map(({ messages }) =>
    messages
      .filter((message) => message.internal === 'workspace-folder')
      .map((message) => message.content),
  );

test('a conversation goes on without its folder: both sides are told once, and once more when it is back', async (t) => {
  const dirs = layout(t);
  const { runtime, model } = open(t, dirs, [
    says('ready'),
    call('execute', { command: 'echo ran' }),
    says('it is gone'),
    says('still gone'),
    call('execute', { command: 'echo ran' }),
    says('it is back'),
  ]);
  const notices: string[] = [];
  runtime.bus.subscribe((event) => {
    if (event.kind === 'info' && event.payload.folder_notice)
      notices.push(String(event.payload.folder_notice));
  });
  await runtime.harness.run('hello');
  gone(dirs)();
  assert.equal(
    (await runtime.harness.run('work on @a.txt')).answer,
    'it is gone',
  );
  assert.equal((await runtime.harness.run('and now?')).answer, 'still gone');
  mkdirSync(dirs.workspace);
  assert.equal((await runtime.harness.run('now?')).answer, 'it is back');
  const seen = told(model.requests);
  assert.deepEqual(
    seen.map((messages) => messages.length),
    [0, 1, 1, 1, 2, 2],
  );
  assert.match(seen[1]![0]!, /no longer exists.*Commands cannot run/);
  assert.match(seen[4]![1]!, /is there again/);
  assert.deepEqual(
    notices.map((notice) => notice.split(' · ')[0]),
    ['workspace folder is gone', 'workspace folder is back'],
  );
  const [refused, ran] = answers(runtime);
  assert.match(refused!, /The command was not run/);
  assert.match(ran!, /^ran\s/);
});

test('a conversation opened again knows what it was told of its folder', async (t) => {
  const dirs = layout(t);
  const first = open(t, dirs, [says('ready'), says('gone')]);
  await first.runtime.harness.run('hello');
  gone(dirs)();
  await first.runtime.harness.run('and now?');
  const session = first.runtime.session.id;
  await first.runtime.close();
  const second = open(t, dirs, [says('still gone'), says('back')], { session });
  await second.runtime.harness.run('still?');
  mkdirSync(dirs.workspace);
  await second.runtime.harness.run('now?');
  assert.deepEqual(
    told(second.model.requests).map((messages) => messages.length),
    [1, 2],
  );
});

for (const [state, away] of [
  [
    'replaced by a file',
    (dirs: Layout) => {
      rmSync(dirs.workspace, { recursive: true });
      writeFileSync(dirs.workspace, 'a file now');
    },
  ],
  [
    'under a parent that became a file',
    (dirs: Layout) => {
      const parent = join(dirs.root, 'parent');
      renameSync(parent, parent + '-moved');
      writeFileSync(parent, 'a file now');
    },
  ],
  ['closed to this user', (dirs: Layout) => chmodSync(dirs.workspace, 0o000)],
  [
    'under a parent closed to this user',
    (dirs: Layout) => chmodSync(join(dirs.root, 'parent'), 0o000),
  ],
] as const)
  test(
    `a conversation goes on with its folder ${state}`,
    { skip: state.includes('closed') && !permissionsHold },
    async (t) => {
      const dirs = layout(t);
      const { runtime, model } = open(t, dirs, [
        says('ready'),
        call('execute', { command: 'echo ran' }),
        call('write_file', { file_path: 'b.txt', content: 'x' }),
        says('cannot'),
      ]);
      await runtime.harness.run('hello');
      away(dirs);
      try {
        assert.equal(
          (await runtime.harness.run('work on @a.txt')).answer,
          'cannot',
        );
        assert.equal(told(model.requests).at(-1)!.length, 1);
        for (const answer of answers(runtime).slice(0, 1))
          assert.match(answer, /^The workspace folder .*was not run/);
      } finally {
        if (state.includes('closed')) {
          chmodSync(join(dirs.root, 'parent'), 0o700);
          chmodSync(dirs.workspace, 0o700);
        }
      }
      assert.equal(existsSync(join(dirs.workspace, 'b.txt')), false);
    },
  );

test('a loop in a folder that is gone stops with the reason and asks the model nothing', async (t) => {
  const dirs = layout(t);
  const { runtime, model } = open(t, dirs, [says('ready')]);
  await runtime.harness.run('hello');
  const stopped = new Promise<string>((resolve) =>
    runtime.bus.subscribe((event) => {
      const notice = event.payload.automation_notice as
        { kind: string; reason?: string } | undefined;
      if (notice?.kind === 'stopped') resolve(notice.reason ?? '');
    }),
  );
  gone(dirs)();
  runtime.sessionAutomation('loop', '5m check the build');
  assert.match(await stopped, /no longer exists/);
  assert.equal(model.requests.length, 1);
  assert.equal(runtime.hasSessionAutomation, false);
});

test(
  'started in a folder that was deleted, Circle says so, and does what needs no folder',
  // Windows does not delete the folder a process stands in
  { skip: process.platform === 'win32' },
  (t) => {
    const dirs = layout(t);
    const stands = join(dirs.root, 'stands here');
    mkdirSync(stands);
    const cli = pathToFileURL(resolve('src/cli.ts')).href;
    const ran = childProcess.spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { rmdirSync } from 'node:fs';
const { main } = await import(${JSON.stringify(cli)});
process.chdir(${JSON.stringify(stands)});
rmdirSync(${JSON.stringify(stands)});
for (const argv of [
  ['--version'],
  ['--print-home'],
  ['--print-build'],
  ['-p', 'hello'],
  ['-p', 'hello', ${JSON.stringify(dirs.workspace)}],
]) console.log('exit', await main(argv));`,
      ],
      {
        env: { ...process.env, CIRCLE_HOME: dirs.home, CIRCLE_NO_TUI: '1' },
        encoding: 'utf8',
        input: '',
        timeout: 60_000,
      },
    );
    assert.equal(ran.error, undefined);
    // The last names its folder in full: what stops it is that nothing is set up here
    assert.deepEqual(
      ran.stdout.match(/exit \d/g),
      ['exit 0', 'exit 0', 'exit 0', 'exit 1', 'exit 2'],
      ran.stderr,
    );
    assert.match(ran.stdout, /^\d+\.\d+\.\d+\nexit 0\n/);
    assert.match(
      ran.stderr,
      /✖ The current folder no longer exists \(it was deleted or moved\)\. Start Circle from a folder that exists\./,
    );
    assert.equal(ran.stderr.match(/no longer exists/g)!.length, 1);
    assert.match(ran.stderr, /Circle is not set up yet/);
    assert.doesNotMatch(ran.stderr, /uv_cwd/);
  },
);

test('a scheduled run whose folder is gone fails and starts nowhere else', async (t) => {
  const dirs = layout(t);
  const workspace = join(dirs.root, 'my project');
  const logPath = join(dirs.root, 'run.log');
  const outcome = await defaultExecute(
    {
      id: 'run-1',
      logPath,
      record: { name: 'nightly', prompt: 'tidy up', workspace, yolo: true },
    } as Parameters<typeof defaultExecute>[0],
    new AbortController().signal,
  );
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error!, /my project no longer exists/);
  assert.match(
    readFileSync(logPath, 'utf8').trim().split('\n').at(-1)!,
    /my project no longer exists/,
  );
});

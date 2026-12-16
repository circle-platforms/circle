import assert from 'node:assert/strict';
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
import { join } from 'node:path';
import { canonicalPath, normalizeWorkspace } from '../src/paths.js';
import { AgentRuntime, type RuntimeOptions } from '../src/runtime.js';
import {
  defaultSettings,
  isFolderTrusted,
  trustFolder,
  untrustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';
import { folderProblem, startableFolder } from '../src/workspace_folder.js';
import { cleanup, scratch } from './helpers.js';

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
  const runtime = new AgentRuntime({
    workspace: dirs.workspace,
    home: dirs.home,
    userHome: join(dirs.root, 'user'),
    settings: trustFolder(
      { ...defaultSettings(), mcpServers: {} },
      dirs.workspace,
    ),
    model,
    ...options,
  } as RuntimeOptions);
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

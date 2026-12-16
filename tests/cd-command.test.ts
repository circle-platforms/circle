import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { typedFolder } from '../src/conversation_move.js';
import { completeFolder } from '../src/mentions.js';
import {
  defaultSettings,
  isFolderTrusted,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import type { Message } from '../src/types.js';
import { cleanup, scratch, until } from './helpers.js';

// /cd: one conversation goes on in another folder, with its history and under that folder's own settings.
type Context = Parameters<typeof scratch>[0];
const says = (content: string): Message => ({
  id: crypto.randomUUID(),
  role: 'assistant',
  content,
});
const calls = (name: string, args: Record<string, unknown>): Message => ({
  ...says(''),
  tool_calls: [{ id: crypto.randomUUID(), name, args }],
});
/** A project whose PostToolUse hook writes its name into `log`, with instructions and a command. */
function project(root: string, name: string, log: string): string {
  const folder = join(root, name);
  const hook = join(folder, '.circle', 'hook.mjs');
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(
    hook,
    `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name + '\n')});`,
  );
  writeFileSync(
    join(folder, '.circle', 'settings.json'),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            matcher: 'ls',
            hooks: [
              { type: 'command', command: process.execPath, args: [hook] },
            ],
          },
        ],
      },
    }),
  );
  writeFileSync(join(folder, 'AGENTS.md'), `Instructions of ${name}.\n`);
  writeFileSync(join(folder, `${name}.txt`), name);
  return folder;
}
async function appFor(
  t: Context,
  replies: Message[],
  trusted: ('one' | 'two')[] = ['one', 'two'],
) {
  const root = realpathSync(scratch(t));
  const home = join(root, 'home');
  mkdirSync(home);
  const log = join(root, 'hooks.txt');
  const one = project(root, 'one', log);
  const two = project(root, 'two', log);
  let settings = { ...defaultSettings(), mcpServers: {} };
  for (const name of trusted)
    settings = trustFolder(settings, name === 'one' ? one : two);
  saveSettings(settings, home);
  const model = new ScriptedModel(replies.map((message) => ({ message })));
  const app = new SessionApp(one, home, structuredClone(settings));
  const ui = app as any;
  ui.screen.render = () => {};
  app.terminal = {
    platform: process.platform,
    write: () => {},
    input: () => {},
    kill: () => {},
  };
  app.applyRunSettings();
  await app.attach({
    workspace: one,
    home,
    userHome: join(root, 'user'),
    settings,
    model,
    headless: true,
  });
  cleanup(t, () => app.close());
  const stored = (id: string) => {
    const store = new CheckpointStore(home);
    try {
      return store.get(id);
    } finally {
      store.close();
    }
  };
  return { app, ui, root, home, log, one, two, model, stored };
}
const choose = async (app: SessionApp, ui: any, option: string) => {
  await until(() => Boolean(app.state.dialog));
  const dialog = app.state.dialog!;
  const at = dialog.options.indexOf(option);
  assert(at >= 0, dialog.options.join(', '));
  while (dialog.focus !== at) ui.handle({ type: 'key', key: 'down', char: '' });
  ui.handle({ type: 'key', key: 'enter', char: '' });
};

test('/cd takes the conversation, its mode and its plan to the other folder, where that folder’s hooks and instructions count', async (t) => {
  const f = await appFor(t, [
    calls('ls', { path: '.' }),
    says('in one'),
    calls('ls', { path: '.' }),
    says('in two'),
  ]);
  await f.app.submit('look around');
  const before = f.app.runtime!;
  const id = before.session.id;
  before.policy.setYolo(id, true);
  before.setMode('accept-edits');
  mkdirSync(dirname(before.planFile.path), { recursive: true });
  writeFileSync(before.planFile.path, '# The plan\n');
  await f.app.command('cd', '../two');

  const owner = f.app.runtime!;
  assert.notEqual(owner, before);
  assert.equal(owner.session.id, id);
  assert.equal(owner.options.workspace, f.two);
  assert.equal(owner.mode, 'accept-edits');
  assert.notEqual(owner.planFile.path, before.planFile.path);
  assert.match(readFileSync(owner.planFile.path, 'utf8'), /# The plan/);
  assert.equal(f.app.workspace, f.two);
  assert.equal(f.app.state.workspace, f.two);
  assert.equal(f.stored(id)!.workspace, f.two);
  assert.match(f.app.state.notices.join('\n'), /moved to .*two · was in .*one/);

  await f.app.submit('and here?');
  const last = f.model.requests.at(-1)!;
  const words = last.messages.map((message) => message.content).join('\n');
  assert.match(words, /look around/, 'the history came along');
  assert.match(words, /moved this conversation to another folder: .*two/);
  assert.match(
    last.messages.findLast((message) => message.role === 'tool')!.content,
    /two\.txt/,
  );
  const prompt = last.system + '\n' + words;
  assert.match(prompt, /Instructions of two\./);
  assert.match(last.system, /Working directory: .*two\n/);
  assert.deepEqual(readFileSync(f.log, 'utf8').trim().split('\n'), [
    'one',
    'two',
  ]);

  // The list of sessions follows: it is of this folder now, and no copy was left behind
  const store = owner.store;
  assert.deepEqual(
    store.list(f.two).map((session) => session.id),
    [id],
  );
  assert.deepEqual(store.list(f.one), []);
});

test('/cd asks before a folder without trust, and a no changes nothing', async (t) => {
  const f = await appFor(t, [says('hello'), says('still here')], ['one']);
  await f.app.submit('hi');
  const runtime = f.app.runtime!;
  let moving = f.app.command('cd', f.two);
  await until(() => Boolean(f.app.state.dialog));
  assert.match(f.app.state.dialog!.body, /two\n/);
  assert.match(f.app.state.dialog!.body, /It holds: .*AGENTS\.md/);
  await choose(f.app, f.ui, 'stay here');
  await moving;
  assert.equal(f.app.runtime, runtime);
  assert.equal(f.app.workspace, f.one);
  assert.equal(f.stored(runtime.session.id)!.workspace, f.one);
  assert.equal(isFolderTrusted(loadSettings(f.home), f.two), false);
  await f.app.submit('go on');
  assert.equal(f.model.requests.length, 2);

  moving = f.app.command('cd', f.two);
  await choose(f.app, f.ui, 'trust this folder');
  await moving;
  assert.equal(f.app.workspace, f.two);
  assert.equal(isFolderTrusted(loadSettings(f.home), f.two), true);
});

test('/cd follows a renamed project, and each conversation keeps the folder it is in', async (t) => {
  const f = await appFor(t, [says('hello'), says('second'), says('moved on')]);
  await f.app.submit('hi');
  const first = f.app.runtime!.session.id;
  await f.app.command('new', '');
  await f.app.submit('another');
  const second = f.app.runtime!.session.id;
  const renamed = join(f.root, 'one renamed');
  renameSync(f.one, renamed);
  saveSettings(trustFolder(loadSettings(f.home), renamed), f.home);
  await f.app.command('cd', renamed);
  assert.equal(f.app.runtime!.session.id, second);
  assert.equal(f.app.workspace, renamed);
  assert.equal(
    (await f.app.submit('go on'), f.app.runtime!.harness.messages).at(-1)!
      .content,
    'moved on',
  );
  // The other conversation was not moved with it, and is still open where it was
  await f.app.command('resume', second);
  await f.ui.changeSession(first);
  assert.equal(f.app.runtime!.session.id, first);
  assert.equal(f.app.workspace, f.one);
  await f.ui.changeSession(second);
  assert.equal(f.app.workspace, renamed);
});

test('/cd refuses a folder that is not there and work that would be lost, and moves an empty session', async (t) => {
  const f = await appFor(t, []);
  const failed = () => f.app.state.notices.at(-1)!;
  for (const [typed, words] of [
    ['nowhere', /No such folder: .*nowhere/],
    ['one.txt', /Not a folder: .*one\.txt/],
  ] as const) {
    await f.app.command('cd', typed).catch((error) => f.ui.fail(error));
    assert.match(failed(), words);
    assert.equal(f.app.workspace, f.one);
  }
  const job = await f.app.runtime!.jobs.startShell(
    `"${process.execPath}" -e "setTimeout(() => {}, 60000)"`,
    { sessionId: f.app.runtime!.session.id },
  );
  await f.app.command('cd', f.two).catch((error) => f.ui.fail(error));
  assert.match(failed(), /background tasks are running/);
  await f.app.runtime!.jobs.stop(job.id, 'user');
  await until(() =>
    f.app.runtime!.jobs.list().every((row) => row.status !== 'running'),
  );
  // Nothing was said in it: an empty session there takes its place
  await f.app.command('cd', f.two);
  assert.equal(f.app.workspace, f.two);
  assert.equal(f.app.runtime!.options.workspace, f.two);
  assert.equal(existsSync(join(f.two, 'two.txt')), true);
});

test('a move that fails leaves the conversation open where it was', async (t) => {
  const f = await appFor(t, [says('hello'), says('still here')]);
  await f.app.submit('hi');
  const id = f.app.runtime!.session.id;
  const create = f.ui.createRuntime.bind(f.app);
  let failing = true;
  f.ui.createRuntime = (options: { workspace: string }, view: unknown) => {
    if (failing && options.workspace === f.two) throw Error('cannot open it');
    return create(options, view);
  };
  await assert.rejects(f.ui.moveSession(f.two), /cannot open it/);
  failing = false;
  assert.equal(f.app.runtime!.session.id, id);
  assert.equal(f.app.workspace, f.one);
  assert.equal(f.stored(id)!.workspace, f.one);
  await f.app.submit('go on');
  assert.equal(f.app.runtime!.harness.messages.at(-1)!.content, 'still here');
});

test('a folder after /cd is read as typed, quoted or dragged in, and completed folder by folder', (t) => {
  const root = realpathSync(scratch(t));
  for (const name of ['alpha', 'alpine/deep', '.hidden', 'with space'])
    mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, 'also.txt'), '');
  const at = (typed: string) => typedFolder(typed, root);
  assert.equal(at('alpha'), join(root, 'alpha'));
  assert.equal(at('./alpha/../alpine/'), join(root, 'alpine'));
  assert.equal(at('"with space"'), join(root, 'with space'));
  assert.equal(at("'with space'"), join(root, 'with space'));
  assert.equal(at(`"${root}"`), root);
  assert.equal(
    typedFolder('with\\ space', root, 'linux'),
    join(root, 'with space'),
  );
  assert.deepEqual(completeFolder('al', root), ['alpha/', 'alpine/']);
  assert.deepEqual(completeFolder('alpine/', root), ['alpine/deep/']);
  assert.deepEqual(completeFolder('', root), [
    'alpha/',
    'alpine/',
    'with space/',
  ]);
  assert.deepEqual(completeFolder('.h', root), ['.hidden/']);
  assert.deepEqual(completeFolder('nowhere/', root), []);
});

test('tab completes the folder after /cd and enter goes there', async (t) => {
  const f = await appFor(t, [says('hello')]);
  await f.app.submit('hi');
  const key = (key: string, char = '') =>
    f.ui.handle({ type: 'key', key, char });
  f.ui.composer.set('/cd ../tw');
  f.ui.composer.update();
  assert.equal(f.app.state.completion?.kind, 'folder');
  key('tab');
  assert.equal(f.app.state.draft, '/cd ../two/');
  key('enter');
  await until(() => f.app.workspace === f.two);
});

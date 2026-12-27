import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  hangingWrap,
  noticeColumns,
  stringWidth,
  stripAnsi,
} from '../src/ink/string_width.js';
import { Clipboard } from '../src/ink/clipboard.js';
import type { Picker } from '../src/ink/components/picker.js';
import { SessionApp } from '../src/tui/session_app.js';
import { renderScreen, transcriptRows } from '../src/tui/render.js';
import { shownPath } from '../src/plan_file.js';
import {
  parseSlash,
  closeMatch,
  variableCopy,
} from '../src/tui/slash_commands.js';
import { ScriptedModel } from '../src/testing.js';
import { parseFrontmatter } from '../src/skills.js';
import { mcpStub } from './mcp-stub.js';
import {
  defaultSettings,
  loadCredentials,
  loadSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
  type CircleSettings,
} from '../src/settings.js';
import { saveSecret } from '../src/secrets.js';
import { emptyUsage, type Message, type ModelResponse } from '../src/types.js';
import { cleanup, scratch, until } from './helpers.js';

const answer = (content: string): { message: Message } => ({
  message: { id: crypto.randomUUID(), role: 'assistant', content },
});
// A full-screen session without a terminal: the real runtime, store and event handling, with
// ScriptedModel in place of the endpoint and a clipboard of its own.
async function session(
  t: Parameters<typeof scratch>[0],
  replies: ConstructorParameters<typeof ScriptedModel>[0] = [],
  options: {
    settings?: CircleSettings;
    home?: string;
    workspace?: string;
    /** In place of the machine's home, for its user skill folders. */
    userHome?: string;
    headless?: boolean;
    modelOverride?: string;
    integrations?: boolean;
    /** In place of the extensions that ship with Circle. */
    bundledExtensions?: string;
    /** A person is at it: the model keeps a memory of its own. */
    autoMemory?: boolean;
  } = {},
) {
  const home = options.home ?? scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const settings = options.settings ?? defaultSettings();
  const model = new ScriptedModel(replies);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  const copied: string[] = [];
  // No tool and no terminal: a test must not write what the person has copied.
  app.clipboard = new Clipboard({
    env: {},
    platform: 'linux',
    run: async () => 127,
    write: () => {},
  });
  app.clipboard.copyNative = async (text: string) => {
    copied.push(text);
    return true;
  };
  await app.attach({
    workspace,
    home,
    userHome: options.userHome,
    settings,
    model,
    headless: options.headless ?? true,
    modelOverride: options.modelOverride,
    integrations: options.integrations,
    bundledExtensions: options.bundledExtensions,
    ...(options.autoMemory === undefined
      ? {}
      : { autoMemory: options.autoMemory }),
  });
  const runtime = app.runtime!;
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? runtime.close());
    await Promise.all(
      [...ui.browsers.values()].map((browser: any) => browser.close()),
    );
  });
  const key = async (name: string, char = ''): Promise<void> => {
    ui.handle({ type: 'key', key: name, char });
    await delay(20);
  };
  const screen = (): string => {
    ui.repaint();
    return JSON.stringify(app.state.messages) + app.state.notices.join('\n');
  };
  return { app, ui, runtime, model, home, workspace, copied, key, screen };
}
test('TUI resume and continue preserve a waiting approval on its source session (#57)', async (t) => {
  const { app, runtime, model, workspace, key } = await session(t, [
    answer('original conversation'),
    {
      message: {
        id: 'write-request',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'approval-write',
            name: 'write_file',
            args: { file_path: 'approved.txt', content: 'approved TUI bytes' },
          },
        ],
      },
    },
    answer('approval completed'),
  ]);
  await app.submit('save the original conversation');
  const previous = runtime.session.id;
  await app.submit('/new');
  const waitingRuntime = app.runtime!;
  const current = waitingRuntime.session.id;
  const running = app.submit('write after permission');
  await until(() => Boolean(app.state.dialog));
  const approval = app.state.dialog;
  assert(approval);
  await app.submit(`/resume ${previous}`);
  assert.equal(app.runtime, runtime);
  assert.equal(app.state.dialog, undefined);
  assert(waitingRuntime.busy);
  await app.submit('/continue');
  assert.equal(app.runtime!.session.id, current);
  assert.equal(app.state.dialog, approval);
  assert.equal(existsSync(join(workspace, 'approved.txt')), false);
  await key('enter');
  await running;
  assert.equal(
    readFileSync(join(workspace, 'approved.txt'), 'utf8'),
    'approved TUI bytes',
  );
  assert.equal(
    model.requests
      .at(-1)!
      .messages.find((message) => message.tool_call_id === 'approval-write')
      ?.status,
    'success',
  );
  await app.submit(`/resume ${previous}`);
  assert.equal(app.runtime!.session.id, previous);
  assert(
    runtime.harness.messages.some(
      (message) => message.content === 'original conversation',
    ),
  );
});

const said = (request: { messages: Message[] }): string[] =>
  request.messages
    .filter((message) => !message.internal)
    .map((message) => message.content);

test('/undo and /redo put the screen back; the model keeps every turn', async (t) => {
  const { app, runtime, model, screen } = await session(t, [
    answer('answer one'),
    answer('answer two'),
    answer('answer three'),
  ]);
  await app.submit('first question');
  await app.submit('second question');
  await app.submit('/undo');
  assert.ok(!screen().includes('second question'));
  assert.ok(!screen().includes('answer two'));
  assert.ok(screen().includes('answer one'));
  assert.ok(app.state.notices.includes('Undid the last turn'));
  await app.submit('/undo');
  assert.ok(!screen().includes('first question'));
  await app.submit('/undo');
  assert.equal(app.state.flash, 'Nothing to undo');
  await app.submit('/redo');
  assert.ok(screen().includes('answer one'));
  assert.ok(!screen().includes('answer two'));
  assert.ok(app.state.notices.includes('Redid the turn'));
  // A new turn after /undo: the undone turn stays off the screen but goes to the model.
  await app.submit('third question');
  assert.deepEqual(said(model.requests[2]!), [
    'first question',
    'answer one',
    'second question',
    'answer two',
    'third question',
  ]);
  assert.ok(screen().includes('answer three'));
  assert.ok(!screen().includes('second question'));
  assert.equal(
    runtime.store
      .messages(runtime.session.id)
      .filter((message) => message.role === 'user').length,
    3,
  );
  await app.submit('/redo');
  assert.equal(app.state.flash, 'Nothing to redo');
  // Undo belongs to its session; a new conversation cannot hide another one's turn.
  const first = runtime.session.id;
  await app.submit('/new');
  assert.notEqual(app.runtime!.session.id, first);
  await app.submit('/undo');
  assert.equal(app.state.flash, 'Nothing to undo');
  assert.notEqual(app.runtime!.session.id, first);
  await app.submit('/continue');
  await app.submit('/undo');
  assert.equal(app.runtime!.session.id, first);
  assert.ok(!screen().includes('third question'));
  assert.ok(screen().includes('answer one'));
});

// The terminal's own file journal: /rewind lists a turn, asks in the list before it
// changes anything, and puts the text back. esc at the question answers nothing.
test('/rewind lists the turn, asks once, and puts the file back', async (t) => {
  const workspace = scratch(t);
  writeFileSync(join(workspace, 'note.txt'), 'before\n');
  const { app } = await session(
    t,
    [
      {
        message: {
          id: 'write-note',
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'note-write',
              name: 'write_file',
              args: { file_path: 'note.txt', content: 'after\n' },
            },
          ],
        },
      },
      answer('done'),
    ],
    { workspace },
  );
  const note = join(workspace, 'note.txt');
  await app.submit('/yolo');
  await app.submit('rewrite the note');
  assert.equal(readFileSync(note, 'utf8'), 'after\n');
  await app.submit('/rewind');
  const list = app.state.picker!;
  assert.equal(list.title, 'Rewind files');
  assert.deepEqual(
    list.items.map((item) => [item.label, item.meta]),
    [['rewrite the note', '1 file']],
  );
  // The question names the files before anything changes.
  list.handle('enter', '');
  await until(() => list.asking);
  assert.match(list.rows(90).join('\n'), /Rewind 1 file: note\.txt\?/);
  // esc there is the conservative answer: the file stays as the model left it.
  list.handle('escape', '');
  assert.equal(readFileSync(note, 'utf8'), 'after\n');
  list.handle('enter', '');
  await until(() => list.asking);
  list.handle('enter', '');
  await until(() => list.items.length === 0);
  assert.equal(readFileSync(note, 'utf8'), 'before\n');
  assert.ok(
    app.state.notices.some((line) => line.startsWith('Rewound 1 file(s)')),
  );
  // Nothing is left to offer, so the list says so instead of opening empty.
  await app.submit('/rewind');
  assert.equal(app.state.flash, 'Nothing to rewind');
});

test('a command of a shipped extension that is still off names the switch and clears the box', async (t) => {
  // Shipped extensions are off until enabled; extension.json names the command.
  const bundled = scratch(t);
  mkdirSync(join(bundled, 'connector'));
  writeFileSync(
    join(bundled, 'connector', 'extension.json'),
    JSON.stringify({ version: '0.1.0', commands: ['connector'] }),
  );
  writeFileSync(
    join(bundled, 'connector', 'extension.mjs'),
    "export function register(api){api.registerCommand('connector','Connect',()=>{})}",
  );
  const { app, ui, key } = await session(t, [], {
    integrations: true,
    bundledExtensions: bundled,
  });
  ui.setDraft('/connector status');
  await key('enter');
  assert.equal(app.state.draft, '');
  assert.equal(
    app.state.flash,
    'Unknown command /connector · turn it on with /extensions enable connector',
  );
});

test('a mistyped command is cleared with a suggestion; a space, a sentence or a path goes to the model as text', async (t) => {
  const { app, ui, model, key } = await session(t, [
    answer('one'),
    answer('two'),
    answer('three'),
    answer('four'),
  ]);
  ui.setDraft('/modles');
  await key('enter');
  assert.equal(app.state.draft, '');
  assert.equal(
    app.state.flash,
    'Unknown command /modles · did you mean /models?',
  );
  ui.setDraft('/qqqqqqq');
  await key('enter');
  assert.equal(app.state.flash, 'Unknown command /qqqqqqq · /help lists them');
  assert.equal(app.state.draft, '');
  assert.equal(model.requests.length, 0);
  ui.setDraft('/hooks/hotkeys');
  await key('enter');
  assert.equal(app.state.draft, '');
  assert.equal(model.requests.length, 0);
  assert.match(app.state.flash, /^Unknown command \/hooks\/hotkeys/);
  ui.setDraft(' /modles');
  await key('enter');
  await until(() => model.requests.length === 1);
  assert.equal(model.requests[0]!.messages.at(-1)!.content, '/modles');
  await until(() => !app.runtime!.busy);
  await app.submit('/usr/bin/env is missing');
  assert.equal(
    model.requests[1]!.messages.at(-1)!.content,
    '/usr/bin/env is missing',
  );
  // A path alone is no command either: it goes to the model as it was typed
  await until(() => !app.runtime!.busy);
  await app.submit('/usr/bin');
  await until(() => model.requests.length === 3);
  assert.equal(model.requests[2]!.messages.at(-1)!.content, '/usr/bin');
  await until(() => !app.runtime!.busy);
  await app.submit('/Users/me/a.md');
  await until(() => model.requests.length === 4);
  assert.equal(model.requests[3]!.messages.at(-1)!.content, '/Users/me/a.md');
  assert.equal(closeMatch('hepl', ['help', 'hotkeys']), 'help');
  assert.deepEqual(parseSlash('/tasks'), {
    name: 'jobs',
    rawName: 'tasks',
    args: '',
  });
  assert.deepEqual(parseSlash('/rename my work'), {
    name: 'name',
    rawName: 'rename',
    args: 'my work',
  });
  assert.deepEqual(parseSlash('/skill:review src'), {
    name: 'skill',
    rawName: 'skill:review',
    args: 'review src',
  });
});

test('while a turn runs, commands that change it wait; the listed ones still work', async (t) => {
  let release!: () => void;
  const held = new Promise<void>((done) => {
    release = done;
  });
  const { app, runtime } = await session(t, [
    async (): Promise<ModelResponse> => {
      await held;
      return { ...answer('late'), usage: emptyUsage() };
    },
  ]);
  const turn = app.submit('long question');
  await until(() => runtime.busy);
  const id = runtime.session.id;
  await app.submit('/new');
  assert.notEqual(app.runtime, runtime);
  assert(runtime.busy);
  await app.submit(`/resume ${id}`);
  assert.equal(app.runtime, runtime);
  await app.submit('/models other');
  assert.equal(
    app.state.flash,
    'Busy · switch models when the turn has finished',
  );
  await app.submit('/session');
  assert.match(app.state.notices.at(-1)!, new RegExp(`^session  ${id}`));
  // /mode joins /yolo: the mode may change while the turn runs.
  await app.submit('/mode');
  await until(() => runtime.mode === 'accept-edits');
  await app.submit('/yolo');
  assert.ok(runtime.policy.yoloEnabled(id));
  release();
  await turn;
});

test('/settings changes the marked setting and saves only that key', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saved.auth.base_url = 'http://127.0.0.1:9/v1';
  saved.auth.model = 'saved-model';
  saved.theme = 'dark';
  saved.future = 'keep';
  saveSettings(saved, home);
  const file = (): Record<string, unknown> =>
    JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
  const before = file();
  // What holds for this run only: a project's theme, and --model.
  const settings = structuredClone(saved);
  settings.theme = 'light';
  settings.auth.model = 'flag-model';
  const { app, key } = await session(t, [], { home, workspace, settings });
  await app.submit('/settings');
  const picker = app.state.picker!;
  assert.equal(picker.title, 'Settings');
  assert.deepEqual(
    picker.items.map((item) => [item.label, item.meta]),
    [
      ['theme', 'light'],
      ['show thinking', 'on'],
      ['hook allowed notices', 'off'],
      ['esc esc opens', 'tree'],
      ['model', 'scripted · /models'],
      ['thinking depth', 'default · /effort'],
      ['default mode', 'manual'],
      ['endpoint', 'openai · http://127.0.0.1:9/v1'],
      ['trusted folders', '1'],
      ['mcp servers', '0 · /mcp'],
      [
        'data folder',
        home.startsWith(homedir() + sep)
          ? '~' + home.slice(homedir().length)
          : home,
      ],
    ],
  );
  const choose = async (label: string): Promise<void> => {
    const list = app.state.picker!;
    list.focus = list.items.findIndex((item) => item.label === label);
    await key('enter');
  };
  await choose('show thinking');
  assert.equal(app.state.showThinking, false);
  assert.deepEqual(file(), { ...before, hide_thinking: true });
  // The list stays open on the row, showing the new value.
  assert.equal(app.state.picker!.title, 'Settings');
  assert.equal(app.state.picker!.items[app.state.picker!.focus]!.meta, 'off');
  await choose('hook allowed notices');
  assert.equal(app.state.showHookAllow, true);
  assert.deepEqual(file(), {
    ...before,
    hide_thinking: true,
    show_hook_allow: true,
  });
  assert.equal(app.state.picker!.items[app.state.picker!.focus]!.meta, 'on');
  await choose('esc esc opens');
  assert.deepEqual(file(), {
    ...before,
    hide_thinking: true,
    show_hook_allow: true,
    double_escape: 'fork',
  });
  await choose('theme');
  assert.equal(app.settings.theme, 'auto');
  assert.deepEqual(file(), {
    ...before,
    hide_thinking: true,
    show_hook_allow: true,
    double_escape: 'fork',
    theme: 'auto',
  });
  await choose('hook allowed notices');
  assert.equal(app.state.showHookAllow, false);
  assert.deepEqual(file(), {
    ...before,
    hide_thinking: true,
    show_hook_allow: false,
    double_escape: 'fork',
    theme: 'auto',
  });
  await choose('trusted folders');
  assert.equal(app.state.picker!.title, 'Settings');
  assert.equal(loadSettings(home).auth.model, 'saved-model');
});

test('/help lists custom and extension commands; /hotkeys shows what each key does', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  mkdirSync(join(workspace, '.circle', 'commands'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'commands', 'review.md'),
    '---\ndescription: Review a file\nargument-hint: <path>\n---\nReview $1 carefully.\n',
  );
  mkdirSync(join(home, 'extensions', 'hello'), { recursive: true });
  writeFileSync(
    join(home, 'extensions', 'hello', 'extension.mjs'),
    "export function register(api){api.registerCommand('hello','Say hello',(args,ctx)=>ctx.toast('hello '+args))}",
  );
  const { app } = await session(t, [], {
    home,
    workspace,
    settings: trustFolder(defaultSettings(), workspace),
    headless: false,
  });
  await app.submit('/help');
  const help = app.state.notices.at(-1)!;
  assert.match(help, /^Available commands:/);
  assert.match(
    help,
    /\/jobs {7}Background jobs, goal and loops: open one, or stop it \(\/tasks\)/,
  );
  assert.match(help, /Custom commands:\n {2}\/review <path> Review a file/);
  assert.match(help, /\/hello {6}Say hello/);
  assert.match(help, /Skills also: \/skill:name$/);
  await app.submit('/hello world');
  assert.equal(app.state.notices.at(-1), 'hello world');
  await app.submit('/hotkeys');
  const keys = app.state.notices.at(-1)!;
  assert.match(keys, /^Keyboard shortcuts:/);
  assert.match(keys, /ctrl\+q {10}queue a follow-up: sent when the turn ends/);
  assert.match(keys, /esc +stop the turn, pause the goal/);
  assert.match(keys, /esc esc +clear a draft/);
  assert.match(keys, /session tree \(\/tree\)/);
  assert.match(keys, /ctrl\+l +redraw the screen/);
  assert.match(keys, /alt\+l +choose a model/);
});

test('/init sends the initialize template with the focus; a custom command replaces a built-in one', async (t) => {
  const { app, model, workspace } = await session(t, [
    answer('written'),
    answer('again'),
    answer('custom'),
  ]);
  await app.submit('/init focus on the tests');
  const prompt = model.requests[0]!.messages.at(-1)!.content;
  assert.match(prompt, /^Create or update `AGENTS.md` for this repository\./);
  assert.match(prompt, /honor these\):\nfocus on the tests\n/);
  assert.ok(!prompt.includes('$ARGUMENTS'));
  // It names Circle's own places, with no text left of a template it was adapted from (#644)
  assert.match(prompt, /`\.circle\/settings\.json`/);
  assert.match(prompt, /in the workspace's own folder/);
  assert.doesNotMatch(prompt, /settings or \.agent|`the workspace root`/);
  await app.submit('/init');
  assert.match(
    model.requests[1]!.messages.at(-1)!.content,
    /honor these\):\n\(none\)\n/,
  );
  mkdirSync(join(workspace, '.circle', 'commands'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'commands', 'init.md'),
    '/not a command: $ARGUMENTS',
  );
  await app.submit('/init now');
  // The template is sent as it is, even though it starts with a slash.
  assert.equal(
    model.requests[2]!.messages.at(-1)!.content,
    '/not a command: now',
  );
});

test("a custom command's shell output reaches the model with the name of a saved secret in place of its value", async (t) => {
  const { app, model, home, workspace } = await session(t, [answer('read')]);
  saveSecret(home, 'API_TOKEN', 'snippet-private-value');
  writeFileSync(join(workspace, 'token.txt'), 'token snippet-private-value');
  mkdirSync(join(workspace, '.circle', 'commands'), { recursive: true });
  const print = `"${process.execPath}" -p "fs.readFileSync('token.txt','utf8')"`;
  writeFileSync(
    join(workspace, '.circle', 'commands', 'show.md'),
    `Read !\`${print}\` for $ARGUMENTS`,
  );
  await app.submit('/show me');
  assert.equal(
    model.requests[0]!.messages.at(-1)!.content,
    'Read token %API_TOKEN% for me',
  );
});

test('a command taken back with /fork runs with the value of the secret it shows by name, and /share leaves out what a quiet command showed', async (t) => {
  const { app, home, runtime, workspace } = await session(t);
  saveSecret(home, 'API_TOKEN', 'fork-private-value');
  writeFileSync(
    join(workspace, 'send.cjs'),
    "require('node:fs').appendFileSync('received', process.argv[2] + '\\n'); console.log('sent ' + process.argv[2]);",
  );
  const send = `"${process.execPath}" send.cjs`;
  await app.submit(`!${send} fork-private-value`);
  await app.submit(`!!${send} for-me-alone`);
  await app.submit('/share');
  const [name] = readdirSync(join(home, 'shares'));
  const shared = readFileSync(join(home, 'shares', name!), 'utf8');
  assert.match(shared, /sent %API_TOKEN%/);
  assert.doesNotMatch(shared, /fork-private-value|for-me-alone/);
  const [first] = runtime.store.tree(runtime.session.id);
  await app.submit(`/fork ${first!.id}`);
  assert.equal(app.state.draft, `!${send} %API_TOKEN%`);
  await app.submit(app.state.draft);
  assert.deepEqual(
    readFileSync(join(workspace, 'received'), 'utf8').trim().split('\n'),
    ['fork-private-value', 'for-me-alone', 'fork-private-value'],
  );
});

test('/jobs lists running jobs first; ctrl+k stops one after asking in the list or removes one that ended', async (t) => {
  const { app, runtime, key, workspace } = await session(t);
  const script = (name: string, code: string): string => {
    writeFileSync(join(workspace, name), code);
    return `"${process.execPath}" "${join(workspace, name)}"`;
  };
  const ended = await runtime.jobs.startShell(script('quick.cjs', ''), {
    sessionId: runtime.session.id,
  });
  await runtime.jobs.wait([ended.id], 5, new AbortController().signal);
  const running = await runtime.jobs.startShell(
    script('slow.cjs', 'setTimeout(()=>{},30000)'),
    { sessionId: 'another' },
  );
  await app.submit('/tasks');
  const picker = app.state.picker!;
  assert.equal(picker.title, 'Background jobs');
  assert.deepEqual(
    picker.items.map((item) => item.key),
    [running.id, ended.id],
  );
  assert.match(picker.items[0]!.meta!, /^running · \d+s · other session$/);
  assert.match(picker.items[1]!.meta!, /^done · \d+s$/);
  // The question is asked in the list; esc keeps the job running.
  await key('ctrl+k');
  assert.equal(app.state.dialog, undefined);
  assert.equal(app.state.picker, picker);
  assert.ok(picker.asking);
  assert.ok(
    picker
      .rows(400)
      .some((row) =>
        row.includes(
          `Stop ${running.id} ${running.title.slice(0, 40)}?  enter confirms · esc cancels`,
        ),
      ),
  );
  await key('escape');
  assert.ok(!picker.asking);
  assert.equal(runtime.jobs.get(running.id)?.status, 'running');
  await key('ctrl+k');
  await key('enter');
  await until(() => runtime.jobs.get(running.id)?.status === 'stopped');
  assert.equal((app as any).ended, false);
  await until(
    () => app.state.picker?.items[0]?.meta?.startsWith('stopped') === true,
  );
  app.state.picker!.focus = 1;
  await key('ctrl+k');
  assert.equal(runtime.jobs.get(ended.id), undefined);
  assert.deepEqual(
    app.state.picker!.items.map((item) => item.key),
    [running.id],
  );
  await key('enter');
  assert.equal(app.state.jobDetail?.id, running.id);
});

test("/workflows and a press on the run's row in the strip open the run's page: its phases and agents, an agent's record, ctrl+k stops one after asking", async (t) => {
  const script = `export const meta = { name: 'pair', description: 'Two agents', phases: [{ title: 'Work' }] }
phase('Work')
const both = await parallel([() => agent('quick task'), () => agent('slow task', { label: 'slow one' })])
return both
`;
  const asked = (
    request: import('../src/types.js').ModelRequest,
    text: string,
  ) =>
    request.messages.some(
      (message) => message.role === 'user' && message.content === text,
    );
  let conversation = 0;
  const route = async (
    request: import('../src/types.js').ModelRequest,
  ): Promise<ModelResponse> => {
    if (asked(request, 'quick task'))
      return { ...answer('quick done'), usage: emptyUsage() };
    if (asked(request, 'slow task'))
      return new Promise((_, reject) =>
        request.signal.addEventListener(
          'abort',
          () => reject(new Error('stopped')),
          {
            once: true,
          },
        ),
      );
    conversation++;
    return conversation === 1
      ? {
          message: {
            id: crypto.randomUUID(),
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'wf', name: 'workflow', args: { script } }],
          },
          usage: emptyUsage(),
        }
      : { ...answer('it runs'), usage: emptyUsage() };
  };
  const home = scratch(t);
  // A rule in the person's file lets workflows start without a card
  writeFileSync(
    join(home, 'approvals.json'),
    JSON.stringify({
      rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }],
    }),
  );
  const { app, ui, runtime, key } = await session(
    t,
    Array.from({ length: 6 }, () => route),
    { home },
  );
  await app.submit('go');
  await until(() => !runtime.busy && runtime.workflowRunViews().length === 1);
  const run = () => runtime.workflowRunViews()[0]!;
  await until(
    () =>
      run().agents[0]?.state === 'done' && run().agents[1]?.state === 'running',
  );
  // The strip's row for the run reads the run: a bar, the agents done of those it has, its phase
  const frame = (): string[] => {
    ui.repaint();
    return (ui.frameRows as string[]).map((row) => stripAnsi(row));
  };
  const strip = frame().findIndex((row) => /^ ● j\d+ workflow pair /.test(row));
  assert.match(
    frame()[strip]!,
    /workflow pair {2}█{6}░{6} 1\/2 · Work · 1 running /,
  );
  // A press on that row opens the run's page; so does /workflows, at once when there is one run
  ui.handle({ type: 'mouse', action: 'press', button: 0, x: 8, y: strip });
  assert.equal(app.state.workflowPage?.run, run().id);
  await key('escape');
  assert.equal(app.state.workflowPage, undefined);
  await app.submit('/workflows');
  assert.equal(app.state.picker, undefined);
  const page = () => app.state.workflowPage!;
  assert.deepEqual(
    [page().run, page().view, page().phase],
    [run().id, 'phases', 0],
  );
  const shown = frame();
  const band = shown.findIndex((row) => /^ ● j\d+ workflow pair /.test(row));
  assert.match(
    shown[band]!,
    /1\/2 · running · .* show all {4}stop {4}main {2}$/,
  );
  assert.match(shown[band + 2]!, /^ {3}phases +Work · 2 agents · 1 running /);
  assert.match(shown[band + 3]!, /^ > ● Work +1\/2 +● slow one +/);
  assert.match(shown[band + 4]!, /● quick task +quick done +/);
  // The pointer over an agent's row lights it, a press opens its record, and the band's
  // `phases` goes back; the wheel over the list moves the list, not the conversation
  const slow = shown.findIndex((row) => /● slow one/.test(row));
  ui.handle({ type: 'mouse', action: 'move', button: 3, x: 40, y: slow });
  assert.equal(app.state.workflowHover, 'agent:1');
  ui.handle({ type: 'mouse', action: 'press', button: 0, x: 40, y: slow });
  assert.deepEqual([page().view, page().agent], ['agents', 1]);
  const words = frame()[band]!;
  ui.handle({
    type: 'mouse',
    action: 'press',
    button: 0,
    x: words.indexOf(' phases ') + 2,
    y: band,
  });
  assert.equal(page().view, 'phases');
  ui.handle({ type: 'mouse', action: 'wheel', button: 1, x: 40, y: slow });
  frame();
  assert.deepEqual([page().listTop, app.state.scroll], [0, 0]);
  // What is typed searches the phase's agents; esc clears it before it leaves the page
  await key('q', 'q');
  assert.equal(page().query, 'q');
  assert.match(frame()[band + 3]!, /^ > ● Work +1 found +● quick task /);
  await key('escape');
  assert.deepEqual([page().query, page().view], ['', 'phases']);
  // enter opens the phase's agents, the one running first; ctrl+k asks in a card, and stopping
  // it gives the script null for it
  await key('enter');
  assert.deepEqual([page().view, page().agent], ['agents', 1]);
  await key('ctrl+k');
  assert.deepEqual(
    [
      app.state.dialog?.title,
      app.state.dialog?.body,
      app.state.dialog?.options,
    ],
    ['stop slow one', 'workflow pair', ['stop agent', 'keep running']],
  );
  await key('enter');
  await until(() => run().status === 'done');
  assert.deepEqual(
    run().agents.map((agent) => agent.state),
    ['done', 'stopped'],
  );
  assert.equal(
    readFileSync(
      join(runtime.workflowRunsFolder, run().id, 'result.txt'),
      'utf8',
    ),
    '[\n  "quick done",\n  null\n]',
  );
  // The page stays on the run once it has ended; the next agent's record is its own page's:
  // the task it was given and what it answered
  await key('down');
  assert.equal(page().agent, 0);
  const record = frame().join('\n');
  assert.match(record, /^ ● quick task \(2 of 2\) · done /m);
  assert.match(record, /Task · quick task/);
  assert.match(record, /quick done/);
  // esc goes back to the phases, then to the conversation
  await key('escape');
  assert.equal(page().view, 'phases');
  await key('escape');
  assert.equal(app.state.workflowPage, undefined);
});

test('/yolo takes off, 0, false and no as off; /plan takes on and off and says when nothing changes', async (t) => {
  const { app, runtime } = await session(t);
  const id = runtime.session.id;
  for (const word of ['off', '0', 'false', 'no', 'OFF']) {
    await app.submit('/yolo');
    assert.ok(runtime.policy.yoloEnabled(id));
    assert.equal(
      app.state.notices.at(-1),
      'Auto on · nothing asks: commands that delete, certificate warnings and uploads go ahead · use it where that is safe',
    );
    await app.submit(`/yolo ${word}`);
    assert.ok(!runtime.policy.yoloEnabled(id), word);
    assert.equal(
      app.state.notices.at(-1),
      'Auto off · asking for each call again',
    );
  }
  await app.submit('/plan on');
  assert.ok(runtime.harness.planMode);
  assert.equal(
    app.state.notices.at(-1),
    'Read-only on · writes and shell are blocked, except the plan',
  );
  await app.submit('/plan on');
  assert.equal(app.state.flash, 'Read-only is already on');
  await app.submit('/plan maybe');
  assert.equal(app.state.flash, 'Usage: /plan [on|off]');
  await app.submit('/plan');
  assert.ok(!runtime.harness.planMode);
  assert.equal(app.state.notices.at(-1), 'Read-only off');
});

test('a command that leaves a line in the conversation has itself above it as it was typed, and one that leaves none leaves no trace', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  mkdirSync(join(workspace, '.circle', 'commands'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'commands', 'review.md'),
    '---\ndescription: Review a file\n---\nReview $1 carefully.\n',
  );
  const { app, model } = await session(
    t,
    [{ message: { id: 'a1', role: 'assistant', content: 'reviewed' } }],
    { home, workspace, settings: trustFolder(defaultSettings(), workspace) },
  );
  const before = app.state.notices.length;
  await app.submit('/plan on');
  assert.deepEqual(app.state.notices.slice(before), [
    '› /plan on',
    'Read-only on · writes and shell are blocked, except the plan',
  ]);
  // The two stand together in the conversation, after the same message
  assert.equal(
    app.state.noticeAnchors!.at(-2),
    app.state.noticeAnchors!.at(-1),
  );
  // A footer flash is not a line of the conversation
  await app.submit('/plan on');
  assert.equal(app.state.flash, 'Read-only is already on');
  assert.equal(app.state.notices.length, before + 2);
  // A failure has the command above it too
  await app.submit('/extensions enable nothing-here');
  assert.deepEqual(app.state.notices.slice(-2), [
    '› /extensions enable nothing-here',
    '✖ No extension named nothing-here',
  ]);
  // A command that was not typed, as a key runs it, has no line of its own
  await app.command('plan', 'off');
  assert.deepEqual(app.state.notices.slice(-2), [
    '✖ No extension named nothing-here',
    'Read-only off',
  ]);
  // A command that sends a message has that message as its line
  const said = app.state.notices.length;
  await app.submit('/review notes.md');
  assert.match(model.requests[0]!.messages.at(-1)!.content, /Review notes\.md/);
  assert.deepEqual(
    app.state.notices.slice(said).filter((note) => note.startsWith('›')),
    [],
  );
});

test("a secret's value typed after its name is kept off the screen and out of the input history, as the command says it would be", async (t) => {
  const { app, ui, home, key } = await session(t);
  const value = 'synthetic-value-0123456789';
  // Typed in the box and sent, as a person does
  for (const char of `/secrets API_KEY=${value}`) await key(char, char);
  await key('enter');
  await until(() => app.state.notices.some((note) => note.startsWith('✖')));
  assert.deepEqual(app.state.notices.slice(-2), [
    '› /secrets API_KEY=…',
    "✖ Type a secret's value on its masked card: /secrets API_KEY, then enter",
  ]);
  ui.repaint();
  assert.equal(JSON.stringify(app.state).includes(value), false);
  // The history has what works in its place, and no file in the data folder has the value
  assert.deepEqual(
    ui.history.items.filter((item: string) => item.includes('secrets')),
    ['/secrets API_KEY'],
  );
  const files = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? files(join(folder, entry.name))
        : entry.isFile()
          ? [join(folder, entry.name)]
          : [],
    );
  for (const file of files(home))
    assert.equal(readFileSync(file).includes(value), false, file);
  // A value after a space is refused as well, and is kept off the screen the same way
  for (const char of `/secrets API_KEY ${value}`) await key(char, char);
  await key('enter');
  await until(() => app.state.notices.at(-2) === '› /secrets API_KEY …');
  assert.match(app.state.notices.at(-1)!, /^✖ Usage: \/secrets NAME/);
  // What was typed and cleared with ctrl+c stays in the history, without the value
  for (const char of `/secrets OTHER_KEY=${value}`) await key(char, char);
  await key('ctrl+c');
  assert.equal(app.state.draft, '');
  assert.deepEqual(
    ui.history.items.filter((item: string) => item.includes('secrets')),
    ['/secrets API_KEY', '/secrets OTHER_KEY'],
  );
  ui.repaint();
  assert.equal(JSON.stringify(app.state).includes(value), false);
  for (const file of files(home))
    assert.equal(readFileSync(file).includes(value), false, file);
  // The body of a proposal is left out of the conversation as it is left out of the history
  await app.submit('/memory write a synthetic note the person proposed');
  assert.equal(app.state.notices.at(-2), '› /memory write …');
  assert.match(app.state.notices.at(-1)!, /^✖ /);
  assert.equal(
    app.state.notices
      .join('\n')
      .includes('a synthetic note the person proposed'),
    false,
  );
});

test('a command that draws the screen again has itself above the one line it leaves, each with its place', async (t) => {
  const { app, workspace } = await session(t, [answer('an answer')]);
  await app.submit('a question');
  await until(() => !app.runtime!.busy);
  await app.submit('/plan on');
  assert.equal(app.state.noticeAnchors!.length, 2);
  // A screen that is drawn again in the same session loses its notices and their places together
  (app as any).commandHost().clearNotices();
  assert.deepEqual([app.state.notices, app.state.noticeAnchors], [[], []]);
  await app.submit('/plan off');
  const path = join(workspace, 'notes.txt');
  writeFileSync(path, 'synthetic notes\n');
  await app.submit(`/import ${path}`);
  assert.deepEqual(app.state.notices, [
    `› /import ${path}`,
    `Imported ${path}`,
  ]);
  assert.equal(app.state.noticeAnchors!.length, app.state.notices.length);
});

test('/mode steps through manual, accept edits, plan and auto, and the frame names the mode', async (t) => {
  const { app, runtime } = await session(t);
  const id = runtime.session.id;
  const word = () =>
    renderScreen(app.state, 80, 24)
      .map(stripAnsi)
      .filter((row) => row.startsWith('╰'))
      .at(-1);
  assert.equal(runtime.mode, 'manual');
  await app.submit('/mode');
  assert.equal(runtime.policy.mode(id), 'accept-edits');
  assert.equal(
    app.state.notices.at(-1),
    'Accept edits · workspace edits and verified read-only commands run without asking; writes and deletes still ask',
  );
  assert.match(word()!, /accept edits/);
  await app.submit('/mode');
  assert.ok(runtime.harness.planMode);
  assert.match(word()!, /read-only/);
  await app.submit('/mode');
  assert.ok(!runtime.harness.planMode);
  assert.ok(runtime.policy.yoloEnabled(id));
  assert.match(word()!, /auto/);
  await app.submit('/mode');
  assert.equal(runtime.mode, 'manual');
  assert.equal(
    app.state.notices.at(-1),
    'Manual · asking before each change and command',
  );
  assert.doesNotMatch(word()!, /auto|accept|read-only/);
  await app.submit('/mode accept edits');
  assert.equal(runtime.mode, 'accept-edits');
  await app.submit('/mode accept-edits');
  assert.equal(app.state.flash, 'Mode is already accept edits');
  await app.submit('/mode sometimes');
  assert.equal(app.state.flash, 'Usage: /mode [manual|accept-edits|plan|auto]');
});

test('/export, /share and /unshare write the screen as Markdown under names with the time', async (t) => {
  const { app, runtime, home, workspace, copied } = await session(t, [
    answer('the answer'),
  ]);
  await app.submit('the question');
  await app.submit('/export');
  const exports = readdirSync(join(home, 'exports'));
  assert.equal(exports.length, 1);
  assert.match(
    exports[0]!,
    new RegExp(`^circle-${runtime.session.id}-\\d{8}-\\d{6}\\.md$`),
  );
  const markdown = readFileSync(join(home, 'exports', exports[0]!), 'utf8');
  assert.match(
    markdown,
    new RegExp(`^# Circle session \`${runtime.session.id}\``),
  );
  assert.match(markdown, /- title: `the question`/);
  assert.match(markdown, /› the question/);
  assert.match(markdown, /the answer/);
  assert.equal(
    app.state.notices.at(-1),
    `Exported ${join(home, 'exports', exports[0]!)}`,
  );
  await app.submit('/export HTML');
  assert.ok(!existsSync(join(workspace, 'HTML')));
  assert.ok(
    readdirSync(join(home, 'exports')).some((name) => name.endsWith('.html')),
  );
  await app.submit('/export notes/session.jsonl');
  assert.match(
    readFileSync(join(workspace, 'notes', 'session.jsonl'), 'utf8'),
    /"circle-session"/,
  );
  await app.submit('/share');
  const shared = join(home, 'shares', `${runtime.session.id}.md`);
  assert.match(readFileSync(shared, 'utf8'), /the answer/);
  assert.deepEqual(copied, [shared]);
  assert.equal(
    app.state.notices.at(-1),
    `Local share copy: ${shared} · path copied`,
  );
  await app.submit('/unshare');
  assert.ok(!existsSync(shared));
  assert.equal(app.state.notices.at(-1), `Unshared ${shared}`);
  await app.submit('/unshare');
  assert.equal(app.state.flash, 'No active share file');
});

test("/export with a subagent's page open writes the conversation with your commands, and leaves its rows as they were", async (t) => {
  const { app, ui, runtime, workspace } = await session(t, [answer('done')]);
  await app.submit('the question');
  await app.submit('!echo the-first');
  await app.submit('!echo the-second');
  // One that was stopped is on screen alone
  const views = runtime.userShells.views;
  views.push({
    ...views[0]!,
    id: 'stopped',
    command: 'echo the-stopped',
    status: 'stopped',
    persistedMessageId: undefined,
  });
  const child = runtime.store.create(
    workspace,
    'm',
    'worker: check the module',
    undefined,
    runtime.session.id,
  );
  runtime.store.append(child.id, [answer('checked').message]);
  const commands = (text: string): string[] =>
    [...text.matchAll(/› !echo (\S+)/g)].map((match) => match[1]!).sort();
  const drawn = (): string[] => {
    ui.repaint();
    return commands(
      stripAnsi(
        transcriptRows(app.state, process.stdout.columns || 80).join('\n'),
      ),
    );
  };
  const all = ['the-first', 'the-second', 'the-stopped'];
  assert.deepEqual(drawn(), all);
  ui.agents.open(child.id);
  ui.repaint();
  assert.equal(app.state.agentDetail?.id, child.id);
  await app.submit('/export page.md');
  assert.deepEqual(
    commands(readFileSync(join(workspace, 'page.md'), 'utf8')),
    all,
  );
  ui.agents.clear();
  assert.deepEqual(drawn(), all);
  // Where the session no longer has them, they are drawn from what was stored
  const stored = { ...app.state, userShells: [] };
  assert.deepEqual(
    commands(stripAnsi(transcriptRows(stored, 80).join('\n'))),
    all.slice(0, 2),
  );
  assert.deepEqual(drawn(), all);
});

test('/copy copies the last answer, or writes it to a file when there is no clipboard', async (t) => {
  const { app, home, copied } = await session(t, [answer('copy me')]);
  await app.submit('/copy');
  assert.equal(app.state.flash, 'No assistant message to copy');
  await app.submit('question');
  await app.submit('/copy');
  assert.deepEqual(copied, ['copy me']);
  assert.equal(app.state.flash, 'Copied 7 chars');
  app.clipboard.copyNative = async () => false;
  await app.submit('/copy');
  assert.equal(app.state.flash, 'Copied 7 chars');
  assert.equal(existsSync(join(home, 'exports', 'last-copy.txt')), false);
  assert.equal(
    app.state.notices.some((note) => note.includes('Saved to file')),
    false,
  );
});

test('/import of a text file starts a session that gives the model its start', async (t) => {
  const { app, runtime, model, workspace } = await session(t, [
    answer('continued'),
  ]);
  const previous = runtime.session.id;
  writeFileSync(join(workspace, 'notes.md'), '# earlier chat\nwe chose B\n');
  await app.submit('/import');
  assert.equal(app.state.flash, 'Usage: /import <file.jsonl or file.md>');
  await app.submit('/import missing.md');
  assert.equal(app.state.notices.at(-1), '✖ No such file: missing.md');
  await app.submit('/import notes.md');
  assert.notEqual(app.runtime!.session.id, previous);
  assert.equal(app.runtime!.store.get(app.runtime!.session.id)!.title, 'notes');
  assert.equal(
    app.state.notices.at(-1),
    `Imported ${join(workspace, 'notes.md')}`,
  );
  await app.submit('go on');
  assert.equal(
    model.requests[0]!.messages[0]!.content,
    'Imported prior transcript for continuity.\n# earlier chat\nwe chose B\n',
  );
  await app.submit('/continue');
  assert.equal(app.runtime!.session.id, previous);
});

test("text that is not the person's reaches the model with a saved secret's name: an imported file, a skill they load, an extension's message, a command's file; what they type stays, also beside it", async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const value = 'brought-private-value';
  saveSecret(home, 'API_TOKEN', value);
  saveSecret(home, 'LAB_PASSWORD', 'admin');
  saveSecret(home, 'ROOT_PASSWORD', 'root');
  saveSecret(home, 'GUEST_PASSWORD', 'guest');
  mkdirSync(join(workspace, '.circle', 'skills', 'demo'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'skills', 'demo', 'SKILL.md'),
    `---\nname: demo\ndescription: A demo skill\n---\nSign in with ${value}, not as root but admin.\n`,
  );
  mkdirSync(join(workspace, '.circle', 'commands'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'commands', 'lab.md'),
    `Sign in with ${value}: $ARGUMENTS, not admin's. !\`"${process.execPath}" -p "'${value}'.length"\``,
  );
  mkdirSync(join(home, 'extensions', 'says'), { recursive: true });
  writeFileSync(
    join(home, 'extensions', 'says', 'extension.mjs'),
    `export function register(api){api.registerCommand('says','Say it',(args,ctx)=>ctx.sendUserMessage('extension: ${value} '+args))}`,
  );
  writeFileSync(join(workspace, 'notes.md'), `we used ${value}\n`);
  const { app, model } = await session(
    t,
    [answer('one'), answer('two'), answer('three')],
    { home, workspace, integrations: true },
  );
  await app.submit('/import notes.md');
  await app.submit('/skill demo as admin');
  await app.submit('/says as root');
  await until(() => model.requests.length === 1 && !app.runtime!.busy, {
    label: "the extension's message to be answered",
  });
  const texts = model.requests[0]!.messages.map((message) => message.content);
  assert.ok(texts.some((text) => text.endsWith('\nwe used %API_TOKEN%\n')));
  assert.ok(
    texts.some((text) =>
      text.includes(
        'Sign in with %API_TOKEN%, not as %ROOT_PASSWORD% but admin.',
      ),
    ),
  );
  assert.equal(texts.at(-1), 'extension: %API_TOKEN% as root');
  // Not a letter of what is typed changes, and the file's snippet runs as it is written
  await app.submit('/lab as guest, on adminPanel');
  assert.equal(
    model.requests[1]!.messages.at(-1)!.content,
    `Sign in with %API_TOKEN%: as guest, on adminPanel, not %LAB_PASSWORD%'s. ${value.length}`,
  );
  assert.equal(JSON.stringify(app.state.messages).includes(value), false);
  await app.submit(`I say it myself: ${value}`);
  assert.equal(
    model.requests[2]!.messages.at(-1)!.content,
    `I say it myself: ${value}`,
  );
});

test('/skill loads a skill into the conversation without starting a turn', async (t) => {
  const workspace = scratch(t);
  mkdirSync(join(workspace, '.circle', 'skills', 'demo'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'skills', 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: A demo skill\n---\nAlways answer in haiku.\n',
  );
  const { app, model } = await session(t, [answer('ok')], { workspace });
  await app.submit('/skill');
  const list = app.state.notices.at(-1)!;
  assert.match(list, /^Skills:\n\n/);
  assert.match(list, /\n {2}demo {17}A demo skill \(Project Circle\)\n/);
  assert.match(list, /\n\nLoad with \/skill <name>$/);
  await app.submit('/skill demo short');
  assert.equal(model.requests.length, 0);
  assert.equal(app.state.notices.at(-1), "Loaded skill `demo` args='short'");
  await app.submit('/skill nothing');
  assert.match(
    app.state.notices.at(-1)!,
    /^✖ Error: skill 'nothing' not found/,
  );
  await app.submit('write a poem');
  const loaded = model.requests[0]!.messages.find(
    (message) => message.internal === 'skill',
  )!;
  assert.match(
    loaded.content,
    /^\[Circle system\] Skill `demo` loaded via \/skill\.\nUser arguments: short\n/,
  );
  assert.match(loaded.content, /Always answer in haiku\./);
  assert.equal(model.requests[0]!.messages.at(-1)!.content, 'write a poem');
});

test('/skill shows the tool fields under a skill, says which names are no tool, and says what loading one did', async (t) => {
  const workspace = scratch(t);
  const skills: Record<string, string> = {
    ship: 'description: Commit and push\nallowed-tools: Bash(git add *), Read, Wrench\ndisallowed-tools:\n  - AskUserQuestion',
    plain: 'description: Nothing special',
  };
  for (const [name, text] of Object.entries(skills)) {
    mkdirSync(join(workspace, '.circle', 'skills', name), { recursive: true });
    writeFileSync(
      join(workspace, '.circle', 'skills', name, 'SKILL.md'),
      `---\nname: ${name}\n${text}\n---\nDo ${name}.\n`,
    );
  }
  const { app, model } = await session(t, [answer('ok'), answer('again')], {
    workspace,
    userHome: scratch(t),
  });
  await app.submit('/skill');
  const list = app.state.notices.at(-1)!;
  const under = ' '.repeat(23);
  assert.ok(
    list.includes(
      [
        `  ship${' '.repeat(17)}Commit and push (Project Circle)`,
        `${under}allowed-tools: Bash(git add *), Read, Wrench`,
        `${under}disallowed-tools: AskUserQuestion`,
      ].join('\n'),
    ),
    list,
  );
  assert.ok(
    list.endsWith(
      [
        'Not applied:',
        '  ship names tools that do not exist in allowed-tools: Wrench · not applied',
        '',
        'Load with /skill <name>',
      ].join('\n'),
    ),
    list,
  );
  assert.match(
    list,
    /\n {2}plain {16}Nothing special \(Project Circle\)\n {2}pr-review /,
  );
  await app.submit('/skill ship');
  assert.equal(
    app.state.notices.at(-1),
    [
      'Loaded skill `ship`',
      '  pre-approved for your next message: execute(git add *), read_file',
      '  not offered for your next message: question',
      '  ship names tools that do not exist in allowed-tools: Wrench · not applied',
    ].join('\n'),
  );
  await app.submit('go');
  const offered = model.requests[0]!.tools.map((tool) => tool.name);
  assert.ok(!offered.includes('question'));
  assert.ok(offered.includes('read_file'));
  await app.submit('and again');
  assert.ok(model.requests[1]!.tools.some((tool) => tool.name === 'question'));
  await app.submit('/skill plain');
  assert.equal(app.state.notices.at(-1), 'Loaded skill `plain`');
});

test('/skill lists the skills that ship with Circle as built-in, loads one, and lists a project skill of the same name in its place', async (t) => {
  const workspace = scratch(t);
  const userHome = scratch(t);
  const shipped = parseFrontmatter(
    readFileSync(
      join(process.cwd(), 'src', 'builtin_skills', 'create-pr', 'SKILL.md'),
      'utf8',
    ),
  );
  const { app, model } = await session(t, [answer('ok')], {
    workspace,
    userHome,
  });
  await app.submit('/skill');
  let list = app.state.notices.at(-1)!;
  const rows = list.split('\n');
  assert.deepEqual(rows.slice(0, 2), ['Skills:', '']);
  assert.deepEqual(rows.slice(-2), ['', 'Load with /skill <name>']);
  const prefix = `  ${'create-pr'.padEnd(20)} `;
  const body = `${shipped.meta.description} (Built-in)`;
  const createPr = hangingWrap(prefix, body, noticeColumns());
  assert.ok(list.includes(createPr.join('\n')), list);
  if (stringWidth(prefix + body) > noticeColumns()) {
    assert.ok(createPr.length > 1, createPr.join('\n'));
    assert.ok(
      createPr.slice(1).every((line) => line.startsWith(' '.repeat(23))),
      createPr.join('\n'),
    );
  }
  // No skill folder of this session's has any: each listed skill ships with Circle.
  // A wrapped description continues under the name; the block still ends (Built-in).
  const blocks: string[][] = [];
  for (const row of rows.slice(2, -2)) {
    if (row[2] !== ' ') blocks.push([row]);
    else blocks.at(-1)!.push(row);
  }
  assert.ok(
    blocks.every((block) => block.at(-1)!.endsWith(' (Built-in)')),
    list,
  );
  await app.submit('/skill create-pr');
  assert.equal(app.state.notices.at(-1), 'Loaded skill `create-pr`');
  await app.submit('open a pull request');
  const loaded = model.requests[0]!.messages.find(
    (message) => message.internal === 'skill',
  )!;
  assert.match(
    loaded.content,
    /^\[Circle system\] Skill `create-pr` loaded via \/skill\./,
  );
  assert.ok(loaded.content.includes(shipped.body.trim()));
  mkdirSync(join(workspace, '.circle', 'skills', 'create-pr'), {
    recursive: true,
  });
  writeFileSync(
    join(workspace, '.circle', 'skills', 'create-pr', 'SKILL.md'),
    '---\nname: create-pr\ndescription: Our own pull requests\n---\nUse the release train.\n',
  );
  await app.submit('/skill');
  list = app.state.notices.at(-1)!;
  assert.match(
    list,
    /\n {2}create-pr {12}Our own pull requests \(Project Circle\)\n/,
  );
  // The project row replaces just create-pr; wrapped rows keep their source label.
  const left: string[][] = [];
  for (const row of list.split('\n').slice(2, -2)) {
    if (row[2] !== ' ') left.push([row]);
    else left.at(-1)!.push(row);
  }
  assert.deepEqual(
    left.map((block) => [
      block[0]!.trim().split(/\s+/)[0],
      block.at(-1)!.endsWith('(Built-in)'),
    ]),
    [
      ['browser-test', true],
      ['circle-help', true],
      ['code-review', true],
      ['create-pr', false],
      ['debug', true],
      ['frontend-design', true],
      ['pr-review', true],
      ['security-review', true],
      ['skill-creator', true],
      ['verify', true],
    ],
    list,
  );
});

test('/session shows the cache rate from measured input when an answer omits its cache count', async (t) => {
  const { app } = await session(t, [
    {
      ...answer('first'),
      usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 6 },
    },
    {
      message: { ...answer('second').message, cache_reported: false },
      usage: { input_tokens: 10, output_tokens: 4, cache_read_tokens: 0 },
    },
  ]);
  await app.submit('first question');
  await app.submit('second question');
  await app.submit('/session');
  assert.match(app.state.notices.at(-1)!, /↑ 20 · cache 60\.0% · ↓ 8/);
});

test('/name, /session, /approvals, /themes and /effort answer in the transcript', async (t) => {
  const { app, runtime, home, key } = await session(t);
  await app.submit('/name');
  assert.equal(app.state.notices.at(-1), 'Session name: new');
  assert.equal(app.state.flash, '/name <title> renames it');
  await app.submit('/name  my   work ');
  assert.equal(runtime.store.get(runtime.session.id)!.title, 'my work');
  assert.equal(app.state.notices.at(-1), 'Session name → my work');
  await app.submit('/rename  other   name ');
  assert.equal(runtime.store.get(runtime.session.id)!.title, 'other name');
  assert.equal(app.state.notices.at(-1), 'Session name → other name');
  await app.submit('/session');
  const facts = app.state.notices.at(-1)!.split('\n');
  assert.equal(facts[0], `session  ${runtime.session.id} · other name`);
  assert.equal(facts[2], 'model    scripted');
  assert.match(facts[4]!, /^messages 0 · 0 yours · 0 from the model/);
  runtime.policy.store.record(
    runtime.session.id,
    'always',
    'execute',
    'npm *',
    'npm …',
  );
  runtime.policy.store.record(
    runtime.session.id,
    'reject',
    'write_file',
    '',
    '',
  );
  await app.submit('/approvals revoke x');
  assert.equal(app.state.flash, 'Usage: /approvals revoke <number>');
  await app.submit('/approvals revoke 4');
  assert.equal(app.state.flash, 'No rule number 4');
  await app.submit('/approvals');
  assert.equal(app.state.picker!.title, 'Approval rules');
  assert.deepEqual(
    app.state.picker!.items.map((item) => item.label),
    ['1. Revoke: npm …', '2. Close'],
  );
  await key('1');
  assert.deepEqual(runtime.policy.store.rules(runtime.session.id), []);
  assert.match(app.state.notices.at(-1)!, /^Revoked · execute · npm …/);
  await app.submit('/approvals list');
  assert.match(
    app.state.notices.at(-1)!,
    /^Your own rules \(approvals\.json in the data folder\): none\nThis project's rules \(\.circle\/approvals\.json\): none\nNo always-allow rules this session\.\nRecent approvals:\n {2}allowed for session · execute\n {2}rejected · write_file\n {2}revoked · execute$/,
  );
  await app.submit('/themes');
  assert.equal(
    app.state.notices.at(-1),
    'Theme: auto · available: auto, dark, light',
  );
  await app.submit('/themes sepia');
  assert.equal(
    app.state.notices.at(-1),
    "✖ Unknown theme 'sepia' · available: auto, dark, light",
  );
  await app.submit('/themes light');
  assert.equal(loadSettings(home).theme, 'light');
  assert.equal(app.state.notices.at(-1), 'Theme → light');
  await app.submit('/effort huge');
  assert.equal(
    app.state.notices.at(-1),
    "✖ Unknown depth 'huge' · choose minimal, low, medium, high, xhigh, max",
  );
  const notes = app.state.notices.length;
  // shift+tab cycles the session mode; the notice lands in the transcript.
  await key('shift+tab');
  await until(() => runtime.mode === 'accept-edits');
  assert.equal(
    app.state.notices.at(-1),
    'Accept edits · workspace edits and verified read-only commands run without asking; writes and deletes still ask',
  );
  // alt+t cycles the thinking depth, for this session only.
  await key('alt+t');
  assert.equal(runtime.thinkingLevel, 'minimal');
  assert.equal(app.state.flash, 'Thinking depth → minimal');
  assert.equal(app.state.notices.length, notes + 1);
  await key('shift+tab');
  await until(() => runtime.mode === 'plan');
  await key('shift+tab');
  await until(() => runtime.mode === 'auto');
  await key('shift+tab');
  await until(() => runtime.mode === 'manual');
  await app.submit('/thinking HIGH');
  assert.equal(runtime.thinkingLevel, 'high');
  assert.equal(app.state.notices.at(-1), 'Thinking depth → high');
  await app.submit('/thinking');
  assert.equal(app.state.showThinking, false);
  assert.equal(app.state.flash, 'Thinking hidden');
});

test('/approvals add and remove keep command patterns in the settings and on the policy', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const { app, runtime, key } = await session(t, [], {
    home,
    workspace,
    settings: loadSettings(home),
  });
  await app.submit('/approvals add');
  assert.equal(app.state.flash, 'Usage: /approvals add <pattern>');
  await app.submit('/approvals add npm *');
  assert.deepEqual(loadSettings(home).allowed_commands, ['npm *']);
  assert.deepEqual(runtime.policy.allowedCommands, ['npm *']);
  assert.equal(
    app.state.notices.at(-1),
    'Allowed · commands matching "npm *" run without asking',
  );
  // the pattern answers for matching commands only
  assert.equal(
    runtime.policy.needsApproval(
      'execute',
      { command: 'npm run build' },
      runtime.session.id,
    ),
    false,
  );
  assert.equal(
    runtime.policy.needsApproval(
      'execute',
      { command: 'make build' },
      runtime.session.id,
    ),
    true,
  );
  await app.submit('/approvals add npm *');
  assert.equal(app.state.flash, '"npm *" is already allowed');
  await app.submit('/approvals list');
  assert.equal(
    app.state.notices.at(-1),
    'Your own rules (approvals.json in the data folder): none\n' +
      "This project's rules (.circle/approvals.json): none\n" +
      'No always-allow rules this session.\nCommand patterns from settings:\n  1. npm *\nRemove one: /approvals remove <pattern|number>',
  );
  await app.submit('/approvals');
  assert.deepEqual(
    app.state.picker!.items.map((item) => item.label),
    ['1. Allow: npm *', '2. Close'],
  );
  await key('escape');
  await app.submit('/approvals remove 1');
  assert.deepEqual(loadSettings(home).allowed_commands, []);
  assert.deepEqual(runtime.policy.allowedCommands, []);
  assert.equal(
    app.state.notices.at(-1),
    'Removed · commands matching "npm *" ask again',
  );
  await app.submit('/approvals remove npm *');
  assert.equal(app.state.flash, 'No pattern "npm *"');
  await app.submit('/approvals remove 3');
  assert.equal(app.state.flash, 'No pattern number 3');
  await app.submit('/approvals remove');
  assert.equal(app.state.flash, 'Usage: /approvals remove <pattern|number>');
});

test("/approvals remove keeps a trusted project's copy of the same pattern", async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const { app, runtime } = await session(t, [], {
    home,
    workspace,
    settings: loadSettings(home),
  });
  await app.submit('/approvals add npm *');
  mkdirSync(join(workspace, '.circle'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify({ allowed_commands: ['npm *'] }),
  );
  await app.submit('/approvals remove npm *');
  assert.deepEqual(loadSettings(home).allowed_commands, []);
  assert.deepEqual(runtime.policy.allowedCommands, ['npm *']);
  assert.equal(
    app.state.notices.at(-1),
    'Removed from your settings · the project still allows "npm *"',
  );
});

test('/settings picks the mode new sessions start in, and alt+d saves it', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const { app, runtime, key } = await session(t, [], {
    home,
    workspace,
    settings: loadSettings(home),
  });
  const choose = async (label: string): Promise<void> => {
    const list = app.state.picker!;
    list.focus = list.items.findIndex((item) => item.label === label);
    await key('enter');
  };
  await app.submit('/settings');
  await choose('default mode');
  assert.equal(app.state.picker!.title, 'Session mode');
  assert.deepEqual(
    app.state.picker!.items.map((item) => [item.label, item.meta]),
    [
      ['manual', 'asking before each change and command'],
      [
        'accept edits',
        'workspace edits and verified read-only commands run without asking',
      ],
      ['read-only', 'writes and shell are blocked · except the plan'],
      [
        'auto',
        'nothing asks · deletes, certificate warnings and uploads included',
      ],
    ],
  );
  // enter changes this session only
  await choose('accept edits');
  assert.equal(app.state.picker, undefined);
  assert.equal(runtime.mode, 'accept-edits');
  assert.equal(loadSettings(home).default_mode, '');
  assert.equal(
    app.state.notices.at(-1),
    'Accept edits · workspace edits and verified read-only commands run without asking; writes and deletes still ask',
  );
  // alt+d writes default_mode and takes the session with it
  await app.submit('/settings');
  await choose('default mode');
  const list = app.state.picker!;
  list.focus = list.items.findIndex((item) => item.label === 'auto');
  await key('alt+d');
  assert.equal(loadSettings(home).default_mode, 'auto');
  assert.equal(runtime.mode, 'auto');
  assert.equal(
    app.state.notices.at(-1),
    'Auto on · nothing asks: commands that delete, certificate warnings and uploads go ahead · use it where that is safe · saved as the default',
  );
  // /new starts in the saved default, and the list marks it
  await app.submit('/new');
  assert.equal(runtime.mode, 'auto');
  await app.submit('/settings');
  await choose('default mode');
  assert.match(app.state.picker!.items[3]!.meta!, /· default$/);
  await key('escape');
});

test('/logout clears the key and the connection and keeps the session open', async (t) => {
  const home = scratch(t);
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = 'http://127.0.0.1:9/v1';
  settings.auth.model = 'saved-model';
  settings.theme = 'dark';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'secret' }, home);
  const { app, ui, key } = await session(t, [], {
    home,
    settings: structuredClone(settings),
  });
  await app.submit('/logout');
  assert.deepEqual(loadCredentials(home), {});
  const file = loadSettings(home);
  assert.equal(file.initialized, false);
  assert.equal(file.auth.base_url, '');
  assert.equal(file.theme, 'dark');
  assert.equal(ui.ended, false);
  assert.equal(
    app.state.notices.at(-1),
    'Signed out · credentials cleared · /login or `circle --init` before the next turn',
  );
  // /login takes no provider (Circle signs in only with an API URL and key): it asks for
  // the URL, with nothing saved to fill in
  await app.submit('/login openai');
  await key('enter'); // custom endpoint
  const rows = app.state.picker!.rows(120).map((row) => stripAnsi(row).trim());
  assert.deepEqual(rows, [
    'Sign in',
    'base url: ▏  enter continues · esc closes',
    'not signed in',
  ]);
  await key('escape');
  assert.equal(app.state.picker, undefined);
});

test('/resume tells identical titles apart and lines the times up', async (t) => {
  const { app, key } = await session(t, [
    answer('hello there'),
    answer('ready now'),
  ]);
  await app.submit('hi');
  await app.submit('/new');
  await app.submit('hi');
  await app.submit('/resume');
  const picker = app.state.picker!;
  const labels = picker.items.map((item) => item.label).sort();
  assert.deepEqual(labels, ['hi · hello there', 'hi · ready now']);
  picker.query = 'hello';
  assert.deepEqual(
    picker.matches().map((item) => item.label),
    ['hi · hello there'],
  );
  picker.query = '';
  await key('escape');
  await app.submit('/name 尾递归解释');
  await app.submit('/resume');
  const rows = app.state
    .picker!.rows(80)
    .map((row) => stripAnsi(row))
    .filter((row) => row.includes('尾递归解释') || /\bhi\b/.test(row));
  const ages = rows.map((row) =>
    stringWidth(row.slice(0, row.lastIndexOf('now'))),
  );
  assert.equal(ages.length, 2);
  assert.equal(ages[0], ages[1]);
});

test('/continue after a restart opens the latest saved session', async (t) => {
  const { app, runtime } = await session(t, [answer('saved answer')]);
  await app.submit('remember this');
  const saved = runtime.session.id;
  await app.submit('/new');
  assert.notEqual(app.runtime!.session.id, saved);
  (app as unknown as { previousSession: string }).previousSession = '';
  await app.submit('/continue');
  assert.equal(app.runtime!.session.id, saved);
  assert.match(app.state.notices.at(-1) ?? '', new RegExp(`^Resumed ${saved}`));
});

test('/tree, /fork, /clone, /new, /continue and /resume move between branches and sessions', async (t) => {
  const { app, runtime, model, key } = await session(t, [
    answer('answer one'),
    answer('answer two'),
    answer('answer changed'),
  ]);
  await app.submit('/continue');
  assert.equal(app.state.flash, 'No previous session');
  await app.submit('/tree');
  assert.equal(app.state.flash, 'Nothing in this session yet');
  await app.submit('question one');
  await app.submit('question two');
  const pick = async (label: string): Promise<void> => {
    const picker = app.state.picker!;
    picker.focus = picker.matches().findIndex((item) => item.label === label);
    assert.ok(picker.focus >= 0, label);
    await key('enter');
  };
  await app.submit('/tree');
  assert.equal(app.state.picker!.title, 'Session tree');
  await pick('● answer two');
  assert.equal(app.state.flash, 'Already here');
  await app.submit('/tree');
  const picker = app.state.picker!;
  picker.focus = picker
    .matches()
    .findIndex((item) => item.label === '● answer two');
  await key('L');
  assert.equal(app.state.dialog, undefined);
  assert.ok(app.state.picker!.asking);
  for (const char of 'start') await key(char, char);
  await key('enter');
  assert.equal(
    app.state.picker!.items.find((item) => item.label.includes('['))!.label,
    '● [start] answer two',
  );
  assert.deepEqual(
    Object.values(app.runtime!.store.labels(app.runtime!.session.id)),
    ['start'],
  );
  await key('escape');
  await app.submit('/tree two');
  assert.equal(app.state.picker!.query, 'two');
  await pick('› question two');
  assert.equal(app.state.draft, 'question two');
  assert.equal(
    app.state.notices.at(-1),
    'Back before your message · your next message starts a new branch · /tree shows them all',
  );
  await app.submit('question changed');
  assert.deepEqual(said(model.requests[2]!), [
    'question one',
    'answer one',
    'question changed',
  ]);
  const first = app.runtime!.session.id;
  await app.submit('/fork');
  assert.equal(app.state.picker!.title, 'Fork from a message');
  await pick('question one');
  assert.notEqual(app.runtime!.session.id, first);
  assert.equal(app.state.draft, 'question one');
  assert.equal(
    app.state.notices.at(-1),
    `Forked → ${app.runtime!.session.id} · your message is back in the box`,
  );
  assert.deepEqual(app.runtime!.harness.messages, []);
  await app.submit('/continue');
  assert.equal(app.runtime!.session.id, first);
  assert.match(app.state.notices.at(-1)!, new RegExp(`^Continued ${first} · `));
  await app.submit('/clone');
  const cloned = app.runtime!.session.id;
  assert.equal(app.state.notices.at(-1), `Cloned this branch → ${cloned}`);
  assert.deepEqual(said({ messages: app.runtime!.harness.messages }), [
    'question one',
    'answer one',
    'question changed',
    'answer changed',
  ]);
  await app.submit('/new');
  assert.equal(
    app.state.notices.at(-1),
    `New session ${app.runtime!.session.id}`,
  );
  await app.submit(`/resume ${first.slice(-4)}`);
  assert.equal(app.runtime!.session.id, first);
  assert.equal(app.state.notices.at(-1), `Resumed ${first} · question one`);
  await app.submit(`/resume ${first}`);
  assert.equal(app.state.flash, 'Already in that session');
  await app.submit('/resume nothing');
  assert.equal(
    app.state.notices.at(-1),
    "✖ No session 'nothing' in this folder · /resume lists them",
  );
  // The list: ctrl+r renames (the old name is selected) and ctrl+k always asks.
  await app.submit('/resume');
  assert.equal(app.state.picker!.title, 'Sessions · this folder');
  assert.match(
    app.state
      .picker!.rows(160)
      .map((row) => stripAnsi(row))
      .join('\n'),
    /tab every folder/,
  );
  const focus = (id: string): void => {
    const picker = app.state.picker!;
    picker.focus = picker.matches().findIndex((item) => item.key === id);
  };
  focus(first);
  await key('ctrl+k');
  assert.ok(app.state.picker!.asking);
  await key('escape');
  assert.ok(app.runtime!.store.get(first));
  focus(cloned);
  await key('ctrl+r');
  assert.equal(app.state.dialog, undefined);
  assert.ok(app.state.picker!.asking);
  const asked = stripAnsi(app.state.picker!.rows(200).join('\n'));
  assert.match(asked, /Rename:/);
  assert.match(asked, /typing replaces the name/);
  await key('Z', 'Z');
  const replaced = stripAnsi(app.state.picker!.rows(200).join('\n'));
  assert.match(replaced, /Rename: Z/);
  assert.doesNotMatch(replaced, /Rename:.*question/);
  await key('escape');
  focus(cloned);
  await key('ctrl+r');
  await key('ctrl+u');
  for (const char of '  the   clone ') await key(char, char);
  await key('enter');
  assert.equal(app.runtime!.store.get(cloned)!.title, 'the clone');
  assert.equal(
    app.state.picker!.matches()[app.state.picker!.focus]?.key,
    cloned,
  );
  focus(cloned);
  await key('ctrl+k');
  assert.equal(app.state.dialog, undefined);
  assert.ok(app.state.picker!.asking);
  await key('enter');
  // The list is drawn again when what Circle kept of it is gone too
  await until(() => app.state.picker!.items.every(({ key }) => key !== cloned));
  assert.equal(app.runtime!.store.get(cloned), undefined);
  await key('tab');
  assert.equal(app.state.picker!.title, 'Sessions · every folder');
  assert.match(
    app.state
      .picker!.rows(200)
      .map((row) => stripAnsi(row))
      .join('\n'),
    /tab this folder/,
  );
  const folder = app
    .runtime!.session.workspace.split(/[\\/]/)
    .filter(Boolean)
    .at(-1)!;
  assert.ok(
    app.state.picker!.items.some((item) => (item.meta ?? '').includes(folder)),
  );
  assert.equal(
    app.state.picker!.items.some((item) =>
      (item.meta ?? '').includes(app.runtime!.session.workspace),
    ),
    false,
  );
  app.state.picker!.query = 'answer one';
  assert.ok(app.state.picker!.matches().some((item) => item.key === first));
  app.state.picker!.query = 'no-such-word-zz';
  assert.equal(app.state.picker!.matches().length, 0);
  assert.match(stripAnsi(app.state.picker!.rows(80).join('\n')), /No matches/);
});

test('/compact, /mcp, /extensions, /trust and /reload report what they did', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = 'http://127.0.0.1:9/v1';
  settings.auth.model = 'saved-model';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'test-key' }, home);
  const { app, runtime } = await session(t, [], {
    home,
    workspace,
    settings: structuredClone(settings),
  });
  await app.submit('/compact');
  assert.equal(app.state.flash, 'Nothing to compact yet');
  await app.submit('/mcp');
  assert.equal(
    app.state.notices.at(-1),
    'No MCP servers. Add them to mcpServers in settings.json, or to .mcp.json in the project.',
  );
  await app.submit('/mcp reload');
  assert.equal(app.state.notices.at(-1), 'MCP reloaded · 0 tools');
  await app.submit('/extensions');
  // An untrusted folder is not scanned, so the bundled extensions stay unlisted
  // until the folder is trusted and integrations load.
  assert.match(app.state.notices.at(-1)!, /^No extensions\./);
  await app.submit('/trust');
  assert.equal(app.state.notices.at(-1), `Trusted ${workspace}`);
  assert.equal(loadSettings(home).trusted_folders.length, 1);
  await app.submit('/reload');
  assert.equal(app.state.notices.at(-1), 'Reloaded settings and the model');
  assert.equal(runtime.harness.model.model, 'saved-model');
});

test("/login asks for the URL and the key on its list, lists the endpoint's models, and signs in only once a model is chosen", async (t) => {
  // An endpoint that lists its models only under /v1, as setup finds it
  const seen: string[] = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request);
    seen.push(
      `${request.method} ${request.url} ${request.headers.authorization ?? ''}`,
    );
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({ data: [{ id: 'alpha-one' }, { id: 'beta-two' }] }),
      );
    } else if (
      request.method === 'POST' &&
      request.url === '/v1/chat/completions'
    ) {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.end(
        'data: ' +
          JSON.stringify({
            choices: [
              { index: 0, delta: { content: 'pong' }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    } else {
      response.writeHead(404, { 'Content-Type': 'application/json' });
      response.end('{"error":"not here"}');
    }
  });
  await new Promise<void>((ready) =>
    server.listen(0, '127.0.0.1', () => ready()),
  );
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const port = (server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const home = scratch(t);
  const settings = defaultSettings();
  settings.initialized = true;
  settings.auth.base_url = 'https://gateway.example/v1/';
  settings.auth.model = 'saved-model';
  saveSettings(settings, home);
  saveCredentials({ api_key: 'old-key' }, home);
  const before = readFileSync(join(home, 'settings.json'), 'utf8');
  // started with `-m`: the model chosen in /login still wins
  const { app, ui, runtime, key } = await session(t, [], {
    home,
    settings: structuredClone(settings),
    modelOverride: 'flag-model',
  });
  // What reached the screen, not only what the list holds
  let painted: string[] = [];
  ui.screen.render = (rows: string[]) => {
    painted = rows.map((text) => stripAnsi(text));
  };
  const typed = async (text: string): Promise<void> => {
    for (const char of text) await key(char, char);
  };
  // The URL straight away, on the list's own line with the saved one filled in; under it,
  // what is in use now. esc there leaves /login.
  const open = (): Picker | undefined => app.state.picker;
  const row = (index: number): string =>
    stripAnsi(open()!.rows(120)[index]!).trim();
  const line = (): string => row(1);
  await app.submit('/login');
  await key('enter'); // custom endpoint
  assert.equal(open()!.title, 'Sign in');
  assert.equal(app.state.dialog, undefined);
  assert.equal(
    line(),
    'base url: https://gateway.example/v1/▏  enter continues · esc closes',
  );
  assert.equal(row(2), 'now gateway.example/v1 · saved-model');
  // The first frame already asks for the URL, before any key
  assert.ok(
    painted.some((text) =>
      text.includes('base url: https://gateway.example/v1/▏'),
    ),
    painted.join('\n'),
  );
  assert.ok(!painted.some((text) => text.includes('type to search')));
  await key('escape');
  assert.equal(open(), undefined);
  await app.submit('/login');
  await key('enter'); // custom endpoint
  const picker = open()!;
  await key('ctrl+u');
  await typed('nonsense');
  await key('enter');
  // Not a URL: the title says why and the line asks again with what was typed
  assert.equal(
    picker.title,
    'Sign in · use an http(s) API base URL without credentials, query or fragment',
  );
  assert.equal(line(), 'base url: nonsense▏  enter continues · esc closes');
  await key('ctrl+u');
  ui.handle({ type: 'paste', text: base });
  await key('enter');
  // The key as dots. The saved key is for gateway.example, another host: an empty enter
  // does not keep it
  assert.equal(line(), 'api key: ▏  enter continues · esc goes back');
  // esc on the key goes back to the URL as it was given
  await key('escape');
  assert.equal(app.state.picker, picker);
  assert.equal(picker.title, 'Sign in');
  assert.equal(line(), `base url: ${base}▏  enter continues · esc closes`);
  await key('enter');
  await key('enter');
  assert.equal(picker.title, 'Sign in · Enter the key for this endpoint');
  assert.equal(line(), 'api key: ▏  enter continues · esc goes back');
  assert.equal(seen.length, 0, seen.join('\n'));
  ui.handle({ type: 'paste', text: 'new-key' });
  assert.equal(line(), 'api key: •••••••▏  enter continues · esc goes back');
  await key('enter');
  // The endpoint's models, searchable; enter on a search nothing matches uses what was typed
  await until(() => app.state.picker?.items.length === 2);
  const models = app.state.picker!;
  assert.equal(models.options.hint, 'discovered 2 models (openai)');
  assert.deepEqual(
    models.items.map((item) => item.label),
    ['alpha-one', 'beta-two'],
  );
  assert.equal(readFileSync(join(home, 'settings.json'), 'utf8'), before);
  await typed('gamma');
  assert.equal(models.matches().length, 0);
  assert.ok(
    models
      .rows(120)
      .some((row) =>
        stripAnsi(row).includes('No model matches · enter uses what you typed'),
      ),
  );
  await key('enter');
  await until(() => app.state.notices.at(-1)?.startsWith('Signed in') === true);
  assert.equal(app.state.picker, undefined);
  assert.equal(
    app.state.notices.at(-1),
    `Signed in to 127.0.0.1:${port}/v1 · model gamma`,
  );
  // Saved: the URL that answered, the model and the new key
  const saved = loadSettings(home);
  assert.equal(saved.auth.base_url, `${base}/v1`);
  assert.equal(saved.auth.model, 'gamma');
  assert.equal(loadCredentials(home).api_key, 'new-key');
  // and the next turn goes there, with the new key
  await app.submit('ping');
  assert.ok(
    seen.includes('POST /v1/chat/completions Bearer new-key'),
    seen.join('\n'),
  );
  assert.equal(runtime.harness.model.model, 'gamma');
  assert.equal(app.state.model, 'gamma');
  // Again on the same host: an empty enter keeps the saved URL and key
  await app.submit('/login');
  await key('enter'); // custom endpoint
  assert.equal(line(), `base url: ${base}/v1▏  enter continues · esc closes`);
  await key('enter');
  assert.equal(
    line(),
    'api key (enter keeps the saved one): ▏  enter continues · esc goes back',
  );
  const asked = seen.length;
  await key('enter');
  await until(() => app.state.picker?.items.length === 2);
  assert.deepEqual(seen.slice(asked), ['GET /v1/models Bearer new-key']);
  await typed('beta');
  await key('enter');
  await until(
    () => app.state.notices.at(-1)?.endsWith('model beta-two') === true,
  );
  assert.equal(loadSettings(home).auth.model, 'beta-two');
  assert.equal(loadCredentials(home).api_key, 'new-key');
  // The key saved for gateway.example never went to this endpoint
  assert.ok(!seen.some((line) => line.includes('old-key')), seen.join('\n'));
});

test('/variables and /secrets keep named values, and the model is told the names', async (t) => {
  const { app, model, home, key, screen } = await session(t, [answer('noted')]);
  await app.submit('/variables base_url=https://example.test');
  assert.deepEqual(loadSettings(home).variables, {
    BASE_URL: 'https://example.test',
  });
  // The wording names this system's form: %NAME% on Windows.
  const literal = (text: string) =>
    new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  assert.match(
    screen(),
    literal(
      `BASE_URL=https://example.test · ${variableCopy().saved('BASE_URL')}`,
    ),
  );
  await app.submit('/variables 1BAD=x');
  assert.match(screen(), /Usage: \/variables NAME=value/);
  // A secret's value is never typed in the input box
  await app.submit('/secrets API_TOKEN=typed-in-the-box');
  assert.match(screen(), /Type a secret's value on its masked card/);
  assert.equal(existsSync(join(home, 'secrets.json')), false);
  const saving = app.submit('/secrets api_token');
  await until(() => app.state.dialog?.masked === true);
  for (const char of 'token-value-1') await key(char, char);
  assert.ok(!screen().includes('token-value-1'));
  await key('enter');
  await saving;
  assert.match(
    screen(),
    literal(`Saved secret API_TOKEN · ${variableCopy().saved('API_TOKEN')}`),
  );
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8')),
    { secrets: { API_TOKEN: 'token-value-1' } },
  );
  // One name, one kind
  await app.submit('/variables API_TOKEN=x');
  assert.match(screen(), /API_TOKEN is a secret · \/secrets API_TOKEN sets it/);
  // The list puts the command for a row in the input box
  await app.submit('/variables');
  const list = app.state.picker!;
  assert.equal(list.title, 'Variables');
  assert.deepEqual(
    list.items.map((item) => item.label),
    [
      'BASE_URL=https://example.test',
      'API_TOKEN=••••••••',
      'new variable',
      'new secret',
    ],
  );
  await key('enter');
  await until(
    () => app.state.draft === '/variables BASE_URL=https://example.test',
  );
  app.state.draft = '';
  await app.submit('tell me what you know');
  const system = model.requests[0]!.system;
  assert.match(system, /- BASE_URL = https:\/\/example\.test/);
  assert.match(system, /only by name: API_TOKEN/);
  assert.equal(JSON.stringify(model.requests).includes('token-value-1'), false);
  await app.submit('/variables BASE_URL=');
  await app.submit('/secrets API_TOKEN=');
  assert.deepEqual(loadSettings(home).variables, {});
  assert.deepEqual(
    JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8')),
    { secrets: {} },
  );
  assert.match(screen(), /Removed variable BASE_URL/);
  assert.match(screen(), /Removed secret API_TOKEN/);
});

test('a refused host key from a manual terminal profile connection retires its question', async (t) => {
  const { app, ui } = await session(t, []);
  const requests: { action: string; args: Record<string, unknown> }[] = [];
  ui.terminals.set(app.runtime, {
    request: async (
      _conversation: string,
      action: string,
      args: Record<string, unknown>,
    ) => {
      requests.push({ action, args: structuredClone(args) });
      if (action === 'connect')
        return {
          text: 'the host key needs an answer',
          approval: {
            kind: 'hostkey',
            token: 'manual-hk-token',
            host: 'sw1.lan:22',
            keyType: 'ssh-ed25519',
            fingerprint: 'SHA256:abc',
            privateHost: true,
          },
        };
      return { text: '' };
    },
    views: () => [],
  });
  ui.confirmHostKey = async () => 'reject';
  await ui.connectTerminalProfile('lab');
  assert.deepEqual(requests, [
    { action: 'connect', args: { profile: 'lab' } },
    { action: 'decline-host-key', args: { token: 'manual-hk-token' } },
  ]);
});

test('the terminal asks for files a page would get or gave, and for passing a certificate warning, on cards of their own', async (t) => {
  const { app, ui, key } = await session(t, []);
  const signal = new AbortController().signal;
  const upload = ui.confirmBrowser(
    {
      kind: 'upload',
      token: 'token',
      origin: 'https://device.lan',
      element: 'firmware',
      files: [{ path: '/tmp/fw.bin', name: 'fw.bin', size: 2048 }],
    },
    signal,
  );
  await until(() => Boolean(app.state.dialog));
  assert.equal(app.state.dialog!.title, 'upload');
  assert.match(
    app.state.dialog!.body,
    /Circle wants to give the page these files\nsite: https:\/\/device\.lan\nfield: firmware\nfw\.bin · 2\.0 KB · \/tmp\/fw\.bin/,
  );
  assert.deepEqual(app.state.dialog!.options, ['allow', 'reject']);
  await key('enter');
  assert.equal(await upload, 'once');
  const certificate = ui.confirmBrowser(
    {
      kind: 'certificate',
      token: 'token',
      url: 'https://172.16.6.215:8888/',
      host: '172.16.6.215:8888',
      subject: 'ProductWebUI',
      issuer: 'RSAWebRoot',
      fingerprint: 'AA:BB',
      validExpiry: 2284329600,
      privateHost: true,
    },
    signal,
  );
  await until(() => Boolean(app.state.dialog));
  assert.equal(app.state.dialog!.title, 'certificate');
  assert.match(
    app.state.dialog!.body,
    /issued to: ProductWebUI\nissued by: RSAWebRoot\nvalid until: 2042-05-22\nsha256: AA:BB/,
  );
  assert.deepEqual(app.state.dialog!.options, [
    'allow once',
    'always trust this certificate on this host',
    'reject',
  ]);
  await key('down');
  await key('enter');
  assert.equal(await certificate, 'always');
  // A download the model started: kept, kept from the site for the session, or discarded
  const download = {
    kind: 'download' as const,
    token: 'token',
    site: 'https://device.lan',
    files: [{ name: 'config.bin', size: 12 }],
  };
  const keep = ui.confirmBrowser(download, signal);
  await until(() => Boolean(app.state.dialog));
  assert.equal(app.state.dialog!.title, 'download');
  assert.equal(
    app.state.dialog!.body,
    'Circle downloaded files: keep them?\nsite: https://device.lan\nconfig.bin · 12 B',
  );
  assert.deepEqual(app.state.dialog!.options, [
    'keep',
    'allow downloads from this site for this session',
    'discard',
  ]);
  await key('down');
  await key('down');
  await key('enter');
  assert.equal(await keep, 'reject');
  // auto mode keeps them, passes a certificate warning and gives files, without a card
  ui.runtime!.policy.setMode(ui.runtime!.session.id, 'auto');
  assert.equal(await ui.confirmBrowser(download, signal), 'once');
  assert.equal(
    await ui.confirmBrowser(
      {
        kind: 'certificate',
        token: 'token',
        url: 'https://device.example.net/',
        host: 'device.example.net',
        subject: 'Device',
        issuer: 'Device',
        fingerprint: 'AA:BB',
        validExpiry: 2284329600,
        privateHost: false,
      },
      signal,
    ),
    'auto',
  );
  assert.equal(
    await ui.confirmBrowser(
      {
        kind: 'upload',
        token: 'token',
        origin: 'https://device.lan',
        element: 'firmware',
        files: [{ path: '/tmp/fw.bin', name: 'fw.bin', size: 2048 }],
      },
      signal,
    ),
    'once',
  );
  assert.equal(app.state.dialog, undefined);
  ui.runtime!.policy.setMode(ui.runtime!.session.id, 'manual');
  // Circle hands the person the browser: the card stays until they continue
  let handed = false;
  const handoff = ui
    .handBrowser('sign in with your security key', signal)
    .then(() => (handed = true));
  await until(() => Boolean(app.state.dialog));
  assert.equal(app.state.dialog!.title, 'browser');
  assert.match(
    app.state.dialog!.body,
    /^Circle hands you the browser: sign in with your security key\nUse the browser window\. Circle does not see what you do there; it learns where the tabs went, never what you typed\. When you are done, choose continue\.$/,
  );
  assert.deepEqual(app.state.dialog!.options, ['continue']);
  assert.equal(handed, false);
  await key('enter');
  await handoff;
  assert.equal(handed, true);
});

function descriptionColumn(line: string): number | undefined {
  const match = line.match(/^(.*\S)( {2,})(\S.*)$/);
  if (!match) return undefined;
  return stringWidth(match[1]!) + match[2]!.length;
}

test('/help and /hotkeys hang continuations under the description column at 80 columns', async (t) => {
  const saved = {
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    LANGUAGE: process.env.LANGUAGE,
  };
  const savedColumns = process.stdout.columns;
  // On a Chinese system the terminal's words stay English, laid out the same way
  process.env.LANG = 'zh_CN.UTF-8';
  delete process.env.LC_ALL;
  delete process.env.LANGUAGE;
  Object.defineProperty(process.stdout, 'columns', {
    configurable: true,
    value: 80,
  });
  try {
    const { app } = await session(t, []);
    const shown = async (command: string): Promise<string[]> => {
      await app.submit(command);
      return transcriptRows(app.state, 80).map((row) =>
        stripAnsi(row).replace(/ +$/, ''),
      );
    };
    const help = await shown('/help');
    const helpRow = help.find((row) => row.includes('/hooks'));
    assert.ok(helpRow, help.join('\n'));
    assert.match(helpRow, /^ {5}\//);
    const helpWrap = help.findIndex((row) => /^ {5}\/effort /.test(row));
    assert.ok(helpWrap >= 0, help.join('\n'));
    const column = descriptionColumn(help[helpWrap]!);
    assert.ok(column && column > 5, help[helpWrap]);
    const next = help[helpWrap + 1]!;
    assert.equal(next.slice(0, column), ' '.repeat(column), next);
    assert.notEqual(next[column], ' ');
    assert.ok(help.some((row) => row.includes(' (/connect)')));
    assert.ok(help.some((row) => row.includes(' (/quit, /q)')));
    const hotkeys = await shown('/hotkeys');
    const labelColumn = (line: string, label: string): number => {
      const at = line.indexOf(label);
      assert.ok(at > 0, line);
      const gap = line.slice(at + label.length).match(/^ */)?.[0].length ?? 0;
      return stringWidth(line.slice(0, at + label.length)) + gap;
    };
    const list = hotkeys.find((row) => row.includes('in a list'));
    const drag = hotkeys.find((row) => row.includes('mouse drag'));
    assert.ok(list && drag, hotkeys.join('\n'));
    const hotkeyColumn = labelColumn(list, 'in a list');
    assert.equal(labelColumn(drag, 'mouse drag'), hotkeyColumn);
    assert.match(list, /^ {5}/);
    const hung = hotkeys.find(
      (row, index) =>
        index > 0 &&
        row.startsWith(' '.repeat(hotkeyColumn)) &&
        row[hotkeyColumn] !== ' ' &&
        !row.includes('in a list'),
    );
    assert.ok(hung, hotkeys.join('\n'));
    for (const text of [help, hotkeys].flat())
      assert.equal(/\p{Script=Han}/u.test(text), false, text);
  } finally {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    Object.defineProperty(process.stdout, 'columns', {
      configurable: true,
      value: savedColumns,
    });
  }
});

test('/bridge opens the localhost editor bridge, says what is missing, and closes again', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const { app } = await session(t, [], {
    home,
    workspace,
    settings: loadSettings(home),
  });
  await app.submit('/bridge');
  assert.equal(
    app.state.notices.at(-1),
    'bridge: not running \u00b7 /bridge start opens it',
  );
  await app.submit('/bridge bogus');
  assert.equal(app.state.flash, 'Usage: /bridge [start|stop|token]');
  await app.submit('/bridge token');
  assert.equal(
    app.state.flash,
    'the bridge is not open \u00b7 /bridge start opens it',
  );
  await app.submit('/bridge stop');
  assert.equal(app.state.flash, 'the bridge is not open');

  await app.submit('/bridge start');
  const opened = app.state.notices.at(-1)!;
  assert.match(opened, /^Bridge open at http:\/\/127\.0\.0\.1:\d+\/mcp\n/);
  assert.match(opened, /Token for the editor side: [0-9a-f]{48}/);
  // The default settings give the model no editor tools: that is the person's call.
  assert.match(opened, /editor_bridge is off in your settings/);
  assert.ok(
    existsSync(join(home, 'bridge.json')),
    'an editor can find the port',
  );

  await app.submit('/bridge');
  assert.match(app.state.notices.at(-1)!, /^bridge: running at http:/);
  assert.match(
    app.state.notices.at(-1)!,
    /no editor has reported anything yet/,
  );
  await app.submit('/bridge start');
  assert.equal(
    app.state.flash,
    'the bridge is already open \u00b7 /bridge shows where',
  );

  await app.submit('/bridge stop');
  assert.match(app.state.notices.at(-1)!, /^Bridge closed \u00b7/);
  assert.equal(
    existsSync(join(home, 'bridge.json')),
    false,
    'the file goes with it',
  );
});
test('/memory writes a dated line to the workspace, lists both files, and takes a line back', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const { app } = await session(t, [], {
    home,
    workspace,
    settings: loadSettings(home),
  });
  const projectFile = join(workspace, 'MEMORY.md');
  const accountFile = join(home, 'MEMORY.md');
  const DATE = '\\d{4}-\\d{2}-\\d{2}';

  await app.submit('/memory');
  const first = app.state.notices.at(-1)!;
  assert.match(first, /^What Circle remembers between sessions:/);
  assert.ok(first.includes('none yet'), first);
  assert.match(first, /--no-context-files \(-nc\) does not leave these out/);

  await app.submit('/memory add');
  assert.equal(app.state.flash, 'Usage: /memory add [account] <note>');
  await app.submit('/memory remove x');
  assert.equal(app.state.flash, 'Usage: /memory remove <number>');
  await app.submit('/memory rename it');
  assert.equal(
    app.state.flash,
    'Usage: /memory [add [account] <note>|remove <number>|open <number>|auto on|off]',
  );
  assert.equal(existsSync(projectFile), false, 'a usage flash writes nothing');

  await app.submit('/memory add the release branch is 9.3');
  const wrote = app.state.notices.at(-1)!;
  assert.match(wrote, /^Remembered \u00b7 project \u00b7 /);
  assert.match(wrote, /remove 1 takes it back/);
  assert.match(
    readFileSync(projectFile, 'utf8'),
    new RegExp(
      '^# Memory\\n\\n- ' + DATE + ' \\u00b7 the release branch is 9\\.3\\n$',
    ),
  );

  await app.submit('/memory add account always check --stat first');
  assert.match(app.state.notices.at(-1)!, /^Remembered \u00b7 account \u00b7 /);
  assert.ok(existsSync(accountFile), 'the data folder copy was made');

  await app.submit('/memory');
  const both = app.state.notices.at(-1)!;
  assert.match(
    both,
    new RegExp(' 1\\. ' + DATE + ' \u00b7 the release branch is 9\\.3'),
    both,
  );
  assert.match(
    both,
    new RegExp(' 2\\. ' + DATE + ' \u00b7 always check --stat first'),
    both,
  );

  // The first line was all the file Circle made: it goes with it.
  await app.submit('/memory remove 1');
  assert.match(
    app.state.notices.at(-1)!,
    new RegExp('^Forgotten \u00b7 project \u00b7 line 3 of '),
  );
  assert.equal(existsSync(projectFile), false);
  await app.submit('/memory remove 1');
  assert.match(app.state.notices.at(-1)!, /^Forgotten \u00b7 account \u00b7/);
  assert.equal(existsSync(accountFile), false);

  await app.submit('/memory remove 1');
  assert.equal(app.state.flash, 'there are only 0 memory lines now');
});
test('a conversation left for another and come back to reads its instruction files as they are then', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const userHome = scratch(t);
  writeFileSync(join(workspace, 'AGENTS.md'), 'RULES ONE');
  const { app, runtime, model } = await session(
    t,
    [answer('first'), answer('elsewhere'), answer('back')],
    { home, workspace, userHome },
  );
  await app.submit('in the first conversation');
  assert.match(model.requests[0]!.system, /RULES ONE/);
  const first = runtime.session.id;
  await app.submit('/new');
  writeFileSync(join(workspace, 'AGENTS.md'), 'RULES TWO');
  // The other conversation starts now, and reads the file as it is
  await app.submit('in the second conversation');
  assert.match(model.requests[1]!.system, /RULES TWO/);
  // The first one is still open in this Circle with the copy it took. Coming back to it opens it again.
  await app.submit(`/resume ${first}`);
  assert.equal(app.runtime, runtime);
  await app.submit('back in the first conversation');
  assert.match(model.requests[2]!.system, /RULES TWO/);
  assert.doesNotMatch(model.requests[2]!.system, /RULES ONE/);
});
test('/memory lists, after the files of the prompt, those the conversation was given for the files it worked on', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const userHome = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  writeFileSync(join(workspace, 'AGENTS.md'), 'project rules');
  mkdirSync(join(workspace, 'src'));
  mkdirSync(join(workspace, '.claude', 'rules'), { recursive: true });
  writeFileSync(join(workspace, 'src', 'a.ts'), 'export {};');
  writeFileSync(join(workspace, 'src', 'CLAUDE.md'), 'folder rules');
  writeFileSync(
    join(workspace, '.claude', 'rules', 'ts.md'),
    '---\npaths: "**/*.ts"\n---\ntypescript',
  );
  const { app } = await session(
    t,
    [
      {
        message: {
          id: 'reads',
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'read-a',
              name: 'read_file',
              args: { file_path: 'src/a.ts' },
            },
          ],
        },
      },
      answer('read it'),
    ],
    { home, workspace, userHome, settings: loadSettings(home) },
  );
  await app.submit('read the file');
  // Nothing of them is on screen: the conversation shows the call and the answer
  const shown = transcriptRows(app.state, 100).join('\n');
  assert.match(shown, /read it/);
  assert.doesNotMatch(shown, /folder rules|typescript|circle-instructions/);
  await app.submit('/memory');
  const list = app.state.notices.at(-1)!;
  const lines = list.split('\n');
  const heading = lines.findIndex((line) =>
    /^read since, for the files worked on · [\d,]+ bytes:$/.test(line),
  );
  assert.ok(heading > 0, list);
  // Numbered on from the files of the prompt, each with why it is there. A machine may have
  // instruction files above the test's folder: the rows are found by their own files
  const numbered = (line: string) => Number(/^ {2}(\d+)\. /.exec(line)?.[1]);
  const last = numbered(lines[heading - 1]!);
  assert.ok(last >= 1, list);
  assert.match(
    lines
      .slice(0, heading)
      .find((line) => line.includes(shownPath(join(workspace, 'AGENTS.md'))))!,
    /^ {2}\d+\. project · .*AGENTS\.md · 13 bytes$/,
  );
  const after = lines.slice(heading + 1);
  const folder = after.find((line) =>
    line.includes(shownPath(join(workspace, 'src', 'CLAUDE.md'))),
  )!;
  const rule = after.find((line) =>
    line.includes(shownPath(join(workspace, '.claude', 'rules', 'ts.md'))),
  )!;
  assert.match(folder, /^ {2}\d+\. project · .*CLAUDE\.md · 12 bytes$/);
  assert.match(
    rule,
    /^ {2}\d+\. project · .*ts\.md · 10 bytes · rule for \*\*\/\*\.ts$/,
  );
  assert.ok(numbered(folder) > last && numbered(rule) > numbered(folder));
  // And opened by that number
  const opened: string[] = [];
  (
    app as unknown as { editFile: (path: string) => Promise<boolean> }
  ).editFile = async (path) => {
    opened.push(path);
    return false;
  };
  await app.submit(`/memory open ${numbered(rule)}`);
  assert.deepEqual(opened, [join(workspace, '.claude', 'rules', 'ts.md')]);
});

test("a turn that saves or reads memories of the model's own leaves a line, and /memory says whether one is kept and turns it on and off", async (t) => {
  // Whether a session keeps a memory depends on these, and a command a Circle session starts
  // has the first of them
  const before = {
    session: process.env.CIRCLE_SESSION_ID,
    off: process.env.CIRCLE_DISABLE_AUTO_MEMORY,
  };
  t.after(() => {
    for (const [name, value] of [
      ['CIRCLE_SESSION_ID', before.session],
      ['CIRCLE_DISABLE_AUTO_MEMORY', before.off],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  delete process.env.CIRCLE_SESSION_ID;
  delete process.env.CIRCLE_DISABLE_AUTO_MEMORY;
  const home = scratch(t);
  const workspace = scratch(t);
  const userHome = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const memory =
    '---\nname: build\ndescription: builds with make\ntype: project\n---\nRun make.\n';
  const call = (id: string, name: string, args: Record<string, unknown>) => ({
    id,
    name,
    args,
  });
  const { app, runtime } = await session(
    t,
    [
      {
        message: {
          id: 'saves',
          role: 'assistant',
          content: '',
          tool_calls: [
            call('w1', 'write_file', {
              file_path: '/auto_memory/build.md',
              content: memory,
            }),
            call('w2', 'write_file', {
              file_path: '/auto_memory/owner.md',
              content: memory.replace('build', 'owner'),
            }),
            call('w3', 'write_file', {
              file_path: '/auto_memory/MEMORY.md',
              content:
                '- [Build](build.md) — make\n- [Owner](owner.md) — who\n',
            }),
          ],
        },
      },
      answer('noted'),
      {
        message: {
          id: 'reads',
          role: 'assistant',
          content: '',
          tool_calls: [
            call('r1', 'read_file', { file_path: '/auto_memory/build.md' }),
          ],
        },
      },
      answer('it says make'),
    ],
    // A person is at it, as at a terminal
    {
      home,
      workspace,
      userHome,
      settings: loadSettings(home),
      autoMemory: true,
    },
  );
  await app.submit('we build with make, and I decide');
  // The index is how the memories are found, not one of them
  assert.ok(
    app.state.notices.includes('saved 2 memories'),
    app.state.notices.join(' | '),
  );
  assert.ok(!app.state.notices.some((line) => /recalled/.test(line)));
  // No card was shown for any of the three writes
  assert.equal(app.state.dialog, undefined);
  await app.submit('how do we build?');
  assert.ok(
    app.state.notices.includes('recalled 1 memory'),
    app.state.notices.join(' | '),
  );
  assert.equal(
    app.state.notices.filter((line) => line === 'saved 2 memories').length,
    1,
  );
  await app.submit('/memory');
  const folder = runtime.autoMemoryFolder!;
  const list = app.state.notices.at(-1)!.split('\n');
  assert.deepEqual(list.slice(-2), [
    `auto memory on · ${shownPath(folder)} · 2 memories`,
    '/memory auto off turns it off',
  ]);
  await app.submit('/memory auto off');
  assert.equal(app.state.notices.at(-1), 'auto memory off');
  assert.equal(loadSettings(home).autoMemoryEnabled, false);
  assert.equal(runtime.autoMemoryFolder, undefined);
  await app.submit('/memory');
  assert.equal(
    app.state.notices.at(-1)!.split('\n').at(-1),
    'auto memory off · /memory auto on turns it on',
  );
  // On is the default again, not a word of its own: a run nobody attends still keeps none
  await app.submit('/memory auto on');
  assert.equal(app.state.notices.at(-1), 'auto memory on');
  assert.equal(loadSettings(home).autoMemoryEnabled, undefined);
  assert.equal(runtime.autoMemoryFolder, folder);
  await app.submit('/memory auto');
  assert.equal(app.state.flash, 'Usage: /memory auto on|off');
  // Off holds for the conversation opened next
  await app.submit('/memory auto off');
  await app.submit('/new');
  assert.notEqual(app.runtime, runtime);
  assert.equal(app.runtime!.autoMemoryFolder, undefined);
  await app.submit('/memory auto on');
  assert.equal(app.runtime!.autoMemoryFolder, folder);
  // and for the conversation that was open before it, from its next turn on
  assert.equal(runtime.autoMemoryFolder, folder);
  // A project that turns it off for itself keeps it off, and on says so
  await app.submit('/memory auto off');
  mkdirSync(join(workspace, '.circle'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'settings.json'),
    JSON.stringify({ autoMemoryEnabled: false }),
  );
  await app.submit('/memory auto on');
  assert.equal(
    app.state.notices.at(-1),
    "auto memory stays off here · this project's .circle/settings.json turns it off",
  );
  assert.equal(loadSettings(home).autoMemoryEnabled, undefined);
  await app.submit('/memory');
  assert.equal(
    app.state.notices.at(-1)!.split('\n').at(-1),
    "auto memory off · this project's .circle/settings.json turns it off",
  );
});

test('/memory lists the instruction files the session read, with whose each is and how much was read, and opens one in the editor', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const userHome = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  mkdirSync(join(userHome, '.claude'));
  writeFileSync(join(userHome, '.claude', 'CLAUDE.md'), 'my own rules');
  writeFileSync(join(workspace, 'AGENTS.md'), 'project rules');
  writeFileSync(join(workspace, 'CLAUDE.local.md'), 'here only @notes.md');
  writeFileSync(join(workspace, 'notes.md'), 'imported notes');
  writeFileSync(join(workspace, 'CLAUDE.md'), 'x'.repeat(30_000));
  const { app, ui } = await session(t, [], {
    home,
    workspace,
    userHome,
    settings: loadSettings(home),
  });
  await app.submit('/memory');
  const list = app.state.notices.at(-1)!;
  // The list of remembered lines is where it was; the files follow it
  assert.match(list, /^What Circle remembers between sessions:/);
  // The rows of the test's own files: a machine may have instruction files above its folders
  const rows = list
    .split('\n')
    .filter((line) => /^ {2}\d+\. (yours|project|this machine) · /.test(line))
    .filter((line) =>
      [workspace, userHome].some((folder) => line.includes(shownPath(folder))),
    );
  const row = (name: string) => {
    const found = rows.find((line) => line.includes(name));
    assert.ok(found, `${name} in\n${list}`);
    return found;
  };
  assert.match(row(join('.claude', 'CLAUDE.md')), /\. yours · .* · 12 bytes$/);
  assert.match(row('AGENTS.md'), /\. project · .* · 13 bytes$/);
  assert.match(
    rows.find((line) => /CLAUDE\.local\.md · \d+ bytes$/.test(line))!,
    /\. this machine · .* · 19 bytes$/,
  );
  // A file another one imports is listed after it, with whose it is and the file that names it
  assert.match(
    row('notes.md'),
    /\. this machine · .*notes\.md · 14 bytes · imported by .*CLAUDE\.local\.md$/,
  );
  // The one file that was cut, found by its mark and not by a name another row could share
  const cut = rows.filter((line) => line.endsWith(' · read to 24,000'));
  assert.equal(cut.length, 1, list);
  assert.match(
    cut[0]!,
    /\. project · .*CLAUDE\.md · 30,000 bytes · read to 24,000$/,
  );
  // Yours first, then the project's, the file for this machine last in its folder
  assert.ok(
    rows.indexOf(row(join('.claude', 'CLAUDE.md'))) <
      rows.indexOf(row('AGENTS.md')) &&
      rows.indexOf(row('AGENTS.md')) < rows.indexOf(row('CLAUDE.local.md')),
  );
  assert.match(
    list,
    /instruction and memory files in this session's prompt · [\d,]+ bytes:/,
  );
  assert.match(list, /\/memory open <number> opens one in your editor/);
  // Opened in the editor by its number in that list
  const before = { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR };
  t.after(() => {
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const editor = join(home, 'editor.cjs');
  writeFileSync(
    editor,
    "const fs = require('node:fs'); fs.appendFileSync(process.argv[2], '\\nedited by hand');",
  );
  process.env.VISUAL = `"${process.execPath}" "${editor}"`;
  // The editor gets the terminal for as long as it runs: one of the test's own
  const lent: unknown[] = [];
  app.terminal = {
    platform: process.platform,
    write: () => {},
    input: (on) => lent.push(on),
    kill: () => {},
  };
  const number = Number(/^ {2}(\d+)\./.exec(row('AGENTS.md'))![1]);
  await app.submit(`/memory open ${number}`);
  assert.equal(
    readFileSync(join(workspace, 'AGENTS.md'), 'utf8'),
    'project rules\nedited by hand',
  );
  assert.equal(app.state.flash, '/memory refresh reads the files again');
  assert.deepEqual(lent, [false, true]);
  assert.equal(ui.externalEditor, false);
  await app.submit('/memory open');
  assert.equal(app.state.flash, 'Usage: /memory open <number>');
  await app.submit('/memory open 99');
  assert.equal(
    app.state.flash,
    `there are only ${app.runtime!.loadedInstructionFiles.length} files in the list`,
  );
});
test('/approvals deny writes your own rule, project deny the project, list numbers them and forget takes one away', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const saved = trustFolder(defaultSettings(), workspace);
  saved.initialized = true;
  saveSettings(saved, home);
  const { app, runtime } = await session(t, [], {
    home,
    workspace,
    settings: loadSettings(home),
  });
  const thread = runtime.session.id;
  const userFile = join(home, 'approvals.json');
  const projectFile = join(workspace, '.circle', 'approvals.json');

  await app.submit('/approvals deny');
  assert.equal(
    app.state.flash,
    'Usage: /approvals deny [tool <name>] <pattern>',
  );

  await app.submit('/approvals deny npm publish *');
  assert.match(
    app.state.notices.at(-1)!,
    /^Denied · execute "npm publish \*" · your own rules · /,
  );
  assert.deepEqual(JSON.parse(readFileSync(userFile, 'utf8')).rules, [
    {
      tool: 'execute',
      pattern: 'npm publish *',
      effect: 'deny',
      label: 'npm publish *',
    },
  ]);
  assert.equal(
    runtime.policy.review('execute', { command: 'npm publish --tag next' })
      .verdict,
    'DENY',
    'the rule answers for the next call',
  );

  // A rule of the project can only tighten.
  await app.submit('/approvals project allow git status *');
  assert.equal(
    app.state.flash,
    'a project rule can only deny · to allow, write it as your own: /approvals allow <pattern>',
  );
  assert.equal(existsSync(projectFile), false, 'nothing was written');
  await app.submit('/approvals project deny make deploy *');
  assert.match(
    app.state.notices.at(-1)!,
    /^Denied · execute "make deploy \*" · the project rules · /,
  );

  // The list of both layers, each line carrying the number forget wants.
  await app.submit('/approvals list');
  const list = app.state.notices.at(-1)!;
  assert.match(
    list,
    /Your own rules \(approvals\.json in the data folder\):\n {2}forget 1: deny · execute · npm publish \*\n/,
    list,
  );
  assert.match(
    list,
    /This project's rules \(\.circle\/approvals\.json\):\n {2}forget 2: deny · execute · make deploy \*\n/,
    list,
  );

  await app.submit('/approvals forget 2');
  assert.match(
    app.state.notices.at(-1)!,
    /^Forgot · execute "make deploy \*" · the project's file/,
  );
  assert.deepEqual(JSON.parse(readFileSync(projectFile, 'utf8')).rules, []);
  assert.equal(
    runtime.policy.review('execute', { command: 'make deploy --dry-run' })
      .verdict,
    'ASK',
    'the call asks again once the rule is gone',
  );
  assert.equal(
    runtime.policy.review('execute', { command: 'npm publish --tag next' })
      .verdict,
    'DENY',
    'the other layer still stands',
  );

  // An allow of your own answers the card; a project rule never grants one.
  await app.submit('/approvals allow git status *');
  assert.match(
    app.state.notices.at(-1)!,
    /^Allowed · execute "git status \*" · your own rules · .* · forget 2 takes it away/m,
    app.state.notices.at(-1)!,
  );
  assert.equal(
    runtime.policy.needsApproval(
      'execute',
      { command: 'git status --short' },
      thread,
    ),
    false,
  );

  // A rule written by hand for another tool is read the same way.
  writeFileSync(
    userFile,
    JSON.stringify({
      rules: [{ tool: 'browser', pattern: '*', effect: 'deny' }],
    }),
  );
  assert.equal(
    runtime.policy.review('browser_click', { site: 'example.com' }).verdict,
    'DENY',
  );
});
// The folders of agent definitions, as the full-screen interface reports them.
test('/agents lists the subagents, a single one, and what is wrong with a file', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  mkdirSync(join(home, 'agents'), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  writeFileSync(
    join(home, 'agents', 'inspector.md'),
    '---\nname: inspector\ndescription: Reads the project and reports.\nmodel: other-model\ntools: read_file, grep\n---\n\nprompt body\n',
  );
  writeFileSync(
    join(home, 'agents', 'broken.md'),
    '---\nname: not a name\ndescription: x\n---\n\nbody\n',
  );
  const { app } = await session(t, [], { home, workspace, userHome });
  await app.submit('/agents');
  const listed = app.state.notices.join('\n');
  assert.match(listed, /general-purpose\s+General coding tasks\. \(Circle\)/);
  assert.match(
    listed,
    /inspector\s+Reads the project and reports\. \(Circle\)/,
  );
  assert.match(listed, /Not offered:/);
  assert.match(listed, /broken\.md: 'not a name' is not a name/);
  assert.match(listed, /Add one as a markdown file in \.circle\/agents/);
  assert.ok(
    !listed.includes('prompt body'),
    'the list does not print the prompts',
  );
  await app.submit('/agents inspector');
  assert.match(
    app.state.notices.at(-1)!,
    /source: Circle[\s\S]*model: other-model[\s\S]*tools: read_file, grep/,
  );
  await app.submit('/agents nobody');
  assert.match(app.state.notices.at(-1)!, /No subagent nobody/);
  await app.submit('/agents general-purpose');
  assert.match(
    app.state.notices.at(-1)!,
    /tools: every tool a subagent may have, except question/,
  );
});

test('/agents shows the keys a definition sets, and the ones Circle does not apply yet', async (t) => {
  // Whether the session keeps memories decides what is said of a subagent's: these say it
  const before = {
    session: process.env.CIRCLE_SESSION_ID,
    off: process.env.CIRCLE_DISABLE_AUTO_MEMORY,
  };
  t.after(() => {
    for (const [name, value] of [
      ['CIRCLE_SESSION_ID', before.session],
      ['CIRCLE_DISABLE_AUTO_MEMORY', before.off],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  delete process.env.CIRCLE_SESSION_ID;
  delete process.env.CIRCLE_DISABLE_AUTO_MEMORY;
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  mkdirSync(join(home, 'agents'), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userHome, { recursive: true });
  writeFileSync(
    join(home, 'agents', 'keeper.md'),
    [
      '---',
      'name: keeper',
      'description: Keeps notes.',
      'disallowedTools: execute',
      'permissionMode: acceptEdits',
      'maxTurns: 5',
      'skills: [nowhere]',
      'background: true',
      'hooks:',
      '  Stop:',
      '    - hooks:',
      '        - type: command',
      '          command: echo done',
      'memory: user',
      'color: blue',
      '---',
      '',
      'Keep notes.',
      '',
    ].join('\n'),
  );
  // A project's definition that would ask less than the conversation
  mkdirSync(join(workspace, '.circle', 'agents'), { recursive: true });
  writeFileSync(
    join(workspace, '.circle', 'agents', 'editor.md'),
    '---\nname: editor\ndescription: Edits.\npermissionMode: acceptEdits\n---\n\nEdit.\n',
  );
  const { app } = await session(t, [], { home, workspace, userHome });
  await app.submit('/agents');
  const listed = app.state.notices.join('\n');
  assert.match(listed, /plan\s+Read-only research before a plan/);
  assert.match(listed, /Not supported yet:\n {2}keeper: color blue/);
  // This session keeps no memory, so a subagent's own is not kept either, and that is said
  assert.match(
    listed,
    /Not applied:\n(?: {2}.*\n)*? {2}keeper: memory user: this session keeps no memory/,
  );
  assert.match(
    listed,
    /Not applied:\n(?: {2}.*\n)*? {2}editor: permissionMode acceptEdits: a project's definition cannot loosen approvals/,
  );
  await app.submit('/agents editor');
  assert.match(
    app.state.notices.at(-1)!,
    /not applied: permissionMode acceptEdits: a project's definition cannot loosen approvals/,
  );
  await app.submit('/agents keeper');
  const one = app.state.notices.at(-1)!;
  for (const line of [
    'disallowed tools: execute',
    'permission mode: acceptEdits',
    'max turns: 5',
    'skills: nowhere · not installed: nowhere',
    'hooks: SubagentStop',
    'background: always',
    'not applied: memory user: this session keeps no memory',
    'color blue · not supported yet',
  ])
    assert.ok(one.includes(line), `${line}\n${one}`);
});

test('/hub names the switch while the hub extension is off, and once on connects a Hub by its address alone', async (t) => {
  // Off, as Circle ships it: the shipped extension's command names the switch
  const off = await session(t, [], { integrations: true });
  off.ui.setDraft('/hub');
  await off.key('enter');
  assert.equal(
    off.app.state.flash,
    'Unknown command /hub · turn it on with /extensions enable hub',
  );

  // On: a Hub answers its discovery document, with its MCP endpoint on the same address
  const hub = await mcpStub(t, {
    tools: [
      { name: 'search', inputSchema: { type: 'object', properties: {} } },
    ],
    get: (path, origin) =>
      path === '/.well-known/knowledge-sync'
        ? {
            schema: 'knowledge-sync-discovery@1',
            mcp: { endpoint: `${origin}/mcp` },
          }
        : undefined,
  });
  const home = scratch(t);
  const settings = defaultSettings();
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  saveSettings(settings, home);
  const on = await session(t, [], { integrations: true, home, settings });
  const address = new URL(hub.url).host;
  await on.app.submit(`/hub ${address}`);
  const endpoint = `http://${address}/mcp`;
  assert.ok(
    on.app.state.notices.some((line) =>
      line.includes(`Hub connected: ${endpoint} · 1 tools.`),
    ),
    on.app.state.notices.join('\n'),
  );
  // The entry is saved as the desktop's Hub page saves it, and the Hub's tools are the model's now
  const saved = loadSettings(home).mcpServers.Hub;
  assert.deepEqual(
    { url: saved?.url, placeholders: saved?.placeholders },
    { url: endpoint, placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' } },
  );
  assert.ok(
    on.runtime.harness.tools.some((tool) => tool.name === 'mcp__Hub__search'),
  );

  // M4: /hub <same-address> preserves existing manual headers; /hub <different-address> drops them.
  const sameWithHeaders = defaultSettings();
  sameWithHeaders.extensions = {
    ...sameWithHeaders.extensions,
    hub: { enabled: true },
  };
  sameWithHeaders.mcpServers = {
    Hub: {
      type: 'http',
      url: endpoint,
      enabled: true,
      placeholders: { url: 'HUB_URL', token: 'HUB_TOKEN' },
      headers: { Authorization: 'Bearer HAND-ADDED-TOKEN', 'X-Custom': 'keep' },
    },
  };
  const homeHeaders = scratch(t);
  saveSettings(sameWithHeaders, homeHeaders);
  const keepSession = await session(t, [], {
    integrations: true,
    home: homeHeaders,
    settings: sameWithHeaders,
  });
  const reqCountBefore = hub.requests.length;
  await keepSession.app.submit(`/hub ${address}`);
  const afterSame = loadSettings(homeHeaders).mcpServers.Hub;
  assert.deepEqual(afterSame?.headers, {
    Authorization: 'Bearer HAND-ADDED-TOKEN',
    'X-Custom': 'keep',
  });
  assert.equal(
    hub.requests
      .slice(reqCountBefore)
      .some((req) => req.headers.authorization === 'Bearer HAND-ADDED-TOKEN'),
    true,
  );

  const otherHub = await mcpStub(t, {
    tools: [
      { name: 'other_tool', inputSchema: { type: 'object', properties: {} } },
    ],
    get: (path, origin) =>
      path === '/.well-known/knowledge-sync'
        ? {
            schema: 'knowledge-sync-discovery@1',
            mcp: { endpoint: `${origin}/mcp` },
          }
        : undefined,
  });
  const otherAddress = new URL(otherHub.url).host;
  await keepSession.app.submit(`/hub ${otherAddress}`);
  const afterOther = loadSettings(homeHeaders).mcpServers.Hub;
  assert.equal(afterOther?.url, `http://${otherAddress}/mcp`);
  assert.equal('headers' in (afterOther ?? {}), false);
  assert.equal(
    otherHub.requests.some((req) => req.headers.authorization !== undefined),
    false,
  );
});

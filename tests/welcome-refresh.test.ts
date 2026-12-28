import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { getSelectedText } from '../src/ink/selection.js';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import { lastVisibleReply, WelcomeState } from '../src/tui/welcome_state.js';
import type { Message } from '../src/types.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

let made = 0;
const message = (content: string, role: 'user' | 'assistant' = 'assistant') =>
  ({ id: 'message-' + ++made, role, content }) satisfies Message;

/** A conversation of `turns` turns on a screen of 40 rows, and how often its folder's sessions are listed. */
function open(t: TestContext, turns: number) {
  for (const [name, value] of [
    ['rows', 40],
    ['columns', 100],
  ] as const) {
    const before = Object.getOwnPropertyDescriptor(process.stdout, name);
    Object.defineProperty(process.stdout, name, { value, configurable: true });
    cleanup(t, () => {
      if (before) Object.defineProperty(process.stdout, name, before);
      else delete (process.stdout as { rows?: number; columns?: number })[name];
    });
  }
  const root = scratch(t);
  const settings = trustFolder(defaultSettings(), root);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      userHome: root,
      settings,
      model: new ScriptedModel([]),
      headless: true,
      bundledExtensions: false,
    }),
  );
  cleanup(t, () => runtime.close());
  const { store } = runtime;
  for (let turn = 0; turn < turns; turn++)
    store.append(runtime.session.id, [
      message('question ' + turn, 'user'),
      message('answer ' + turn),
    ]);
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  cleanup(t, () => ui.input.close());
  let rows: string[] = [];
  let frames = 0;
  ui.screen.render = (drawn: string[]) => {
    rows = drawn.map(stripAnsi);
    frames++;
  };
  ui.requestRender = () => {};
  ui.clipboard = { copySelection: async () => {} };
  app.runtime = runtime;
  let looked = 0;
  const list = store.list.bind(store);
  store.list = (...args) => {
    looked++;
    return list(...args);
  };
  const frame = (): string => {
    ui.repaint();
    return rows.join('\n');
  };
  frame();
  return {
    root,
    runtime,
    app,
    ui,
    frame,
    rows: () => rows,
    frames: () => frames,
    looked: () => looked,
    /** Another conversation of the folder, saved by this process. */
    other(title: string) {
      const { id } = store.create(root, 'scripted', title);
      store.append(id, [message('asked in ' + title, 'user')]);
      return id;
    },
    key: (key: string, char = '') => ui.handle({ type: 'key', key, char }),
  };
}

test('a saved message looks nothing up for a welcome far out of view, and the frame that shows it again has what is there now', (t) => {
  const s = open(t, 60);
  s.frame();
  const before = s.looked();
  for (let step = 0; step < 5; step++) {
    s.runtime.store.append(s.runtime.session.id, [message('step ' + step)]);
    assert.match(s.frame(), new RegExp('step ' + step));
  }
  s.other('late talk');
  mkdirSync(join(s.root, '.circle', 'commands'), { recursive: true });
  writeFileSync(join(s.root, '.circle', 'commands', 'ship.md'), 'Ship it');
  s.frame();
  assert.equal(s.looked(), before, 'nothing is looked up out of view');

  const drawn = s.frames();
  s.ui.state.scroll = s.app.state.view!.maxScroll;
  const shown = s.frame();
  assert.equal(s.frames(), drawn + 1, 'one frame is written');
  assert.match(shown, /late talk/);
  assert.match(shown, /last: asked in late talk/);
  assert.match(shown, /commands +1 in/);
  assert.equal(s.looked(), before + 1);
  // The new rows made it higher: the view stays at the top
  assert.equal(s.app.state.viewport!.first, 0);
  assert.equal(s.app.state.scroll, s.app.state.view!.maxScroll);

  // In view it follows every message, and a step away from it too
  s.other('later talk');
  assert.match(s.frame(), /later talk/);
  s.ui.scrollBy(-s.app.state.welcome.length);
  s.frame();
  assert.ok(s.app.state.welcomeAway! >= 0);
  const near = s.looked();
  s.other('latest talk');
  s.frame();
  assert.equal(s.looked(), near + 1);
});

for (const [name, toTheTop] of [
  ['home', (s: ReturnType<typeof open>) => s.key('home')],
  [
    'the wheel, several reports in one frame',
    (s: ReturnType<typeof open>) => {
      for (let report = 0; report < 40; report++) s.ui.scrollBy(3);
      s.frame();
    },
  ],
] as const)
  test(`${name} reaches the top of a welcome that grew while it was out of view`, (t) => {
    const s = open(t, 39);
    s.frame();
    mkdirSync(join(s.root, '.circle', 'commands'), { recursive: true });
    writeFileSync(join(s.root, '.circle', 'commands', 'ship.md'), 'Ship it');
    s.runtime.store.append(s.runtime.session.id, [message('wrote it')]);
    s.frame();
    // The frame that comes near still has the welcome it had
    const { state } = s.app;
    while (state.welcomeAway! >= 2 * state.view!.rows) s.key('pageup');
    assert.ok(state.welcomeAway! >= 0);
    assert.equal(s.ui.welcomeState.behind, true);
    toTheTop(s);
    assert.equal(state.viewport!.first, 0);
    assert.equal(state.scroll, state.view!.maxScroll);
    assert.match(s.rows().join('\n'), /circle \d+\.\d+[^]*commands +1 in/);
  });

test('a page hides the welcome from what is saved, and closing it shows a current one', (t) => {
  const s = open(t, 1);
  s.frame();
  const job = { id: 'job-1', kind: 'shell', title: 'a job', status: 'done' };
  s.ui.runtime.jobs.get = () => job;
  s.ui.state.jobDetail = job;
  s.other('before the page');
  s.frame();
  const before = s.looked();
  s.other('behind the page');
  s.frame();
  s.runtime.store.append(s.runtime.session.id, [message('a step')]);
  s.frame();
  assert.equal(s.looked(), before);
  s.ui.state.jobDetail = undefined;
  assert.match(s.frame(), /behind the page/);
  assert.equal(s.looked(), before + 1);
});

test('find looks through a current welcome', (t) => {
  const s = open(t, 60);
  s.frame();
  const before = s.looked();
  s.other('needle talk');
  s.frame();
  assert.equal(s.looked(), before);
  s.key('ctrl+f');
  for (const char of 'needle') s.key(char, char);
  // Its title and the last thing said in it
  assert.match(s.frame(), /find: needle.*1\/2/);
  s.key('escape');
});

test('a selection stays on its text when the welcome grows out of view', (t) => {
  const s = open(t, 60);
  s.ui.scrollBy(40);
  s.frame();
  const at = s.rows().findIndex((row) => row.includes('answer 4'));
  assert.ok(at > 0);
  const row = s.rows()[at]!;
  const mouse = (action: string, x: number) =>
    s.ui.handle({ type: 'mouse', action, button: 0, x, y: at });
  mouse('press', row.indexOf('answer'));
  mouse('move', row.length - 1);
  mouse('release', row.length - 1);
  const start = s.ui.selection.state.anchor.row;
  // A row for the folder's commands makes it higher once it is looked up, here for the search
  mkdirSync(join(s.root, '.circle', 'commands'), { recursive: true });
  writeFileSync(join(s.root, '.circle', 'commands', 'ship.md'), 'Ship it');
  s.runtime.store.append(s.runtime.session.id, [
    { ...message('kept inside', 'user'), internal: 'note' } as Message,
  ]);
  const height = s.app.state.welcome.length;
  s.key('ctrl+f');
  s.key('escape');
  s.frame();
  assert.ok(s.app.state.welcome.length > height);
  assert.equal(s.rows()[at], row, 'the text did not move');
  assert.equal(s.ui.selection.state.anchor.row, start);
});

test('a selection in the welcome stays on its text when rows are added above or below it', (t) => {
  // The folder is named above the row that comes, the earlier talk below it
  for (const named of [
    (root: string) => basename(root),
    () => 'asked in an earlier talk',
    () => 'answer 0',
  ]) {
    const s = open(t, 30);
    s.other('an earlier talk');
    s.frame();
    s.key('home');
    const text = named(s.root);
    const at = s.rows().findIndex((row) => row.includes(text));
    const x = stringWidth(s.rows()[at]!.split(text)[0]!);
    const mouse = (action: string, col: number) =>
      s.ui.handle({ type: 'mouse', action, button: 0, x: col, y: at });
    mouse('press', x);
    mouse('move', x + text.length - 1);
    mouse('release', x + text.length - 1);
    const selected = () =>
      getSelectedText(s.ui.selection.state, s.ui.selection.grid);
    assert.equal(selected(), text);
    const height = s.app.state.welcome.length;
    mkdirSync(join(s.root, '.circle', 'commands'), { recursive: true });
    writeFileSync(join(s.root, '.circle', 'commands', 'ship.md'), 'Ship it');
    s.runtime.store.append(s.runtime.session.id, [message('wrote it')]);
    s.frame();
    assert.ok(s.app.state.welcome.length > height);
    assert.equal(selected(), text);
  }
});

test('out of view, all but a saved message is looked up at once', (t) => {
  const s = open(t, 1);
  const welcome = new WelcomeState(s.root);
  let connected = true;
  let trusted = true;
  let id = 'a session';
  let read = ['AGENTS.md'];
  const runtime = {
    get session() {
      return { id };
    },
    store: s.runtime.store,
    extensions: { extensions: [] },
    harness: { model: { model: 'm' } },
    thinkingLevel: '',
    get loadedInstructionFiles() {
      return read.map((path) => ({ path: join(s.root, path) }));
    },
  } as unknown as AgentRuntime;
  const looks = (inView: boolean): number => {
    const before = s.looked();
    welcome.info(
      { version: '1', settings: s.app.settings, runtime, connected, trusted },
      Date.now(),
      inView,
    );
    return s.looked() - before;
  };
  assert.equal(looks(false), 1, 'the first time');
  assert.equal(looks(false), 0);
  s.other('one');
  assert.equal(looks(false), 0);
  assert.equal(welcome.behind, true);
  for (const change of [
    () => (connected = false),
    () => (trusted = false),
    () => (id = 'another session'),
    () => {
      connected = true;
      read = ['AGENTS.md', 'CLAUDE.md'];
    },
  ]) {
    change();
    assert.equal(looks(false), 1);
    assert.equal(welcome.behind, false);
  }
  s.other('two');
  assert.equal(looks(false), 0);
  assert.equal(looks(true), 1);
  assert.equal(welcome.behind, false);
  assert.equal(looks(true), 0);
});

test('the last thing said is found from the end, without reading what came before it', () => {
  const unread = {
    id: 'early',
    role: 'assistant',
    get content(): string {
      throw new Error('an earlier message was read');
    },
  } as Message;
  assert.equal(
    lastVisibleReply([
      unread,
      message('the last **answer**'),
      { id: 'tool', role: 'tool', content: 'a result' },
      message('  '),
    ]),
    'the last answer',
  );
  assert.equal(lastVisibleReply([message(' ')]), '');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { encode, ExtData } from '@msgpack/msgpack';
import { AgentRuntime } from '../src/runtime.js';
import { SessionApp } from '../src/tui/session_app.js';
import { ScreenRenderer } from '../src/ink/screen.js';
import { editorCommand } from '../src/tui/external_editor.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import { Picker } from '../src/ink/components/picker.js';
import { stringWidth, stripAnsi } from '../src/ink/string_width.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
  sgrJoin,
} from '../src/ink/theme.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
} from '../src/types.js';
import { sessionOccupied } from '../src/session_lock.js';
import { saveSecret } from '../src/secrets.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

type Reply =
  Partial<ModelResponse> | ((request: ModelRequest) => Promise<ModelResponse>);
const answer = (content: string, input = 0): Reply => ({
  message: { id: crypto.randomUUID(), role: 'assistant', content },
  usage: { ...emptyUsage(), input_tokens: input, output_tokens: input && 5 },
});
// A full-screen session without a terminal: the real runtime, store and key handling, with
// ScriptedModel for the endpoint and the terminal and process calls recorded in `log`.
async function session(
  t: Parameters<typeof scratch>[0],
  replies: Reply[] = [],
  options: {
    home?: string;
    workspace?: string;
    session?: string;
    inspect?: boolean;
  } = {},
) {
  const home = options.home ?? scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const settings = defaultSettings();
  const model = new ScriptedModel(replies);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  const log: [string, unknown][] = [];
  ui.screen = new ScreenRenderer((text) => log.push(['screen', text]));
  app.terminal = {
    platform: 'darwin',
    write: (text) => {
      log.push(['write', text]);
    },
    input: (on) => log.push(['input', on]),
    kill: (signal) => log.push(['kill', signal]),
  };
  await app.attach({
    workspace,
    home,
    settings,
    model,
    headless: true,
    ...(options.session ? { session: options.session } : {}),
    ...(options.inspect ? { inspect: true } : {}),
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
  const key = (name: string, char = ''): void =>
    ui.handle({ type: 'key', key: name, char });
  const type = (text: string): void => {
    for (const char of text) key(char, char);
  };
  const script = (name: string, code: string): string => {
    writeFileSync(join(workspace, name), code);
    return `"${process.execPath}" "${join(workspace, name)}"`;
  };
  return { app, ui, runtime, model, home, workspace, log, key, type, script };
}

test('completion failures leave one specific terminal error without duplicate guard notices in either palette', async (t) => {
  const { app, runtime } = await session(t);
  const before = palette();
  cleanup(t, () => setPalette(before));
  for (const colors of [DEFAULT_DARK, DEFAULT_LIGHT]) {
    setPalette(buildPalette(...colors));
    app.state.notices = [];
    app.state.noticeAnchors = [];
    for (const notice of [
      { event: 'output_budget_exhausted' },
      { event: 'missing_finish', truncated: true },
      { event: 'repetition_stopped' },
    ])
      runtime.bus.emit('info', { payload: { model_notice: notice } });
    runtime.bus.emit('run_error', {
      payload: {
        message: 'model output limit reached; response incomplete',
        completion_failure: 'output_limit',
      },
    });
    assert.deepEqual(app.state.notices, [
      '✖ model output limit reached; response incomplete',
    ]);
  }
});

test('a response stopped for repeating itself shows one notice, and the turn goes on to its answer', async (t) => {
  const round =
    'Import the client CA before the next try. Then log in again.\n\n';
  const { app, model, ui, log } = await session(t, [
    {
      message: {
        id: 'stopped-reply',
        role: 'assistant',
        content: `Reading the manual.\n\n${round.repeat(10)}`,
        completion: { reason: 'missing', client_stop: 'repetition' },
        truncated: true,
      },
    },
    answer('done'),
  ]);
  // Two words: too short to ask for a session title.
  await app.submit('keep going');
  assert.deepEqual(app.state.notices, [
    '✖ model response stopped after repeating; response incomplete',
  ]);
  assert.equal(model.requests.length, 2);
  // The answer is on screen. The note the model reads is not: it is kept in the
  // conversation and left out of what is drawn
  ui.repaint();
  const drawn = log
    .filter(([kind]) => kind === 'screen')
    .map(([, text]) => String(text))
    .join('\n');
  assert.match(drawn, /done/);
  assert.doesNotMatch(drawn, /Your previous response was stopped/);
  assert.equal(
    app.state.messages.filter((row) => row.internal === 'repetition-guard')
      .length,
    1,
  );
  // The model was sent the note, and the stopped response without its repeats
  const sent = model.requests[1]!.messages;
  assert.equal(sent.at(-1)?.internal, 'repetition-guard');
  assert.equal(
    sent
      .find((message) => message.id === 'stopped-reply')!
      .content.split('Import the client CA').length - 1,
    1,
  );
});

test('a terminal session restores an incomplete response marker from history without making a model request', async (t) => {
  const failure = {
    message: {
      id: 'incomplete-persisted',
      role: 'assistant' as const,
      content: 'saved partial answer',
      completion: {
        reason: 'length' as const,
        provider_reason: 'max_tokens',
        output_limit: 32000,
      },
      truncated: true,
    },
  };
  const first = await session(t, [failure]);
  // Two words: too short to ask for a session title, so only the failure shows.
  await first.app.submit('incomplete answer');
  assert.deepEqual(first.app.state.notices, [
    '✖ model output limit reached; response incomplete',
  ]);
  const sessionId = first.runtime.session.id;
  await first.app.close();
  const reopened = await session(t, [], {
    home: first.home,
    workspace: first.workspace,
    session: sessionId,
  });
  assert.deepEqual(reopened.app.state.notices, [
    '✖ model output limit reached; response incomplete',
  ]);
  assert.equal(
    reopened.app.state.messages.find((row) => row.id === failure.message.id)
      ?.content,
    'saved partial answer',
  );
  assert.equal(reopened.model.requests.length, 0);
  reopened.ui.repaint();
  assert.equal(reopened.app.state.notices.length, 1);
  reopened.runtime.bus.emit('run_error', {
    payload: {
      message: 'model output limit reached; response incomplete',
      completion_failure: 'output_limit',
      completion_message_id: 'unsaved-compaction-response',
    },
  });
  assert.equal(
    reopened.app.state.notices.length,
    2,
    'an unrelated current error must not be hidden by an older persisted failure',
  );
  reopened.ui.repaint();
  assert.equal(reopened.app.state.notices.length, 2);
});

test('ctrl+z gives the shell the terminal with SIGTSTP and takes it back with the whole screen drawn again', async (t) => {
  const home = scratch(t);
  writeFileSync(
    join(home, 'keybindings.json'),
    JSON.stringify({ suspend: ['ctrl+z', 'alt+z'] }),
  );
  const { app, ui, log, key, type } = await session(t, [], { home });
  type('half a thought');
  ui.repaint();
  log.length = 0;
  let drawnWhileStopped = '';
  app.terminal.kill = (signal) => {
    log.push(['kill', signal]);
    // Stopped: nothing is drawn and keys are not read until the shell continues us
    ui.repaint();
    drawnWhileStopped = log
      .filter(([kind]) => kind === 'screen')
      .map(([, text]) => text)
      .join('');
  };
  key('ctrl+z', '\x1a');
  const kinds = log.map(([kind, value]) =>
    kind === 'write' || kind === 'screen' ? kind : `${kind} ${value}`,
  );
  assert.deepEqual(kinds, [
    'write',
    'input false',
    'kill SIGTSTP',
    'input true',
    'write',
    'screen',
  ]);
  assert.equal(drawnWhileStopped, '');
  const [leave, back] = log
    .filter(([kind]) => kind === 'write')
    .map(([, text]) => String(text));
  // Mouse, paste and theme reports off, the cursor shown, the shell's screen and title back
  for (const part of [
    '\x1b[?1000l',
    '\x1b[?2004l',
    '\x1b[?2031l',
    '\x1b[?25h',
    '\x1b[?1049l',
    '\x1b[23;0t',
  ])
    assert.ok(leave!.includes(part), JSON.stringify(part));
  for (const part of [
    '\x1b[22;0t',
    '\x1b[?1049h',
    '\x1b[?25l',
    '\x1b[?2004h',
    '\x1b[?2031h',
    '\x1b[?1000h',
    '\x1b[2J',
  ])
    assert.ok(back!.includes(part), JSON.stringify(part));
  // Every row is written again, not only the ones that changed
  const frame = String(log.at(-1)![1]);
  for (let row = 1; row <= 24; row++)
    assert.ok(frame.includes(`\x1b[${row};1H`), `row ${row}`);
  assert.equal(app.state.draft, 'half a thought');
  assert.equal(ui.externalEditor, false);
  // keybindings.json can give the action "suspend" another key
  log.length = 0;
  key('alt+z', 'z');
  assert.ok(
    log.some(([kind, value]) => kind === 'kill' && value === 'SIGTSTP'),
  );
});

test('a terminal that changes height gets every row written again, also the rows whose text did not change', async (t) => {
  const { ui, log } = await session(t);
  const before = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  cleanup(t, () => {
    if (before) Object.defineProperty(process.stdout, 'rows', before);
    else delete (process.stdout as { rows?: number }).rows;
  });
  const height = (rows: number): void => {
    Object.defineProperty(process.stdout, 'rows', {
      value: rows,
      configurable: true,
      writable: true,
    });
  };
  height(26);
  ui.repaint();
  // Shorter, the terminal dropped rows at the top and moved the rest up; taller again, it
  // added blank rows. The welcome did not change, so only a full paint puts it back.
  for (const rows of [17, 26]) {
    log.length = 0;
    height(rows);
    ui.resizeListener();
    const frame = log
      .filter(([kind]) => kind === 'screen')
      .map(([, text]) => String(text))
      .join('');
    for (let row = 1; row <= rows; row++)
      assert.ok(frame.includes(`\x1b[${row};1H`), `${rows} rows: row ${row}`);
  }
});

test('ctrl+z on Windows only says suspending is not supported', async (t) => {
  const { app, log, key, type } = await session(t);
  app.terminal.platform = 'win32';
  type('kept');
  log.length = 0;
  key('ctrl+z', '\x1a');
  assert.deepEqual(
    log.filter(([kind]) => kind !== 'screen'),
    [],
  );
  assert.equal(app.state.flash, 'Suspending is not supported here');
  assert.equal(app.state.draft, 'kept');
});

test('ctrl+c on an empty prompt says how to leave, and a second press within 1.5 s leaves; text is cleared first', async (t) => {
  const { app, ui, runtime, key, type, script } = await session(t);
  key('ctrl+c');
  assert.equal(app.state.flash, 'Press ctrl+c again to exit');
  assert.equal(ui.ended, false);
  // Too late for the second press: it asks again
  ui.lastCtrlC = Date.now() - 1600;
  key('ctrl+c');
  assert.equal(ui.ended, false);
  assert.equal(app.state.flash, 'Press ctrl+c again to exit');
  // Text in the box: the press clears it and does not count toward leaving
  type('draft');
  key('ctrl+c');
  assert.equal(app.state.draft, '');
  assert.equal(ui.ended, false);
  // With a job running the hint says it will be stopped; its page does not keep the key
  const job = await runtime.jobs.startShell(
    script('slow.cjs', 'setTimeout(()=>{},30000)'),
    { sessionId: runtime.session.id },
  );
  await app.submit(`/jobs ${job.id}`);
  assert.equal(app.state.jobDetail?.id, job.id);
  key('ctrl+c');
  assert.equal(app.state.flash, 'Press ctrl+c again to exit · stops 1 job');
  assert.equal(ui.ended, false);
  key('ctrl+c');
  assert.equal(ui.ended, true);
  assert.equal(await app.wait(), 0);
});

test("a secret's value that a background command prints reads as its name in the job's row and on its page", async (t) => {
  const { app, ui, runtime, home, workspace, script } = await session(t);
  saveSecret(home, 'API_TOKEN', 'printed-private-value');
  const job = await runtime.jobs.startShell(
    script(
      'print.cjs',
      "console.log('sent printed-private-value');setTimeout(()=>{},30000)",
    ),
    { sessionId: runtime.session.id },
  );
  await until(() => readFileSync(job.outputPath, 'utf8').includes('sent'), {
    label: 'what the command prints',
  });
  const screen = (): string => {
    ui.repaint();
    return (ui.frameRows as string[]).map(stripAnsi).join('\n');
  };
  assert.match(screen(), /j1 .* sent %API_TOKEN%/);
  assert.equal(screen().includes('printed-private-value'), false);
  await app.submit(`/jobs ${job.id}`);
  assert.equal(app.state.jobDetail?.id, job.id);
  assert.match(screen(), /^sent %API_TOKEN%/m);
  assert.equal(screen().includes('printed-private-value'), false);
  // On one long line only the end of the token is among what the row reads: none of it is shown
  app.state.jobDetail = undefined;
  await runtime.jobs.stop(job.id, 'user');
  const token = 'k3'.repeat(750);
  saveSecret(home, 'LONG_TOKEN', token);
  writeFileSync(
    join(workspace, 'answer.json'),
    `{"pad":"${'x'.repeat(100)}","token":"${token}","rest":"${'y'.repeat(600)}"}`,
  );
  const long = await runtime.jobs.startShell(
    script(
      'long.cjs',
      "process.stdout.write(require('fs').readFileSync('answer.json','utf8'));setTimeout(()=>{},30000)",
    ),
    { sessionId: runtime.session.id },
  );
  await until(() => readFileSync(long.outputPath, 'utf8').endsWith('}'), {
    label: 'the long line',
  });
  assert.match(screen(), /j2 .*%LONG_TOKEN%/);
  assert.equal(screen().includes('k3k3'), false);
});

test('esc esc opens the tree only within half a second', async (t) => {
  const { app, ui, key } = await session(t, [answer('an answer')]);
  const list = (): string | undefined => app.state.picker?.title;
  await app.submit('a question');
  key('escape');
  ui.lastEscape = Date.now() - 550;
  key('escape');
  assert.equal(list(), undefined);
  key('escape');
  assert.equal(list(), 'Session tree');
});

test('stopping mid-stream marks the saved reply once, including after switching back', async (t) => {
  const saved = {
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    LANGUAGE: process.env.LANGUAGE,
  };
  process.env.LANG = 'C';
  delete process.env.LC_ALL;
  delete process.env.LANGUAGE;
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  let release: (() => void) | undefined;
  const held = new Promise<void>((ready) => {
    release = ready;
  });
  const { app, ui, runtime, model } = await session(t, [
    async (request) => {
      request.token('partial answer');
      await held;
      throw request.signal.reason ?? new Error('Interrupted');
    },
  ]);
  const turn = app.submit('think');
  await until(
    () =>
      model.requests.length === 1 && app.state.streaming.includes('partial'),
  );
  ui.handle({ type: 'key', key: 'escape', char: '' });
  release?.();
  await turn;
  ui.repaint();
  const marks = (rows: string[]) =>
    stripAnsi(rows.join('\n')).split('Interrupted').length - 1;
  assert.equal(marks(ui.frameRows), 1);
  assert.equal(app.state.notices.includes('✖ Interrupted'), false);
  assert.equal(
    runtime.harness.messages.some(
      (message) => message.role === 'assistant' && message.interrupted,
    ),
    true,
  );
  const id = runtime.session.id;
  await app.submit('/new');
  await app.submit(`/resume ${id}`);
  ui.repaint();
  assert.equal(marks(ui.frameRows), 1);
  assert.equal(app.state.notices.includes('✖ Interrupted'), false);
});

test('stopping a turn marks it interrupted, and the mark goes once the next turn starts', async (t) => {
  const { app, ui, runtime, model } = await session(t, [
    (request) =>
      new Promise((_resolve, reject) =>
        request.signal.addEventListener('abort', () =>
          reject(request.signal.reason),
        ),
      ),
    answer('after'),
  ]);
  const turn = app.submit('think forever');
  await until(() => model.requests.length === 1 && runtime.busy);
  ui.handle({ type: 'key', key: 'escape', char: '' });
  await turn;
  assert.equal(runtime.busy, false);
  assert.ok(app.state.notices.includes('✖ Interrupted'));
  // A failure from another cause stays; only the stop mark belongs to the old turn.
  app.state.notices.push('✖ Incorrect API key');
  await app.submit('continue');
  assert.equal(model.requests.length, 2);
  assert.ok(!app.state.notices.includes('✖ Interrupted'));
  assert.ok(app.state.notices.includes('✖ Incorrect API key'));
});

test('ctrl+c during a turn stops it, and a second press right after leaves', async (t) => {
  const { app, ui, runtime, model } = await session(t, [
    (request) =>
      new Promise((_resolve, reject) =>
        request.signal.addEventListener('abort', () =>
          reject(request.signal.reason),
        ),
      ),
  ]);
  const turn = app.submit('think forever');
  await until(() => model.requests.length === 1 && runtime.busy);
  ui.handle({ type: 'key', key: 'ctrl+c', char: '' });
  await turn;
  assert.equal(runtime.busy, false);
  assert.equal(ui.ended, false);
  ui.handle({ type: 'key', key: 'ctrl+c', char: '' });
  assert.equal(ui.ended, true);
});

test('/tree draws the branches: yours ›, answers ●, ├ where a branch starts, here and · on the way', async (t) => {
  const { app, ui, runtime, workspace } = await session(t, [
    {
      message: {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: 'let me look',
        tool_calls: [
          { id: 'r1', name: 'read_file', args: { file_path: 'notes.txt' } },
        ],
      },
    },
    answer('**answer** `one`'),
    answer('answer two'),
    answer('answer changed'),
  ]);
  writeFileSync(join(workspace, 'notes.txt'), 'notes\n');
  await app.submit('# question one');
  await app.submit('question two');
  await app.submit('/tree');
  const labels = (): string[] =>
    app.state.picker!.matches().map((item) => item.label);
  // The tool call and its result are steps of the turn, not entries
  assert.deepEqual(labels(), [
    '› question one',
    '● answer one',
    '› question two',
    '● answer two',
  ]);
  // Back before "question two" and something else instead: a second branch
  const picker = app.state.picker!;
  picker.focus = labels().indexOf('› question two');
  ui.handle({ type: 'key', key: 'enter', char: '' });
  await until(() => app.state.draft === 'question two');
  ui.composer.clear();
  await app.submit('question changed');
  await app.submit('/tree');
  const items = app.state.picker!.matches();
  assert.deepEqual(
    items.map((item) => [item.label, item.meta]),
    [
      ['› question one', '·'],
      ['● answer one', '·'],
      ['├ › question two', ''],
      ['  ● answer two', ''],
      ['├ › question changed', '·'],
      ['  ● answer changed', 'here'],
    ],
  );
  assert.equal(items[app.state.picker!.focus]!.label, '  ● answer changed');
  assert.ok(items.at(-1)!.current);
  // ctrl+u: only your messages, drawn as they were
  ui.handle({ type: 'key', key: 'ctrl+u', char: '' });
  await until(() => labels().length === 3);
  assert.deepEqual(labels(), [
    '› question one',
    '├ › question two',
    '├ › question changed',
  ]);
  ui.handle({ type: 'key', key: 'escape', char: '' });
  // /fork lists your messages in the same order, numbered, the last one marked
  await app.submit('/fork');
  const fork = app.state.picker!;
  assert.deepEqual(
    fork.matches().map((item) => [item.label, item.meta]),
    [
      ['question one', '1/3'],
      ['question two', '2/3'],
      ['question changed', '3/3'],
    ],
  );
  assert.equal(fork.matches()[fork.focus]!.label, 'question changed');
  assert.equal(runtime.store.list(workspace).length, 1);
});

test('/jobs follows the jobs while it is open: one that starts appears and one that ends says so', async (t) => {
  const { app, ui, runtime, script, workspace } = await session(t);
  const slow = await runtime.jobs.startShell(
    script('slow.cjs', 'setTimeout(()=>{},30000)'),
    { sessionId: runtime.session.id },
  );
  await app.submit('/jobs');
  const list = app.state.picker!;
  assert.deepEqual(
    list.items.map((item) => item.key),
    [slow.id],
  );
  const quick = await runtime.jobs.startShell(
    script(
      'quick.cjs',
      "setTimeout(() => require('node:fs').writeFileSync('ended', ''), 300)",
    ),
    { sessionId: runtime.session.id },
  );
  // Started while the list is open: it is listed without opening the list again
  assert.equal(app.state.picker, list);
  assert.deepEqual(
    list.items.map((item) => item.key),
    [slow.id, quick.id],
  );
  await until(() => existsSync(join(workspace, 'ended')));
  await until(() => list.items.some((item) => item.meta?.startsWith('done')));
  assert.deepEqual(
    list.items.map((item) => item.key),
    [slow.id, quick.id],
  );
  assert.match(list.items[1]!.meta!, /^done · \d+s$/);
  // Closed, the list no longer follows
  ui.handle({ type: 'key', key: 'escape', char: '' });
  assert.equal(app.state.picker, undefined);
  await runtime.jobs.stop(slow.id, 'user');
  assert.equal(ui.jobsList, undefined);
  assert.match(list.items[0]!.meta!, /^running/);
});

test('/undo and /redo clear the context meter until the next answer', async (t) => {
  const { app, ui, model } = await session(t, [
    answer('one', 1200),
    answer('two', 2400),
    answer('three', 3600),
  ]);
  await app.submit('first');
  await app.submit('second');
  ui.repaint();
  assert.equal(app.state.contextInput, 2400);
  await app.submit('/undo');
  ui.repaint();
  assert.equal(app.state.contextInput, undefined);
  await app.submit('/redo');
  ui.repaint();
  assert.equal(app.state.contextInput, undefined);
  await app.submit('third');
  ui.repaint();
  assert.equal(model.requests.length, 3);
  assert.equal(app.state.contextInput, 3600);
});

test('the editor is $VISUAL, $EDITOR, then nvim, vim or nano, then notepad on Windows', () => {
  const on =
    (...names: string[]) =>
    (command: string) =>
      names.includes(command) ? '/usr/bin/' + command : undefined;
  assert.deepEqual(
    editorCommand({ VISUAL: ' code -w ', EDITOR: 'vim' }, 'linux', on('vim')),
    ['code', '-w'],
  );
  assert.deepEqual(editorCommand({ EDITOR: 'emacs' }, 'linux', on()), [
    'emacs',
  ]);
  assert.deepEqual(editorCommand({}, 'linux', on('nano', 'vim')), ['vim']);
  assert.deepEqual(editorCommand({}, 'linux', on('nano', 'nvim')), ['nvim']);
  assert.deepEqual(editorCommand({}, 'darwin', on('nano', 'vi')), ['nano']);
  assert.equal(editorCommand({}, 'linux', on('vi')), undefined);
  assert.deepEqual(editorCommand({}, 'win32', on()), ['notepad']);
  assert.deepEqual(editorCommand({ VISUAL: '  ' }, 'win32', on('vim')), [
    'vim',
  ]);
  // A program that exists as written stays one word, spaces and all
  assert.deepEqual(
    editorCommand({ EDITOR: 'C:\\Program Files\\Ed\\ed.exe' }, 'win32', (c) =>
      c.startsWith('C:\\') ? c : undefined,
    ),
    ['C:\\Program Files\\Ed\\ed.exe'],
  );
});

test('/editor hands the terminal to the editor and loads what it wrote, whatever it exits with; without an editor it says so', async (t) => {
  const { app, ui, log, type, workspace, model } = await session(t, [
    answer('read'),
  ]);
  const saved = { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR };
  const path = process.env.PATH;
  t.after(() => {
    for (const [name, value] of Object.entries({ ...saved, PATH: path }))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const editor = join(workspace, 'editor.cjs');
  writeFileSync(
    editor,
    "const fs = require('node:fs'); const file = process.argv[2];" +
      "fs.writeFileSync(__dirname + '/given.txt', fs.readFileSync(file, 'utf8'));" +
      "fs.writeFileSync(file, 'line one\\nline two\\n\\n'); process.exit(3);",
  );
  process.env.VISUAL = `"${process.execPath}" "${editor}"`;
  type('before');
  log.length = 0;
  await app.command('editor', '');
  assert.equal(readFileSync(join(workspace, 'given.txt'), 'utf8'), 'before');
  assert.equal(app.state.draft, 'line one\nline two');
  assert.equal(app.state.flash, 'Loaded from the editor · enter sends');
  assert.deepEqual(
    log
      .filter(([kind]) => kind !== 'screen')
      .map(([kind, value]) => (kind === 'write' ? kind : `${kind} ${value}`)),
    ['write', 'input false', 'input true', 'write'],
  );
  assert.equal(ui.externalEditor, false);
  ui.handle({ type: 'key', key: 'enter', char: '' });
  await until(() => model.requests.length === 1);
  assert.equal(
    model.requests[0]!.messages.at(-1)!.content,
    'line one\nline two',
  );
  // No editor anywhere
  delete process.env.VISUAL;
  delete process.env.EDITOR;
  process.env.PATH = scratch(t);
  app.terminal.platform = 'linux';
  await until(() => !app.runtime!.busy);
  await app.command('editor', '');
  assert.equal(
    app.state.notices.at(-1),
    '✖ No $VISUAL / $EDITOR set, and no nvim, vim or nano found',
  );
  // One that cannot be started
  process.env.EDITOR = join(workspace, 'missing-editor');
  await app.command('editor', '');
  assert.match(app.state.notices.at(-1)!, /^✖ Could not open the editor: /);
  assert.equal(ui.externalEditor, false);
});

test('ctrl+l redraws the screen; alt+l opens the model list; ctrl+b says when there is nothing to move', async (t) => {
  const { app, ui, log, key, runtime, script, workspace } = await session(t);
  ui.loadModels = async () => ({
    protocol: 'openai',
    models: ['scripted', 'other'],
    inferred: false,
    base_url: '',
    status: 'discovered',
    detail: '',
  });
  ui.repaint();
  log.length = 0;
  key('ctrl+l');
  assert.equal(app.state.picker, undefined);
  assert.deepEqual(log[0], ['write', '\x1b[2J']);
  key('alt+l');
  await until(() => Boolean(app.state.picker));
  assert.equal(app.state.picker!.title, 'Model');
  assert.deepEqual(log[0], ['write', '\x1b[2J']);
  const frame = log
    .filter(([kind]) => kind === 'screen')
    .map(([, text]) => String(text))
    .join('');
  for (let row = 1; row <= 24; row++)
    assert.ok(frame.includes(`\x1b[${row};1H`), `row ${row}`);
  key('escape');
  key('ctrl+b');
  assert.equal(app.state.flash, 'Nothing to move');
  const command = runtime.userShells.run(
    script(
      'wait.cjs',
      "require('node:fs').writeFileSync('started', ''); setTimeout(()=>{}, 400)",
    ),
    true,
  );
  await until(() => existsSync(join(workspace, 'started')));
  key('ctrl+b');
  assert.equal(app.state.flash, 'Moved to the background');
  assert.ok((await command).job);
});

test('esc on the /tree label line leaves the label as it was; enter on an empty one removes it', async (t) => {
  const original = palette();
  t.after(() => setPalette(original));
  const { app, runtime, key, type } = await session(t, [answer('answer one')]);
  await app.submit('question one');
  const reply = runtime.harness.messages.find(
    (message) => message.role === 'assistant',
  )!;
  runtime.store.setLabel(runtime.session.id, reply.id, 'start');
  await app.submit('/tree');
  const list = app.state.picker!;
  list.focus = list
    .matches()
    .findIndex((item) => item.label === '● [start] answer one');
  assert.ok(list.focus >= 0);
  // esc leaves the label as it was (it used to remove it)
  key('L');
  await until(() => list.asking || app.state.dialog !== undefined);
  type(' here');
  key('escape');
  await delay(20);
  assert.deepEqual(runtime.store.labels(runtime.session.id), {
    [reply.id]: 'start',
  });
  // Asked in the list, on its own line, the current label filled in: not a card
  key('L');
  await until(() => list.asking);
  assert.equal(app.state.dialog, undefined);
  assert.equal(app.state.picker, list);
  for (const colours of [
    buildPalette(...DEFAULT_DARK),
    buildPalette(...DEFAULT_LIGHT),
  ]) {
    setPalette(colours);
    const rows = list.rows(80);
    assert.equal(
      stripAnsi(rows[1]!).trimEnd(),
      '   Label (empty removes it): start▏  enter saves · esc cancels',
    );
    assert.ok(rows[1]!.startsWith(sgrJoin(colours.panel_bg, colours.dim)));
    for (const row of rows.slice(0, -1)) assert.equal(stringWidth(row), 80);
  }
  key('escape');
  assert.ok(!list.asking);
  assert.equal(app.state.picker, list);
  key('L');
  await until(() => list.asking);
  key('ctrl+u');
  key('enter');
  await until(
    () => !Object.keys(runtime.store.labels(runtime.session.id)).length,
  );
  assert.ok(list.items.some((item) => item.label === '● answer one'));
});

test('/resume: esc on the new name or on the delete question leaves the session as it was', async (t) => {
  const { app, runtime, key, type, workspace } = await session(t, [
    answer('answer one'),
  ]);
  await app.submit('question one');
  const other = runtime.session.id;
  await app.submit('/new');
  await app.submit('/resume');
  const list = app.state.picker!;
  list.focus = list.matches().findIndex((item) => item.key === other);
  key('ctrl+r');
  await until(() => list.asking);
  assert.equal(
    stripAnsi(list.rows(120)[1]!).trimEnd(),
    '   Rename: question one▏  typing replaces the name · enter saves · esc cancels',
  );
  type(' renamed');
  key('escape');
  assert.equal(runtime.store.get(other)!.title, 'question one');
  key('ctrl+k');
  await until(() => list.asking);
  assert.equal(
    stripAnsi(list.rows(80)[1]!).trimEnd(),
    '   Delete “question one” and its messages?  enter confirms · esc cancels',
  );
  key('escape');
  assert.ok(!list.asking);
  assert.ok(runtime.store.get(other));
  assert.ok(runtime.store.list(workspace).some((item) => item.id === other));
});

test('lists jump a page with pageup and pagedown without scrolling the conversation', async (t) => {
  const items = Array.from({ length: 30 }, (_, i) => ({
    key: String(i),
    label: `row ${i}`,
  }));
  const list = new Picker(
    'Rows',
    items,
    () => {},
    () => {},
  );
  list.rows(80, 10);
  const steps: number[] = [];
  for (const name of ['pagedown', 'pagedown', 'pagedown', 'pagedown']) {
    list.handle(name, '');
    steps.push(list.focus);
  }
  for (const name of ['pageup', 'pageup', 'pageup', 'pageup']) {
    list.handle(name, '');
    steps.push(list.focus);
  }
  // A page is what the list shows; it stops at the ends instead of wrapping
  assert.deepEqual(steps, [10, 20, 29, 29, 19, 9, 0, 0]);
  const { app, key } = await session(t);
  await app.submit('/effort');
  const effort = app.state.picker!;
  key('pagedown');
  assert.equal(effort.focus, effort.items.length - 1);
  key('pageup');
  assert.equal(effort.focus, 0);
  assert.equal(app.state.scroll, 0);
});

test('/approvals: j k and tab move, a digit picks, other keys go to the input box, and ctrl+c closes it first', async (t) => {
  const { app, ui, runtime, key, type } = await session(t);
  const store = runtime.policy.store;
  const id = runtime.session.id;
  store.record(id, 'always', 'execute', 'npm *', 'npm …');
  store.record(id, 'always', 'execute', 'git *', 'git …');
  await app.submit('/approvals');
  const list = app.state.picker!;
  // Nothing to search: no search line
  assert.ok(
    !list.rows(80).some((row) => stripAnsi(row).includes('type to search')),
  );
  const moves: number[] = [];
  for (const name of ['j', 'j', 'k', 'tab']) {
    key(name, name);
    await delay(5);
    moves.push(list.focus);
  }
  assert.deepEqual(moves, [1, 2, 1, 2]);
  // Other letters are not a search: they go to the input box, and the list stays
  type('hi');
  assert.equal(list.query, '');
  assert.equal(app.state.draft, 'hi');
  assert.equal(app.state.picker, list);
  key('backspace');
  key('backspace');
  assert.equal(app.state.draft, '');
  // ctrl+c closes it, then does what it does in the input box
  key('ctrl+c');
  assert.equal(app.state.picker, undefined);
  assert.equal(app.state.flash, 'Press ctrl+c again to exit');
  assert.equal(ui.ended, false);
  // A digit picks its row at once
  await app.submit('/approvals');
  key('2', '2');
  await until(() => store.rules(id).length === 1);
  assert.equal(app.state.picker, undefined);
  assert.equal(store.rules(id)[0]!.pattern, 'npm *');
  assert.match(app.state.notices.at(-1)!, /^Revoked · execute · git …/);
  await app.submit('/approvals');
  key('escape');
  assert.equal(app.state.picker, undefined);
});

for (const failure of ['legacy', 'typed'] as const) {
  test(`${failure} failure remains in its old terminal turn rather than following continue`, async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const initial: Reply =
      failure === 'legacy'
        ? async () => {
            throw new Error('model ended without an answer');
          }
        : {
            message: {
              id: 'empty-response',
              role: 'assistant',
              content: '',
              completion: { reason: 'stop' },
            },
          };
    const { app, model, ui } = await session(t, [
      initial,
      async (request) => {
        request.token('fresh turn progress');
        await held;
        return {
          message: {
            id: 'after-error',
            role: 'assistant',
            content: 'fresh turn completed',
          },
          usage: emptyUsage(),
        };
      },
    ]);
    cleanup(t, () => release());
    await app.submit('first turn');
    const errorText =
      failure === 'legacy'
        ? 'model ended without an answer'
        : 'model returned an empty response';
    const running = app.submit('continue');
    await until(
      () =>
        model.requests.length === 2 &&
        app.state.streaming.includes('fresh turn progress'),
    );
    ui.repaint();
    const { transcriptRows } = await import('../src/tui/render.js');
    const lines = transcriptRows(app.state, 100).map(stripAnsi).join('\n');
    assert.equal(lines.split(errorText).length - 1, 1);
    assert.ok(lines.indexOf(errorText) < lines.indexOf('continue'));
    assert.ok(lines.indexOf('continue') < lines.indexOf('fresh turn progress'));
    assert.equal(app.state.busy, true);
    release();
    await running;
    const done = transcriptRows(app.state, 100).map(stripAnsi).join('\n');
    assert.ok(done.indexOf(errorText) < done.indexOf('continue'));
    assert.ok(done.indexOf('continue') < done.indexOf('fresh turn completed'));
    assert.equal(model.requests.length, 2);
  });
}

for (const anchor of [undefined, 'old-missing-message']) {
  test(`continue freezes an old failure with ${anchor ?? 'no'} anchor before the new user turn`, async (t) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { app, model, ui } = await session(t, [
      async () => {
        throw Error('model ended without an answer');
      },
      async (request) => {
        request.token('fresh progress');
        await held;
        return {
          message: {
            id: 'continued',
            role: 'assistant',
            content: 'fresh answer',
          },
          usage: emptyUsage(),
        };
      },
    ]);
    cleanup(t, () => release());
    await app.submit('old turn');
    const index = app.state.notices.findIndex((note) =>
      note.includes('model ended without an answer'),
    );
    app.state.noticeAnchors![index] = anchor;
    const running = app.submit('continue');
    await until(
      () =>
        model.requests.length === 2 &&
        app.state.streaming.includes('fresh progress'),
    );
    ui.repaint();
    const { transcriptRows } = await import('../src/tui/render.js');
    const text = transcriptRows(app.state, 100).map(stripAnsi).join('\n');
    assert.ok(
      text.indexOf('model ended without an answer') < text.indexOf('continue'),
      'old error cannot trail the new user turn',
    );
    assert.ok(text.indexOf('continue') < text.indexOf('fresh progress'));
    release();
    await running;
    const done = transcriptRows(app.state, 100).map(stripAnsi).join('\n');
    assert.equal(done.split('model ended without an answer').length - 1, 1);
    assert.ok(
      done.indexOf('model ended without an answer') < done.indexOf('continue'),
    );
    assert.equal(model.requests.length, 2);
  });
}

test('an internal reminder cannot become the fallback position of a prior failure', async (t) => {
  const { app, runtime } = await session(t, [
    async () => {
      throw Error('model ended without an answer');
    },
    answer('continued answer'),
  ]);
  await app.submit('old turn');
  const at = app.state.notices.findIndex((note) =>
    note.includes('model ended without an answer'),
  );
  app.state.noticeAnchors![at] = undefined;
  runtime.store.append(runtime.session.id, [
    {
      id: 'hidden-mode-boundary',
      role: 'user',
      content: 'hidden reminder',
      internal: 'mode-boundary',
    },
  ]);
  await app.submit('continue');
  const { transcriptRows } = await import('../src/tui/render.js');
  const text = transcriptRows(app.state, 100).map(stripAnsi).join('\n');
  assert.ok(
    text.indexOf('model ended without an answer') < text.indexOf('continue'),
  );
  assert.doesNotMatch(text, /hidden reminder/);
});

test('a view-only session keeps the typed message and says why it was not sent', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const owner = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([
        {
          message: { id: 'stored', role: 'assistant', content: 'stored reply' },
        },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => owner.close());
  await owner.harness.run('hello from the owner');
  const { app, ui } = await session(t, [], {
    home,
    workspace,
    session: owner.session.id,
    inspect: true,
  });
  ui.composer.set('keep this draft');
  await ui.send('steer');
  assert.equal(app.state.draft, 'keep this draft');
  assert.ok(
    app.state.notices.some(
      (note) => note.includes('view only') && note.includes('circle --fork'),
    ),
  );
  assert.equal(
    app.runtime!.harness.messages.some((message) =>
      (message.content ?? '').includes('keep this draft'),
    ),
    false,
  );
});

async function occupiedPair(
  t: Parameters<typeof scratch>[0],
  replies: Reply[] = [],
) {
  const home = scratch(t);
  const workspace = scratch(t);
  const owner = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home,
      settings: defaultSettings(),
      model: new ScriptedModel([
        {
          message: { id: 'stored', role: 'assistant', content: 'stored reply' },
        },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => owner.close());
  await owner.harness.run('hello from the owner');
  const opened = await session(t, replies, {
    home,
    workspace,
    session: owner.session.id,
    inspect: true,
  });
  return { owner, ...opened };
}

test('enter while view-only keeps the draft until enter after the session is writable', async (t) => {
  const { app, owner, runtime, ui } = await occupiedPair(t, [
    answer('continued'),
  ]);
  ui.composer.set('keep this draft');
  await ui.send('steer');
  assert.equal(runtime.viewOnly, true);
  assert.equal(app.state.draft, 'keep this draft');
  owner.yieldLease();
  await app.submit('now it sends');
  assert.equal(runtime.viewOnly, false);
  assert.equal(app.state.draft, 'now it sends');
  assert.ok(
    app.state.notices.includes('this session is writable again'),
    app.state.notices.join('\n'),
  );
  assert.ok(app.state.notices.includes('view only, the draft stays'));
  assert.equal(
    runtime.harness.messages.some((message) =>
      (message.content ?? '').includes('now it sends'),
    ),
    false,
  );
  await app.submit('now it sends');
  assert.ok(
    runtime.harness.messages.some((message) =>
      (message.content ?? '').includes('now it sends'),
    ),
  );
});

test('the view-only screen refuses /name and the other commands that would change the session', async (t) => {
  const { app, owner, runtime, ui, key } = await occupiedPair(t);
  const id = owner.session.id;
  const title = (): string | undefined => runtime.store.get(id)?.title;
  const before = title();
  const messages = (): number => runtime.store.messages(id).length;
  const stored = messages();
  for (const command of [
    '/name hijacked',
    '/skill review',
    '/compact',
    '/approvals add ls',
    '/import /nowhere.jsonl',
  ]) {
    ui.flash('');
    await app.submit(command);
    assert.equal(
      app.state.flash,
      'view only · another terminal runs this session',
      command,
    );
  }
  await app.submit('/yolo');
  assert.equal(app.state.flash, 'view only, the mode stays');
  assert.equal(title(), before);
  assert.notEqual(title(), 'hijacked');
  assert.equal(messages(), stored);
  assert.equal(runtime.policy.mode(id), 'manual');
  await assert.rejects(runtime.compact(), /open in another terminal/);
  // Renaming it from the session list is refused too.
  await app.submit('/resume');
  ui.flash('');
  key('ctrl+r');
  // The list runs its keys a moment later
  await until(
    () => app.state.flash === 'view only · another terminal runs this session',
  );
  assert.equal(app.state.picker?.asking, false, 'no rename is asked');
  assert.equal(title(), before);
  // A plain /name still says the name, and /fork still copies it.
  await app.submit('/name');
  assert.ok(
    app.state.notices.some((note) => note.startsWith('Session name: ')),
  );
  assert.equal(runtime.viewOnly, true);
});

test('an empty enter and the session list take a released view-only session', async (t) => {
  const { app, owner, runtime, ui, key } = await occupiedPair(t);
  ui.composer.set('');
  key('enter');
  assert.equal(runtime.viewOnly, true);
  owner.yieldLease();
  key('enter');
  assert.equal(runtime.viewOnly, false);
  assert.ok(app.state.notices.includes('this session is writable again'));

  const again = await occupiedPair(t);
  again.owner.yieldLease();
  await again.app.submit('/resume');
  assert.equal(again.app.state.picker?.title, 'Sessions · this folder');
  again.key('enter');
  await until(() => !again.runtime.viewOnly);
  assert.equal(again.app.state.picker, undefined);
  assert.ok(again.app.state.notices.includes('this session is writable again'));
  assert.equal(
    again.runtime.harness.messages.some((message) =>
      (message.content ?? '').includes('now it sends'),
    ),
    false,
  );
});

test('switching away releases the lock when the background turn finishes', async (t) => {
  let finish!: () => void;
  let started!: () => void;
  const runningTurn = new Promise<void>((resolve) => {
    started = resolve;
  });
  const { app, runtime, home } = await session(t, [
    async (request) => {
      started();
      await new Promise<void>((resolve, reject) => {
        finish = resolve;
        request.signal.addEventListener(
          'abort',
          () => reject(request.signal.reason),
          {
            once: true,
          },
        );
      });
      return {
        message: { id: 'done', role: 'assistant', content: 'done' },
        usage: emptyUsage(),
      };
    },
  ]);
  const first = runtime.session.id;
  const turn = app.submit('start a turn');
  await runningTurn;
  await app.submit('/new');
  const second = app.runtime!.session.id;
  assert.notEqual(second, first);
  assert.equal(sessionOccupied(home, first), true);
  assert.equal(sessionOccupied(home, second), true);
  finish();
  await turn;
  assert.equal(sessionOccupied(home, first), false);
  assert.equal(sessionOccupied(home, second), true);
});

test('the view-only screen takes the lock back without a key', async (t) => {
  const { app, owner, runtime, ui } = await occupiedPair(t);
  ui.watchLease();
  assert.equal(runtime.viewOnly, true);
  owner.yieldLease();
  ui.watchLease();
  assert.equal(runtime.viewOnly, false);
  assert.ok(app.state.notices.includes('this session is writable again'));
});

test('a view-only screen refreshes footer totals while the other terminal writes', async (t) => {
  const { app, owner, runtime, ui } = await occupiedPair(t);
  ui.watchLease();
  assert.equal(runtime.viewOnly, true);
  const beforeIn = app.state.usage.input_tokens;
  const beforeOut = app.state.usage.output_tokens;
  owner.store.append(owner.session.id, [
    {
      id: 'later',
      role: 'assistant',
      content: 'more',
      usage: { ...emptyUsage(), input_tokens: 40, output_tokens: 8 },
    },
  ]);
  ui.watchLease();
  assert.equal(runtime.viewOnly, true);
  assert.equal(app.state.usage.input_tokens, beforeIn + 40);
  assert.equal(app.state.usage.output_tokens, beforeOut + 8);
  ui.watchLease();
  assert.equal(app.state.usage.input_tokens, beforeIn + 40);
});

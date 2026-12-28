import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRuntime } from '../src/runtime.js';
import { SessionApp } from '../src/tui/session_app.js';
import {
  defaultSettings,
  loadCredentials,
  loadSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { defaultPolicy } from '../src/approvals.js';
import { ScriptedModel } from '../src/testing.js';
import { createRequest, pollAnswer } from '../src/secret_prompt.js';
import { panelQuestion } from '../src/questions.js';
import { stripAnsi, stringWidth } from '../src/ink/string_width.js';
import {
  buildPalette,
  DEFAULT_DARK,
  DEFAULT_LIGHT,
  palette,
  setPalette,
} from '../src/ink/theme.js';
import { cardRows, dialogRows } from '../src/ink/components/dialog_card.js';
import { ApprovalCard } from '../src/ink/components/approval_card.js';
import { QuestionCard } from '../src/ink/components/question_card.js';
import {
  approvalBody,
  approvalPreview,
  approvalRequest,
} from '../src/tui/approval_preview.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from '../src/types.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

type Reply =
  Partial<ModelResponse> | ((request: ModelRequest) => Promise<ModelResponse>);
const calls = (id: string, ...toolCalls: ToolCall[]): Reply => ({
  message: { id, role: 'assistant', content: '', tool_calls: toolCalls },
});
const answer = (id: string, content: string): Reply => ({
  message: { id, role: 'assistant', content },
});
/** A SessionApp whose runtime asks through the app's own card hooks, driven by keys. */
function session(t: Parameters<typeof scratch>[0], replies: Reply[]) {
  const root = scratch(t);
  const settings = defaultSettings();
  const app = new SessionApp(root, root, settings);
  const ui = app as any;
  let rendered: string[] = [];
  ui.screen.render = (rows: string[]) => {
    rendered = rows;
  };
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: root,
      home: root,
      settings,
      model,
      ...ui.cardHooks(),
    }),
  );
  app.runtime = runtime;
  cleanup(t, () => runtime.close());
  cleanup(t, () => {
    ui.interactions.close();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
  });
  let shown = 0;
  const showCard = ui.showCard.bind(ui);
  ui.showCard = (...args: unknown[]) => {
    shown++;
    return showCard(...args);
  };
  const key = (name: string): void =>
    ui.handle({
      type: 'key',
      key: name,
      char: Array.from(name).length === 1 ? name : '',
    });
  const type = (text: string): void => {
    for (const char of text) key(char);
  };
  const screen = (): string => {
    ui.repaint();
    return rendered.map(stripAnsi).join('\n');
  };
  // the card as a tall terminal shows it, so nothing in the body is cut
  const card = (): string =>
    dialogRows(app.state.dialog!, 100, 80).map(stripAnsi).join('\n');
  const toolResult = (request: number, id: string): Message =>
    model.requests[request]!.messages.find(
      (message) => message.role === 'tool' && message.tool_call_id === id,
    )!;
  return {
    root,
    app,
    runtime,
    model,
    key,
    type,
    screen,
    card,
    toolResult,
    shown: () => shown,
  };
}

test('an approval card shows the change as a diff instead of JSON, swallows stray letters, and Reject and explain sends the reason to the model', async (t) => {
  const s = session(t, [
    calls('a1', {
      id: 'edit',
      name: 'edit_file',
      args: { file_path: 'notes.txt', old_string: 'two', new_string: 'TWO' },
    }),
    answer('a2', 'understood'),
  ]);
  writeFileSync(join(s.root, 'notes.txt'), 'one\ntwo\nthree\n');
  const run = s.runtime.harness.run('change it');
  await until(() => Boolean(s.app.state.dialog));
  const card = s.card();
  assert.match(card, /● Edit needs your permission/);
  assert.match(card, /│ {3}notes\.txt/);
  assert.match(card, /│ {3}\+1 -1/);
  assert.match(card, /@@ -1,3 \+1,3 @@/);
  assert.match(card, / {3}1 {2}one/);
  assert.match(card, /- {2}2 {2}two/);
  assert.match(card, /\+ {2}2 {2}TWO/);
  assert.match(card, /changes files in the workspace/);
  assert.match(card, /1 Allow once/);
  assert.match(
    card,
    /2 Allow file changes inside the workspace for this session/,
  );
  assert.match(card, /3 Reject and explain/);
  assert.ok(!card.includes('old_string'), card);
  assert.ok(!card.includes('{"'), card);
  // letters meant for the draft do not answer the card
  s.type('xqz');
  assert.ok(s.app.state.dialog);
  assert.equal(s.app.state.dialog.input, undefined);
  // the reason row. esc returns to the options and keeps the draft.
  s.key('3');
  assert.equal(s.app.state.dialog!.input, '');
  assert.match(s.card(), /empty enter rejects · esc returns/);
  s.type('y');
  assert.equal(s.app.state.dialog!.input, 'y');
  assert.ok(s.app.state.dialog, 'y in the reason row does not approve');
  s.key('backspace');
  s.type('wrong');
  s.key('escape');
  assert.ok(s.app.state.dialog);
  assert.equal(s.app.state.dialog.input, undefined);
  assert.equal(s.app.state.draft, 'wrong');
  assert.equal(s.app.state.dialog!.focus, 2);
  const painted = dialogRows(s.app.state.dialog!, 100, 80);
  const explain = painted.find((row) =>
    stripAnsi(row).includes('Reject and explain'),
  );
  const once = painted.find((row) => stripAnsi(row).includes('Allow once'));
  assert.ok(explain);
  assert.ok(once);
  assert.ok(explain!.includes(palette().sel_bg.slice(2, -1)));
  assert.equal(once!.includes(palette().sel_bg.slice(2, -1)), false);
  s.key('down');
  assert.equal(s.app.state.dialog!.focus, 0);
  s.key('j');
  assert.equal(s.app.state.dialog!.focus, 1);
  s.key('k');
  s.key('up');
  assert.equal(s.app.state.dialog!.focus, 2);
  s.key('enter');
  assert.equal(s.app.state.dialog!.input, 'wrong');
  for (let i = 0; i < 'wrong'.length; i++) s.key('backspace');
  assert.equal(s.app.state.dialog!.input, '');
  s.type('use sedd');
  s.key('backspace');
  (s.app as any).handle({ type: 'paste', text: ' instead' });
  assert.match(s.screen(), /› use sed instead▏/);
  s.key('enter');
  await run;
  assert.equal(s.app.state.dialog, undefined);
  assert.equal(
    readFileSync(join(s.root, 'notes.txt'), 'utf8'),
    'one\ntwo\nthree\n',
  );
  const result = s.toolResult(1, 'edit');
  assert.equal(result.status, 'error');
  assert.equal(
    result.content,
    'The user rejected this tool call. The user said: use sed instead',
  );
});

test('reject and explain runs a slash command, keeps the draft on esc, and an empty enter rejects', async (t) => {
  const s = session(t, [
    calls('a1', {
      id: 'w1',
      name: 'write_file',
      args: { file_path: 'kept.txt', content: 'no\n' },
    }),
    answer('a2', 'left it'),
  ]);
  const run = s.runtime.harness.run('write it');
  await until(() => Boolean(s.app.state.dialog));
  s.key('3');
  assert.equal(s.app.state.dialog!.input, '');
  s.type('/hel');
  assert.match(s.screen(), /\/help/);
  assert.equal(s.app.state.dialog!.focus, 2);
  s.key('down');
  assert.equal(s.app.state.dialog!.focus, 2, 'arrows edit the row');
  s.key('escape');
  assert.equal(s.app.state.dialog!.input, undefined);
  assert.match(s.card(), /1 Allow once/);
  assert.equal(s.app.state.draft, '/hel');
  assert.equal(s.model.requests.length, 1);
  s.key('enter');
  assert.equal(s.app.state.dialog!.input, '/hel');
  s.type('p');
  s.key('enter');
  await until(
    () =>
      s.app.state.notices.some((line) =>
        line.includes('Available commands:'),
      ) && Boolean(s.app.state.dialog),
  );
  assert.equal(existsSync(join(s.root, 'kept.txt')), false);
  assert.equal(s.model.requests.length, 1);
  assert.equal(s.app.state.dialog!.input, '');
  s.key('enter');
  await run;
  assert.equal(
    s.toolResult(1, 'w1').content,
    'The user rejected this tool call.',
  );
});

test('approval keys: a allows the kind of call for the session, esc and an empty reason reject plainly, and ctrl+c stops the turn instead of answering', async (t) => {
  const s = session(t, [
    calls(
      'a1',
      {
        id: 'w1',
        name: 'write_file',
        args: { file_path: 'a.txt', content: 'A\n' },
      },
      {
        id: 'w2',
        name: 'write_file',
        args: { file_path: 'b.txt', content: 'B\n' },
      },
    ),
    calls('a2', {
      id: 'x1',
      name: 'execute',
      args: { command: 'echo hi > out.txt' },
    }),
    calls('a3', {
      id: 'x2',
      name: 'execute',
      args: { command: 'echo again > out.txt' },
    }),
    calls('a4', {
      id: 'x3',
      name: 'execute',
      args: { command: 'echo last > out.txt' },
    }),
    answer('a5', 'stopped there'),
  ]);
  const run = s.runtime.harness.run('write two files');
  await until(() => Boolean(s.app.state.dialog));
  const card = s.card();
  assert.match(card, /Write needs your permission/);
  assert.match(card, /a\.txt/);
  assert.match(card, /new file, 1 line/);
  assert.match(card, /\+ {2}1 {2}A/);
  s.key('a');
  // the second write is covered by the rule: no second card
  await until(() => Boolean(s.app.state.dialog));
  assert.equal(s.shown(), 2);
  assert.equal(readFileSync(join(s.root, 'a.txt'), 'utf8'), 'A\n');
  assert.equal(readFileSync(join(s.root, 'b.txt'), 'utf8'), 'B\n');
  assert.deepEqual(
    s.runtime.policy.store.rules(s.runtime.session.id).map((rule) => rule.tool),
    ['write_file'],
  );
  // the command card: the command itself, and its own options
  const command = s.card();
  assert.match(command, /Bash needs your permission/);
  assert.match(command, /│ {3}\$ echo hi > out\.txt/);
  assert.match(command, /Allow this exact command for this session/);
  s.key('escape');
  await until(() => s.model.requests.length === 3 && !!s.app.state.dialog);
  assert.equal(existsSync(join(s.root, 'out.txt')), false);
  assert.equal(
    s.toolResult(2, 'x1').content,
    'The user rejected this tool call.',
  );
  // the reason row left empty: a plain rejection
  s.key(String(s.app.state.dialog!.options.length));
  assert.equal(s.app.state.dialog!.input, '');
  s.type('   ');
  s.key('enter');
  await until(() => s.model.requests.length === 4 && !!s.app.state.dialog);
  assert.equal(
    s.toolResult(3, 'x2').content,
    'The user rejected this tool call.',
  );
  // ctrl+c on a card stops the turn: no answer, no further request
  s.key('ctrl+c');
  await assert.rejects(run, /Interrupted/);
  assert.equal(s.app.state.dialog, undefined);
  assert.equal(s.model.requests.length, 4);
  assert.equal(existsSync(join(s.root, 'out.txt')), false);
});

test("a background agent's card is titled with the job, ctrl+c leaves it up, and the reason reaches that agent", async (t) => {
  // one model for the session and its subagent: each request is answered by whose it is
  const route = async (request: ModelRequest): Promise<ModelResponse> => {
    const user = request.messages.find(
      (message) => message.role === 'user' && !message.internal,
    )!.content;
    const replied = request.messages.some((message) => message.role === 'tool');
    const child = user === 'tidy up';
    const call: ToolCall = child
      ? {
          id: 'child-write',
          name: 'write_file',
          args: { file_path: 'c.txt', content: 'C\n' },
        }
      : {
          id: 'task',
          name: 'task',
          args: {
            description: 'tidy up',
            subagent_type: 'general-purpose',
            background: true,
          },
        };
    const message: Message = replied
      ? {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: child ? 'left it' : 'started',
        }
      : {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '',
          tool_calls: [call],
        };
    return { message, usage: emptyUsage() };
  };
  const s = session(
    t,
    Array.from({ length: 6 }, () => route),
  );
  assert.equal((await s.runtime.harness.run('start')).answer, 'started');
  await until(() => Boolean(s.app.state.dialog));
  assert.match(
    s.app.state.dialog!.title,
    /^j\d+ general-purpose · Write needs your permission$/,
  );
  // ctrl+c does not answer a background agent's card
  s.key('ctrl+c');
  assert.ok(s.app.state.dialog);
  s.key(String(s.app.state.dialog!.options.length));
  s.type('not now');
  s.key('enter');
  await until(() =>
    s.runtime.jobs.list().every((job) => job.status !== 'running'),
  );
  const child = s.model.requests.find((request) =>
    request.messages.some(
      (message) =>
        message.role === 'tool' && message.tool_call_id === 'child-write',
    ),
  )!;
  assert.equal(
    child.messages.find((message) => message.tool_call_id === 'child-write')!
      .content,
    'The user rejected this tool call. The user said: not now',
  );
  assert.equal(existsSync(join(s.root, 'c.txt')), false);
});

test('a card waits until typing has paused for a second, keys typed meanwhile stay in the draft, and the draft and its cursor come back after the card', async (t) => {
  const s = session(t, [
    calls('a1', {
      id: 'w1',
      name: 'write_file',
      args: { file_path: 'x.txt', content: 'X\n' },
    }),
    answer('a2', 'written'),
  ]);
  s.type('hello');
  s.key('left');
  s.key('left');
  let waiting = false;
  s.runtime.bus.subscribe((event) => {
    if (event.kind === 'tool_waiting') waiting = true;
  });
  const run = s.runtime.harness.run('write it');
  // Typing goes on until the call waits, however long the model takes to ask: a pause of a
  // second before it would rightly show the card at once
  while (!waiting) {
    s.key('right');
    s.key('left');
    await delay(20);
  }
  assert.equal(s.app.state.dialog, undefined);
  // keys that would answer the card are still typing for the draft
  s.type('n');
  await delay(200);
  assert.equal(s.app.state.dialog, undefined);
  const last = Date.now();
  s.type('y');
  assert.equal(s.app.state.draft, 'helnylo');
  assert.match(s.screen(), /› helny▏lo/);
  await until(() => Boolean(s.app.state.dialog), { timeout: 3000 });
  assert.ok(Date.now() - last >= 950, `${Date.now() - last}ms`);
  // the card has the frame; the draft is set aside, not lost
  assert.equal(s.app.state.draft, '');
  assert.doesNotMatch(s.screen(), /helnylo|helny▏lo/);
  s.key('y');
  await run;
  assert.equal(readFileSync(join(s.root, 'x.txt'), 'utf8'), 'X\n');
  assert.equal(s.app.state.draft, 'helnylo');
  assert.equal(s.app.state.draftCursor, 5);
  assert.match(s.screen(), /› helny▏lo/);
});

test('several questions share one card, and esc asks before it drops a choice or the answers', async (t) => {
  const s = session(t, [
    calls('a1', {
      id: 'q1',
      name: 'question',
      args: {
        questions: [
          {
            question: 'Which database?',
            header: 'storage',
            options: ['postgres', { label: 'sqlite', description: 'one file' }],
          },
          {
            question: 'Which tests?',
            options: ['unit', 'e2e'],
            multiple: true,
          },
        ],
      },
    }),
    answer('a2', 'sqlite with unit and e2e'),
    calls('a3', {
      id: 'q2',
      name: 'question',
      args: {
        questions: [
          { question: 'Deploy now?', options: ['yes', 'no'] },
          { question: 'Where?', options: ['eu', 'us'] },
        ],
      },
    }),
    answer('a4', 'not deploying'),
  ]);
  const first = s.runtime.harness.run('plan it');
  await until(() => Boolean(s.app.state.dialog));
  let card = s.card();
  assert.match(card, /The model has a question · 1\/2/);
  assert.match(card, /Which database\?/);
  assert.match(card, /storage/);
  assert.match(card, /2 sqlite — one file/);
  assert.match(card, /o Type your own/);
  s.key('down');
  s.key('escape');
  assert.ok(s.app.state.dialog, 'esc warned instead of cancelling');
  assert.match(s.card(), /Not chosen yet\. Press enter to choose/);
  s.key('enter');
  card = s.card();
  assert.match(card, /The model has a question · 2\/2/);
  assert.match(card, /Which tests\?/);
  assert.match(card, /1 \[ \] unit/);
  s.key(' ');
  s.key('down');
  s.key(' ');
  assert.match(s.card(), /1 \[x\] unit[\s\S]*2 \[x\] e2e/);
  // back to the first question and forward again keeps the answers
  s.key('left');
  assert.match(s.card(), /1\/2/);
  s.key('tab');
  s.key('enter');
  await first;
  const answered = s.toolResult(1, 'q1').content;
  assert.deepEqual(JSON.parse(answered.slice(answered.indexOf('\n') + 1)), [
    { question: 'Which database?', answer: ['sqlite'] },
    { question: 'Which tests?', answer: ['unit', 'e2e'] },
  ]);
  const second = s.runtime.harness.run('deploy?');
  await until(() => Boolean(s.app.state.dialog));
  s.key('1');
  assert.match(s.card(), /2\/2/);
  s.key('escape');
  assert.match(s.card(), /1 answered\. Press esc again to drop them all\./);
  s.key('escape');
  await second;
  assert.match(
    s.toolResult(3, 'q2').content,
    /^The user closed the question panel without answering\./,
  );
});

test("a question of Circle's own that lists what the answer decides is shown whole, however long", () => {
  const card = new QuestionCard([
    {
      ...panelQuestion({
        question: Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join(
          '\n',
        ),
        options: ['read them', 'leave them out'],
        custom: false,
      }),
      whole: true,
    },
  ]);
  const text = dialogRows(card.state(), 80, 40).map(stripAnsi).join('\n');
  for (let line = 1; line <= 9; line++)
    assert.match(text, new RegExp(`line ${line}\\b`));
  assert.doesNotMatch(text, /ctrl\+o/);
});

test('a typed answer is one more entry, an empty one is refused, and a long question folds behind ctrl+o', () => {
  const card = new QuestionCard([
    panelQuestion({
      question: Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join('\n'),
      options: ['a', 'b'],
      multiple: true,
    }),
  ]);
  let text = dialogRows(card.state(), 80, 40).map(stripAnsi).join('\n');
  assert.match(text, /line 4\s*│[\s\S]*… \+4 lines · ctrl\+o[\s\S]*line 9/);
  assert.doesNotMatch(text, /line 5/);
  card.handle('ctrl+o', '');
  assert.match(
    dialogRows(card.state(), 80, 40).map(stripAnsi).join('\n'),
    /line 5/,
  );
  card.handle('1', '1');
  card.handle('o', 'o');
  assert.equal(card.input, '');
  assert.equal(card.handle('enter', ''), undefined);
  text = dialogRows(card.state(), 80, 40).map(stripAnsi).join('\n');
  assert.match(text, /An answer can't be empty/);
  card.paste('my own\nchoice');
  assert.deepEqual(card.handle('enter', ''), {
    answer: [['a', 'my own choice']],
  });
});

test('a secret is typed masked and capped, an empty one is refused, and the draft comes back', async (t) => {
  const s = session(t, []);
  const request = createRequest(s.root, {
    question: 'device password',
    key: 'DEVICE_PASSWORD',
    target_file: join(s.root, 'device.env'),
  });
  const value = pollAnswer(
    s.root,
    request.id,
    new AbortController().signal,
    10000,
  );
  s.type('draft');
  s.key('alt+k');
  await until(() => Boolean(s.app.state.dialog));
  assert.deepEqual(s.app.state.dialog!.options, ['enter secret', 'cancel']);
  s.key('enter');
  await until(() => s.app.state.dialog?.masked === true);
  s.key('enter');
  assert.ok(s.app.state.dialog, 'an empty secret is refused');
  assert.match(s.card(), /A secret can't be empty\./);
  s.type('pw-1');
  const screen = s.screen();
  assert.match(screen, /› ••••▏/);
  assert.ok(!screen.includes('pw-1'));
  (s.app as any).handle({ type: 'paste', text: 'x'.repeat(600) });
  s.key('enter');
  const collected = await value;
  assert.equal(collected.length, 512);
  assert.ok(collected.startsWith('pw-1x'));
  await until(() => !s.app.state.dialog);
  assert.equal(s.app.state.draft, 'draft');
});

test('a waiting card wraps a long line once, not on every beat and key, and keeps nothing of it once it is answered', async (t) => {
  const original = palette();
  t.after(() => setPalette(original));
  const line =
    '{' +
    Array.from({ length: 1500 }, (_, i) => `"key_${i}":"第 ${i} 项"`).join(
      ', ',
    ) +
    '}';
  const s = session(t, [
    calls('a1', {
      id: 'write',
      name: 'write_file',
      args: { file_path: 'one.json', content: line },
    }),
    answer('a2', 'understood'),
  ]);
  const run = s.runtime.harness.run('write it');
  await until(() => Boolean(s.app.state.dialog));
  s.screen();
  let laidOut = 0;
  const segment = Intl.Segmenter.prototype.segment;
  t.mock.method(
    Intl.Segmenter.prototype,
    'segment',
    function (this: Intl.Segmenter, text: string) {
      laidOut += text.length;
      return segment.call(this, text);
    },
  );
  const first = s.screen();
  assert.match(first, /"key_0":"第 0 项"/);
  assert.match(first, /… \+\d+ lines/);
  for (const name of ['down', 'down', 'enter']) s.key(name);
  s.type('not this file');
  assert.match(s.screen(), /› not this file▏/);
  assert.ok(laidOut < line.length / 2, `${laidOut} characters laid out`);
  // What is kept is the text by its width: another width, palette or text is drawn as it is.
  const dialog = s.app.state.dialog!;
  for (const colours of [
    buildPalette(...DEFAULT_DARK),
    buildPalette(...DEFAULT_LIGHT),
  ]) {
    setPalette(colours);
    const kept = dialogRows(dialog, 100, 400);
    for (const row of dialogRows(dialog, 61, 400))
      assert.equal(stringWidth(row), 61);
    assert.deepEqual(dialogRows(dialog, 100, 400), kept);
    assert.ok(kept[4]!.includes(colours.write_bg.slice(2, -1)));
    const text = kept.map((row) => stripAnsi(row).slice(1, -1).trim()).join('');
    assert.ok(text.replaceAll(' ', '').includes('"key_1499":"第1499项"}'));
  }
  const said = (text: string) =>
    cardRows({ ...dialog, lines: [{ text }] }, 60)
      .map(stripAnsi)
      .join('\n');
  assert.match(said('token abc-123'), /token abc-123/);
  assert.match(said('token API_KEY'), /token API_KEY/);
  assert.doesNotMatch(said('token API_KEY'), /abc-123/);
  dialogRows(dialog, 100, 40);
  s.key('enter');
  await run;
  assert.equal(s.app.state.dialog, undefined);
  s.screen();
  laidOut = 0;
  dialogRows(dialog, 100, 40);
  assert.ok(laidOut >= line.length, 'the answered card was forgotten');
});

test('a card of many lines colours only the rows it shows', (t) => {
  const original = palette();
  t.after(() => setPalette(original));
  // Every row that is coloured reads the reset code
  let resets = 0;
  setPalette({
    ...original,
    get reset() {
      resets++;
      return original.reset;
    },
  });
  const body = Array.from({ length: 2000 }, (_, i) => `row ${i}`).join('\n');
  const rows = cardRows(
    { title: 'write_file', body, options: ['yes', 'no'], focus: 0 },
    60,
    20,
  ).map((row) => stripAnsi(row).trim());
  assert.equal(rows.length, 20);
  assert.ok(rows.includes('row 14'));
  assert.ok(rows.includes('… +1985 lines'));
  assert.ok(resets < 100, `the reset code was read ${resets} times`);
});

test('cards keep their width on dark and light palettes, wrap a command at spaces, tint the asking tool, and keep the options on a short screen', (t) => {
  const original = palette();
  t.after(() => setPalette(original));
  const root = scratch(t);
  const policy = defaultPolicy(root, root);
  const command =
    'python3 -m pytest tests/test_payments.py -k "refund and not slow" --maxfail=1 && echo finished every step';
  const call = { id: 'c', name: 'execute', args: { command } };
  for (const colours of [
    buildPalette(...DEFAULT_DARK),
    buildPalette(...DEFAULT_LIGHT),
  ]) {
    setPalette(colours);
    const card = new ApprovalCard(
      approvalRequest(call, policy.review('execute', { command })),
    );
    const rows = dialogRows(card.state(), 48, 40);
    for (const row of rows) assert.equal(stringWidth(row), 48, row);
    const plain = rows.map((row) => stripAnsi(row).slice(1, -1));
    const blank = plain.findIndex((row, index) => index > 1 && !row.trim());
    const body = plain.slice(2, blank).map((row) => row.trim());
    assert.equal(
      body.slice(0, body.indexOf('runs a shell command')).join(' '),
      '$ ' + command,
    );
    // title and body carry the tint of a command, the focused option the selection colour
    const tint = colours.write_bg.slice(2, -1);
    assert.ok(rows[1]!.includes(tint) && rows[2]!.includes(tint));
    assert.ok(rows[blank + 1]!.includes(colours.sel_bg.slice(2, -1)));
    assert.ok(!rows[blank + 2]!.includes(colours.sel_bg.slice(2, -1)));
    // a short screen cuts the body and says how much; the title and options stay
    const short = dialogRows(
      new ApprovalCard(
        approvalRequest(
          {
            id: 'w',
            name: 'write_file',
            args: {
              file_path: 'big.txt',
              content: Array.from({ length: 30 }, (_, i) => `row ${i}`).join(
                '\n',
              ),
            },
          },
          policy.review('write_file', { file_path: 'big.txt' }),
          (path) => join(root, path),
        ),
      ).state(),
      48,
      10,
    ).map(stripAnsi);
    assert.equal(short.length, 10);
    assert.match(short[1]!, /Write needs your permission/);
    assert.match(short.join('\n'), /… \+\d+ lines/);
    assert.match(short.join('\n'), /Reject and explain/);
  }
});

test('approval previews: a patch names its files, an edit the file cannot confirm shows the replacement, and long changes stop at 40 rows', (t) => {
  const root = scratch(t);
  const resolve = (path: string): string => join(root, path);
  const patch =
    '*** Begin Patch\n*** Add File: a.txt\n+hello\n*** Update File: b.txt\n@@\n-old\n+new\n*** End Patch';
  assert.equal(
    approvalBody('apply_patch', { patchText: patch }),
    'a.txt, b.txt',
  );
  const patchRows = approvalPreview('apply_patch', { patchText: patch });
  assert.deepEqual(patchRows[0], { text: '+2 -1' });
  assert.deepEqual(
    patchRows.filter((row) => row.tone).map((row) => [row.tone, row.text]),
    [
      ['added', '+hello'],
      ['removed', '-old'],
      ['added', '+new'],
    ],
  );
  assert.deepEqual(
    approvalPreview(
      'edit_file',
      { file_path: 'missing.txt', old_string: 'a\nb\n', new_string: 'a\nc\n' },
      resolve,
    ).map((row) => row.text),
    ['+1 -1', '@@ replacement @@', ' a', '-b', '+c'],
  );
  writeFileSync(
    join(root, 'long.txt'),
    Array.from({ length: 60 }, (_, i) => `old ${i}\n`).join(''),
  );
  const long = approvalPreview(
    'write_file',
    {
      file_path: 'long.txt',
      content: Array.from({ length: 60 }, (_, i) => `new ${i}\n`).join(''),
    },
    resolve,
  );
  assert.equal(long[0]!.text, '+60 -60');
  assert.equal(long.length, 42);
  assert.equal(long.at(-1)!.text, '… +81 more lines');
  assert.match(
    approvalBody('execute', { command: 'npm test', background: true }),
    /^\$ npm test\nruns in the background as a job$/,
  );
  assert.equal(
    approvalBody('webfetch', { url: 'https://example.com', limit: 3 }),
    'url="https://example.com"\nlimit=3',
  );
  const cut = approvalBody('files_get_document', { file: 'x'.repeat(900) });
  assert.match(cut, /^file="x+… \(\d+ more characters\)$/);
  assert.ok(cut.length < 900);
  const title =
    'files_save_artifact needs your permission and the rest of this long title stays visible';
  const wrapped = cardRows(
    { title, body: '', options: ['Allow once'], focus: 0 },
    36,
  )
    .map(stripAnsi)
    .join('\n');
  assert.match(wrapped.replace(/\s+/g, ' '), new RegExp(title));
  assert.equal(wrapped.includes('…'), false);
  const command = 'BEGIN ' + 'x'.repeat(800) + ' ENDMARK';
  const crowded = dialogRows(
    new ApprovalCard(
      approvalRequest(
        { id: 'long', name: 'execute', args: { command } },
        defaultPolicy(root, root).review('execute', { command }),
      ),
    ).state(),
    40,
    12,
  )
    .map(stripAnsi)
    .join('\n');
  assert.match(crowded, /BEGIN/);
  assert.match(crowded, /ENDMARK/);
  assert.match(crowded, /… \+\d+ lines/);
});

test('a background agent asks while the turn that started it is still running', async (t) => {
  let app: SessionApp | undefined;
  let shownDuringTurn = false;
  let busyWhenShown = false;
  const route = async (request: ModelRequest): Promise<ModelResponse> => {
    const user = request.messages.find(
      (message) => message.role === 'user' && !message.internal,
    )!.content;
    const replied = request.messages.some((message) => message.role === 'tool');
    if (user === 'tidy up')
      return {
        message: replied
          ? { id: crypto.randomUUID(), role: 'assistant', content: 'done' }
          : {
              id: crypto.randomUUID(),
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'child-write',
                  name: 'write_file',
                  args: { file_path: 'c.txt', content: 'C\n' },
                },
              ],
            },
        usage: emptyUsage(),
      };
    if (!replied)
      return {
        message: {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'task',
              name: 'task',
              args: {
                description: 'tidy up',
                subagent_type: 'general-purpose',
                background: true,
              },
            },
          ],
        },
        usage: emptyUsage(),
      };
    // the turn is still running: the subagent's card must not wait for it to end
    await until(() => Boolean(app?.state.dialog));
    busyWhenShown = Boolean(app?.runtime?.harness.busy);
    shownDuringTurn = true;
    return {
      message: {
        id: crypto.randomUUID(),
        role: 'assistant',
        content: 'started',
      },
      usage: emptyUsage(),
    };
  };
  const s = session(
    t,
    Array.from({ length: 6 }, () => route),
  );
  app = s.app;
  const run = s.runtime.harness.run('start');
  await until(() => shownDuringTurn);
  assert.equal(busyWhenShown, true);
  assert.match(s.app.state.dialog!.title, /^j\d+ general-purpose · /);
  s.key('y');
  assert.equal((await run).answer, 'started');
  await until(() =>
    s.runtime.jobs.list().every((job) => job.status !== 'running'),
  );
  assert.equal(readFileSync(join(s.root, 'c.txt'), 'utf8'), 'C\n');
});

test('a folded paste in the draft survives a card and reaches the model whole', async (t) => {
  const s = session(t, [
    calls('a1', {
      id: 'w1',
      name: 'write_file',
      args: { file_path: 'x.txt', content: 'X\n' },
    }),
    answer('a2', 'written'),
    answer('a3', 'read it'),
  ]);
  const pasted = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
  (s.app as any).handle({ type: 'paste', text: pasted });
  assert.equal(s.app.state.draft, '[Pasted text #1 +11 lines]');
  const run = s.runtime.harness.run('write it');
  await until(() => Boolean(s.app.state.dialog), { timeout: 3000 });
  assert.equal(s.app.state.draft, '');
  s.key('y');
  await run;
  assert.equal(s.app.state.draft, '[Pasted text #1 +11 lines]');
  s.key('enter');
  await until(() => s.model.requests.length === 3);
  const sent = s.model.requests[2]!.messages.at(-1)!;
  assert.equal(sent.role, 'user');
  assert.equal(sent.content, pasted);
});

// Setup in the frame, with an endpoint of the test's own: the frames it drew and its keys.
async function setupScreen(
  t: Parameters<typeof scratch>[0],
  answer: (url: string, key: string) => [number, unknown],
) {
  const seen: string[] = [];
  const server = createServer(async (request, response) => {
    for await (const _chunk of request);
    seen.push(`${request.url} ${request.headers.authorization ?? ''}`);
    const [status, body] = answer(
      request.url ?? '',
      String(request.headers.authorization ?? ''),
    );
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  });
  await new Promise<void>((ready) =>
    server.listen(0, '127.0.0.1', () => ready()),
  );
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const home = scratch(t);
  const root = scratch(t);
  const original = palette();
  t.after(() => setPalette(original));
  const start = (): {
    app: SessionApp;
    done: Promise<boolean>;
    key: (name: string) => void;
    type: (text: string) => void;
    card: (width?: number) => string[];
  } => {
    const app = new SessionApp(
      root,
      home,
      trustFolder(defaultSettings(), root),
    );
    const ui = app as any;
    ui.screen.render = () => {};
    cleanup(t, () => {
      if (ui.flashTimer) clearTimeout(ui.flashTimer);
      ui.input.close();
    });
    const key = (name: string): void =>
      ui.handle({
        type: 'key',
        key: name,
        char: Array.from(name).length === 1 ? name : '',
      });
    const done = app.initialize(true);
    assert.equal(app.state.dialog?.title, 'which provider?');
    key('enter'); // explicit custom endpoint
    return {
      app,
      done,
      key,
      type: (text) => {
        for (const char of text) key(char);
      },
      card: (width = 80) => dialogRows(app.state.dialog!, width, 40),
    };
  };
  return { base, home, root, seen, start };
}

test('setup keeps the saved URL and key on an empty enter and lists the models to search, with use "…" for one not listed', async (t) => {
  const models = Array.from({ length: 10 }, (_, i) => `model-0${i}`);
  const { base, home, root, seen, start } = await setupScreen(t, (url) =>
    url === '/v1/models'
      ? [200, { data: models.map((id) => ({ id })) }]
      : [404, { error: 'not here' }],
  );
  const saved = defaultSettings();
  saved.initialized = true;
  saved.auth.base_url = base;
  saved.auth.model = 'old-model';
  // the folder trusted already: setup is the only question
  saveSettings(trustFolder(saved, root), home);
  saveCredentials({ api_key: 'saved-key' }, home);
  const { app, done, key, type, card } = start();
  for (const colours of [
    buildPalette(...DEFAULT_DARK),
    buildPalette(...DEFAULT_LIGHT),
  ]) {
    setPalette(colours);
    await until(() => app.state.dialog !== undefined);
    const rows = card();
    const plain = rows.map((row) => stripAnsi(row).slice(1, -1).trimEnd());
    assert.equal(plain[1], " ● What is the API's base URL?");
    assert.equal(
      plain[2],
      '   An OpenAI-style or Anthropic-style API, such as https://api.openai.com/v1',
    );
    // Empty, with what an empty enter does in the input row, dim
    assert.equal(plain.at(-2), ` › ▏enter keeps ${base}`);
    assert.ok(rows.at(-2)!.includes(colours.dim + `enter keeps ${base}`));
    for (const row of rows) assert.equal(stringWidth(row), 80);
  }
  key('enter');
  assert.equal(app.state.dialog?.title, 'What is the API key?');
  let plain = card(200).map((row) => stripAnsi(row).slice(1, -1).trimEnd());
  assert.equal(plain[2], `   for ${base}`);
  assert.equal(
    plain[3],
    `   Saved in ${join(home, 'credentials.json').replace(homedir(), '~')}, readable only by you.`,
  );
  assert.equal(plain.at(-2), ' › ▏enter keeps the saved key');
  type('ab');
  assert.equal(stripAnsi(card().at(-2)!).slice(1, -1).trimEnd(), ' › ••▏');
  key('backspace');
  key('backspace');
  key('enter');
  // The saved key went to the endpoint, which lists its models under /v1 only
  await until(() => app.state.dialog?.title === 'Which model?');
  assert.ok(seen.includes('/v1/models Bearer saved-key'), seen.join('\n'));
  plain = card().map((row) => stripAnsi(row).slice(1, -1).trimEnd());
  assert.equal(plain[2], '   10 models at 127.0.0.1');
  // A list without a key column: eight rows, where the mark is, then the search
  assert.deepEqual(
    plain.slice(4, 12),
    models.slice(0, 8).map((m) => `   ${m}`),
  );
  assert.equal(plain[12], '   (1/10)');
  assert.equal(plain.at(-2), ' › ▏type to search');
  assert.ok(card()[4]!.includes(palette().sel_bg.slice(2, -1)));
  assert.ok(!card()[5]!.includes(palette().sel_bg.slice(2, -1)));
  key('down');
  key('up');
  key('up');
  assert.match(stripAnsi(card().join('\n')), /\(10\/10\)/);
  // Typing searches; an id the endpoint does not list is one more row
  type('07');
  plain = card().map((row) => stripAnsi(row).slice(1, -1).trimEnd());
  assert.deepEqual(plain.slice(4, 6), [
    '   model-07',
    '   use "07"   not listed',
  ]);
  key('ctrl+u');
  type('custom-x');
  assert.deepEqual(app.state.dialog!.options, ['use "custom-x"']);
  // Nothing is saved before a model is chosen
  assert.equal(loadSettings(home).auth.model, 'old-model');
  key('enter');
  assert.equal(await done, true);
  const settings = loadSettings(home);
  assert.equal(settings.auth.base_url, `${base}/v1`);
  assert.equal(settings.auth.model, 'custom-x');
  assert.equal(settings.auth.protocol, 'openai');
  assert.equal(loadCredentials(home).api_key, 'saved-key');
  assert.equal(app.settings.auth.model, 'custom-x');
});

test('setup says what is wrong and asks again; an endpoint that cannot list its models gets the kind of API and a typed id; esc leaves', async (t) => {
  const { base, home, start } = await setupScreen(t, () => [
    401,
    { error: 'no' },
  ]);
  const { app, done, key, type, card } = start();
  const body = (): string[] =>
    card(200).map((row) => stripAnsi(row).slice(1, -1).trimEnd());
  await until(() => app.state.dialog !== undefined);
  // Nothing saved: nothing to keep
  assert.equal(body().at(-2), ' › ▏');
  key('enter');
  assert.equal(body()[2], '   ✖ Enter a URL');
  assert.ok(card()[2]!.includes(palette().yellow + '✖ '));
  type('nonsense');
  key('enter');
  assert.equal(app.state.dialog?.title, "What is the API's base URL?");
  assert.equal(
    body()[2],
    '   ✖ Use an http(s) API base URL without credentials, query or fragment',
  );
  assert.equal(body().at(-2), ' › ▏');
  type(base + '/');
  key('enter');
  assert.equal(body()[2], `   for ${base}`);
  key('enter');
  assert.equal(body()[2], '   ✖ Enter a key');
  type('wrong-key');
  key('enter');
  await until(() => app.state.dialog?.title === 'Which kind of API is it?');
  assert.deepEqual(body().slice(2, 4), [
    '   ✖ Model discovery failed; protocol is unverified (http 401)',
    '   Pick the kind, then type the model id.',
  ]);
  assert.deepEqual(app.state.dialog!.options, [
    'OpenAI-style API',
    'Anthropic-style API',
    'OpenAI Responses API',
  ]);
  key('2');
  assert.equal(app.state.dialog?.title, 'Which model?');
  assert.equal(
    body()[2],
    '   Manual configuration (anthropic); model is unverified. Type the model id your endpoint uses.',
  );
  assert.equal(body().at(-2), ' › ▏model id');
  key('enter');
  assert.equal(body()[2], '   ✖ Enter a model id: the endpoint listed none');
  type('claude-x');
  assert.deepEqual(app.state.dialog!.options, ['use "claude-x"']);
  key('escape');
  assert.equal(await done, false);
  assert.equal(app.state.dialog, undefined);
  assert.ok(!existsSync(join(home, 'settings.json')));
  assert.ok(!existsSync(join(home, 'credentials.json')));
});

test('setup asks for the key of a new host instead of sending it the key saved for another', async (t) => {
  const { base, home, root, seen, start } = await setupScreen(t, (url, key) =>
    url === '/v1/models' && key === 'Bearer new-key'
      ? [200, { data: [{ id: 'fresh-model' }] }]
      : [404, { error: 'not here' }],
  );
  const saved = defaultSettings();
  saved.initialized = true;
  saved.auth.base_url = 'https://old-provider.example/v1';
  saved.auth.model = 'old-model';
  saveSettings(trustFolder(saved, root), home);
  saveCredentials({ api_key: 'saved-key' }, home);
  const { app, done, key, type, card } = start();
  const body = (): string[] =>
    card(200).map((row) => stripAnsi(row).slice(1, -1).trimEnd());
  await until(() => app.state.dialog !== undefined);
  type(base);
  key('enter');
  assert.equal(app.state.dialog?.title, 'What is the API key?');
  // The saved key is for another host: an empty enter does not keep it
  assert.equal(body().at(-2), ' › ▏');
  key('enter');
  assert.equal(app.state.dialog?.title, 'What is the API key?');
  assert.equal(body()[2], '   ✖ Enter the key for this endpoint');
  assert.equal(seen.length, 0, seen.join('\n'));
  type('new-key');
  key('enter');
  await until(() => app.state.dialog?.title === 'Which model?');
  assert.ok(seen.includes('/v1/models Bearer new-key'), seen.join('\n'));
  assert.ok(!seen.some((line) => line.includes('saved-key')), seen.join('\n'));
  key('enter');
  assert.equal(await done, true);
  assert.equal(loadSettings(home).auth.base_url, `${base}/v1`);
  assert.equal(loadSettings(home).auth.model, 'fresh-model');
  assert.equal(loadCredentials(home).api_key, 'new-key');
});

test("a hook's lines on the approval card each wrap inside the box", (t) => {
  const root = scratch(t);
  const policy = defaultPolicy(root, root);
  const call = {
    id: 'w',
    name: 'write_file',
    args: { file_path: 'notes/a.txt', content: 'x' },
    hook_reason: 'Keep notes in notes/.',
  };
  // Before, the policy's line and the hook's were one text with a newline inside a row of the box
  const rows = dialogRows(
    new ApprovalCard(
      approvalRequest(call, policy.review('write_file', call.args), (path) =>
        join(root, path),
      ),
    ).state(),
    48,
    40,
  );
  for (const row of rows) {
    assert.equal(stringWidth(row), 48, row);
    assert.ok(!row.includes('\n'), row);
  }
  const plain = rows.map((row) => stripAnsi(row).slice(1, -1).trim());
  assert.ok(plain.includes('hook · Keep notes in notes/.'));
});

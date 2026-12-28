import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { CheckpointStore, emptyContextState } from '../src/checkpoint_store.js';
import {
  mediaUnderWay,
  quotedMessages,
  summaryMessage,
} from '../src/compaction_message.js';
import { ContextManager } from '../src/context_middleware.js';
import { tokenLen } from '../src/middleware/tool_result_prune.js';
import { attachPrompt } from '../src/mentions.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, trustFolder } from '../src/settings.js';
import {
  emptyUsage,
  type ChatModel,
  type Message,
  type ModelRequest,
} from '../src/types.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

// What stands in a request for what a compaction replaced: the user's messages word for word,
// the summary, where the whole can be read, and that the work goes on. After it come the latest
// messages, and in the middle of a turn the last calls with their results whatever they take.

const SUMMARY =
  '## Goal\nread the files\n\n## Constraints\nnone\n\n## Decisions\nnone\n\n## Progress\nsome were read\n\n## Files & evidence\nnone\n\n## Open tasks\nthe rest\n\n## Current work\nreading';
const GO_ON = /Go on with the work from where it stopped/;
const user = (id: string, content: string, more: Partial<Message> = {}) =>
  ({ id, role: 'user', content, ...more }) as Message;
/** One step: a call and its result of about so many tokens. */
const step = (id: string, tokens: number): Message[] => [
  {
    id: 'call-' + id,
    role: 'assistant',
    content: '',
    tool_calls: [{ id, name: 'read_file', args: { path: id + '.txt' } }],
  },
  {
    id: 'result-' + id,
    role: 'tool',
    tool_call_id: id,
    name: 'read_file',
    status: 'success',
    content: `text of ${id} ` + 'word '.repeat(Math.ceil((tokens * 4) / 5)),
  },
];
/** A model with a window that answers every summary, and keeps what it was asked. */
function summarizer(
  contextWindow: number,
  before?: (request: ModelRequest, model: ChatModel) => void,
) {
  const asked: ModelRequest[] = [];
  const model: ChatModel = {
    model: 'summarizer',
    contextWindow,
    outputLimit: 4000,
    complete: async (request) => {
      asked.push(request);
      before?.(request, model);
      return {
        message: {
          id: crypto.randomUUID(),
          role: 'assistant',
          content: SUMMARY,
        },
        usage: emptyUsage(),
      };
    },
  };
  return { model, asked };
}
function stored(t: Parameters<typeof scratch>[0], messages: Message[]) {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create(root, 'test');
  // As a runtime does: the conversation is read while it is still empty
  store.messages(session.id);
  for (const message of messages) store.append(session.id, [message]);
  return {
    store,
    session,
    manager: new ContextManager(store, join(root, 'data')),
  };
}
const signal = new AbortController().signal;

test("the user's messages are quoted whole while there is room, the last and the first of them before the others", () => {
  const messages = [
    user('a', 'the first request'),
    user('i', 'a reminder', { internal: 'loop-guard' }),
    user('s', 'ls', {
      shell: { command: 'ls', output: '', exit_code: 0 } as never,
    }),
    { id: 'x', role: 'assistant', content: 'an answer' } as Message,
    user('b', 'second '.repeat(200)),
    user('c', 'third '.repeat(200)),
    user('d', 'the last request'),
  ];
  const whole = quotedMessages(messages, 10_000);
  assert.deepEqual(
    [...whole.matchAll(/<user_message>\n(.*)\n<\/user_message>/g)].map((m) =>
      m[1]!.slice(0, 12),
    ),
    ['the first re', 'second secon', 'third third ', 'the last req'],
  );
  assert.doesNotMatch(whole, /reminder|an answer|\bls\b|left out/);
  // No room for all: the latest of the middle ones, and a word on what is missing
  const some = quotedMessages(messages, 400);
  assert.match(some, /the first request/);
  assert.match(some, /third third/);
  assert.match(some, /the last request/);
  assert.match(some, /\[1 message left out here\]/);
  assert.doesNotMatch(some, /second/);
  assert.ok(tokenLen(some) <= 400 + 10, String(tokenLen(some)));
  assert.equal(quotedMessages(messages, 0), '');
  assert.equal(quotedMessages([messages[3]!], 1000), '');
});

test('the prompt of a goal or a loop is quoted while the work answers it, and what came with a message is named', () => {
  const goal = (id: string, review: string) =>
    user(id, `Work toward this goal: all green${review}`, { internal: 'goal' });
  const answer = {
    id: 'x',
    role: 'assistant',
    content: 'an answer',
  } as Message;
  const [call] = step('c', 1);
  // Its turn goes on, also after a word of the user
  const under = quotedMessages(
    [
      user('a', 'hello'),
      goal('g1', ''),
      answer,
      goal('g2', ' (reviewed)'),
      call!,
      user('b', 'the version too'),
      call!,
    ],
    1000,
  );
  assert.deepEqual(
    [...under.matchAll(/<user_message>\n(.*)\n<\/user_message>/g)].map(
      (match) => match[1],
    ),
    ['hello', 'Work toward this goal: all green (reviewed)', 'the version too'],
  );
  // An answer that a hook sent back to work does not end the turn
  assert.match(
    quotedMessages(
      [
        goal('g1', ''),
        call!,
        answer,
        user('h', 'not done yet', { internal: 'hook_notice' }),
        call!,
      ],
      1000,
    ),
    /all green/,
  );
  // Its turn has ended: the goal sends its prompt again with the next
  assert.equal(
    quotedMessages([goal('g1', ''), answer, user('b', 'now this')], 1000),
    '<user_message>\nnow this\n</user_message>',
  );
  const picture = {
    kind: 'image' as const,
    mime_type: 'image/png' as const,
    filename: 'page.png',
    data: 'AAAA',
    sha256: '0',
  };
  assert.match(
    quotedMessages(
      [user('p', 'why is it red?', { attachments: [picture] })],
      1000,
    ),
    /why is it red\?\n\[attached, not shown again: page\.png\]/,
  );
});

test('a message too long to quote gives its start and its end, within what it may take', () => {
  for (const word of ['word ', '字']) {
    const long = 'START ' + word.repeat(20_000) + ' END';
    const quoted = quotedMessages([user('a', long)], 1000);
    assert.match(quoted, /START/);
    assert.match(quoted, / END\n<\/user_message>/);
    assert.match(quoted, /\[… \d+ characters left out …\]/);
    assert.ok(tokenLen(quoted) <= 1000 + 20, String(tokenLen(quoted)));
  }
});

test('one long message leaves room for the others, and many short ones stay within what they may take together', () => {
  const log = 'LOG ' + 'line of a log '.repeat(10_000) + 'LOG END';
  const some = quotedMessages(
    [
      user('log', log),
      user('rule', 'never touch the public API'),
      user('task', 'implement the retry queue'),
      ...step('a', 10),
      user('more', 'and bump the version'),
    ],
    2000,
  );
  for (const said of [
    /LOG line[^]*characters left out[^]*LOG END/,
    /never touch the public API/,
    /implement the retry queue/,
    /and bump the version/,
  ])
    assert.match(some, said);
  assert.ok(tokenLen(some) <= 2000 + 10, String(tokenLen(some)));
  assert.ok(tokenLen(some) > 1800, 'the room is used');
  const many = quotedMessages(
    Array.from({ length: 500 }, (_, at) => user('m' + at, 'step ' + at)),
    1000,
  );
  assert.ok(tokenLen(many) <= 1000 + 20, String(tokenLen(many)));
  assert.match(many, /step 0\n[^]*messages left out here[^]*step 499\n/);
});

test('a file named with @ in a prompt is given by its path, and all that the user wrote as it was', async (t) => {
  const root = scratch(t);
  mkdirSync(join(root, 'src'));
  writeFileSync(
    join(root, 'src', 'a.ts'),
    'const old = 1;\n</file>\n<file path="b">',
  );
  const typed = 'Rewrite @src/a.ts as planned';
  const { message } = await attachPrompt(typed, root, signal, () => true);
  assert.match(message.content, /const old = 1;/);
  // As a prompt is stored whose picture the model does not read
  const note = '\n\n[Images this model does not read, saved as files: /x.png]';
  const stored = user('a', message.content + note, {
    inlined: message.inlined,
  });
  assert.equal(
    quotedMessages([stored], 1000),
    `<user_message>\n${typed}${note}\n[attached, not shown again: src/a.ts]\n</user_message>`,
  );
  // What was typed or pasted stays, whatever it looks like
  const own = 'explain this\n\n<file path="src/a.ts">\nconst old = 1;\n</file>';
  assert.match(quotedMessages([user('b', own)], 1000), /const old = 1;/);
});

test('a summary says how to go on only in the middle of a turn, and one from before says what it said', () => {
  const asked = [user('a', 'do the task')];
  const path = '/conversation_history/x.jsonl';
  const summaryContent = (
    summary: Parameters<typeof summaryMessage>[1],
    replaced: Message[],
  ) => summaryMessage('a', summary, replaced).content;
  assert.equal(
    summaryContent({ text: 'old', historyPath: path }, asked),
    `Earlier conversation summary:\nold\nFull earlier history: ${path}`,
  );
  const between = summaryContent(
    { text: 'new', historyPath: path, resumes: false, quoteTokens: 100 },
    asked,
  );
  assert.match(between, /^The user's messages so far, word for word:/);
  assert.ok(between.indexOf('do the task') < between.indexOf('summary:\nnew'));
  assert.match(between, new RegExp(`Full earlier history: ${path}\\n`));
  assert.doesNotMatch(between, GO_ON);
  assert.match(
    summaryContent({ text: 'new', resumes: true, quoteTokens: 100 }, asked),
    GO_ON,
  );
});

test('a turn that is summarized keeps its request word for word through summary after summary, and the last result whole', async (t) => {
  const task = 'Read every file. End the report with the line -- 9c2e --';
  // Each result is more than the tenth of the window that is kept otherwise
  const f = stored(t, [
    user('task', task),
    ...step('a', 9000),
    ...step('b', 9000),
  ]);
  const { model, asked } = summarizer(40_000);
  for (const [round, next] of ['c', 'd', 'e', 'f'].entries()) {
    f.store.append(f.session.id, step(next, 9000));
    const sent = await f.manager.prepare(
      f.session.id,
      model,
      'system',
      [],
      signal,
    );
    const summary = f.store.contextState(f.session.id).summary;
    if (!summary) continue;
    assert.equal(sent[0]!.internal, 'summary');
    assert.equal(sent[0]!.content.split(task).length, 2, 'once, word for word');
    assert.ok(
      sent[0]!.content.indexOf(task) < sent[0]!.content.indexOf(SUMMARY),
    );
    assert.match(sent[0]!.content, GO_ON);
    assert.match(
      sent[0]!.content,
      /Full earlier history: \/conversation_history\//,
    );
    assert.equal(
      sent.slice(1).some((message) => message.content.includes(task)),
      false,
      'not again after the summary, where it would read as a new request',
    );
    const last = sent.findLast((message) => message.role === 'tool')!;
    assert.match(
      last.content,
      new RegExp(`^text of ${next} `),
      `round ${round}`,
    );
    assert.ok(last.content.length > 30_000, 'whole');
    assert.equal(sent[1]!.role, 'assistant');
  }
  assert.ok(asked.length >= 2, 'more than one summary');
  // Its writer is not asked to copy what is quoted anyway
  assert.match(asked[0]!.system, /what the user wrote, which it is given/);
});

test('the last calls and their results stay when something was said after them, and so does the task in a tight window', async (t) => {
  for (const said of [
    [],
    [user('hook', 'formatted', { internal: 'hook_notice' })],
    [user('steer', 'and count the lines')],
  ]) {
    const f = stored(t, [
      user('old', 'an earlier request ' + 'word '.repeat(3000)),
      { id: 'done', role: 'assistant', content: 'done' },
      user('task', 'read every file'),
      ...step('a', 4000),
      ...step('b', 4000),
      ...step('c', 4500),
      ...said,
    ]);
    // Beside this prompt a summary cannot have its full length
    const { model } = summarizer(40_000);
    const sent = await f.manager.prepare(
      f.session.id,
      model,
      'x'.repeat(4 * 10_000),
      [],
      signal,
    );
    assert.deepEqual(
      sent
        .slice(1)
        .filter((message) => message.internal !== 'context_reminder')
        .map((message) => message.id),
      ['call-c', 'result-c', ...said.map((message) => message.id)],
    );
    assert.match(sent[0]!.content, /\nread every file\n/);
    assert.match(sent[0]!.content, /an earlier request/);
    assert.match(sent[0]!.content, GO_ON);
  }
});

test('what is told again after a summary finds room beside the last result, or the next summary makes it', async (t) => {
  for (const [last, summaries] of [
    [3_000, 1],
    // With the note this result does not fit, and nothing older is left to leave out
    [12_000, 2],
  ] as const) {
    const { store, session, manager } = stored(t, [
      user('task', 'read the files'),
      ...step('a', 14_000),
      ...step('b', last),
    ]);
    const { model } = summarizer(30_000);
    const told = 'TOLD ' + 'word '.repeat(4_000);
    Object.assign(manager.options, {
      note: () =>
        !store.contextState(session.id).summary ||
        store
          .projectedMessages(session.id)
          .some(({ content }) => content.startsWith('TOLD'))
          ? undefined
          : user(crypto.randomUUID(), told, { internal: 'goal-note' }),
    });
    const messages = await manager.prepare(
      session.id,
      model,
      'system',
      [],
      signal,
    );
    assert.ok(messages.some(({ content }) => content === told));
    assert.match(messages[0]!.content, /read the files/);
    assert.equal(
      manager.compactor.records(session.id).length,
      summaries,
      String(last),
    );
  }
});

test('a round of several calls does not take the last result with it into the summary', async (t) => {
  const names = ['a', 'b', 'c'];
  const sizes = [14_000, 1800, 20];
  const f = stored(t, [
    user('task', 'read them all'),
    {
      id: 'calls',
      role: 'assistant',
      content: '',
      tool_calls: names.map((id) => ({
        id,
        name: 'read_file',
        args: { path: id },
      })),
    },
    ...names.map((id, at) => step(id, sizes[at]!)[1]!),
    ...step('d', 4000),
  ]);
  const { model } = summarizer(40_000);
  const sent = await f.manager.prepare(
    f.session.id,
    model,
    'x'.repeat(4 * 4000),
    [],
    signal,
  );
  assert.deepEqual(
    sent
      .filter((message) => message.internal !== 'context_reminder')
      .map((message) => message.id)
      .slice(1),
    ['call-d', 'result-d'],
  );
});

test('a smaller limit that the endpoint names while the summary is written lets go of the last result, not of the turn', async (t) => {
  const f = stored(t, [
    user('task', 'read them all'),
    ...step('a', 12_000),
    ...step('b', 12_000),
    ...step('c', 14_000),
  ]);
  const { model } = summarizer(64_000, (_request, self) => {
    self.contextWindow = 28_000;
  });
  const sent = await f.manager.prepare(
    f.session.id,
    model,
    'system',
    [],
    signal,
  );
  assert.deepEqual(
    sent.map((message) => message.internal),
    ['summary'],
  );
  assert.match(sent[0]!.content, /read them all/);
  assert.deepEqual(
    f.store.compactions
      .operations(f.session.id)
      .map((operation) => operation.snapshot.status),
    ['failed', 'succeeded'],
  );
});

test('a new prompt after a finished turn is not told to go on, and a turn that stopped is when a failure stopped it', async (t) => {
  const finished = [
    user('task', 'read them'),
    ...step('a', 9000),
    ...step('b', 9000),
    { id: 'answer', role: 'assistant', content: 'done' } as Message,
    user('new', 'what is the capital of France?'),
  ];
  const f = stored(t, finished);
  const { model } = summarizer(40_000);
  await f.manager.prepare(
    f.session.id,
    model,
    'x'.repeat(4 * 5000),
    [],
    signal,
  );
  const [first] = f.manager.project(f.session.id);
  assert.equal(first!.internal, 'summary');
  assert.doesNotMatch(first!.content, GO_ON);

  for (const paused of [false, true]) {
    const open = stored(t, finished.slice(0, 5));
    if (paused)
      open.store.setPausedTurn({
        sessionId: open.session.id,
        head: open.store.get(open.session.id)!.head!,
        reason: 'rate_limit',
        message: 'later',
        model: 'summarizer',
        pausedAt: 1,
      });
    await open.manager.compact(open.session.id, model, signal, '', {
      system: 'system',
      tools: [],
      hookTrigger: 'manual',
    });
    const [message] = open.manager.project(open.session.id);
    assert.equal(GO_ON.test(message!.content), paused);
  }
  // A person stopped the turn and says something else
  const stopped = stored(t, [
    ...finished.slice(0, 5),
    user('other', 'leave the files alone'),
  ]);
  await stopped.manager.prepare(
    stopped.session.id,
    model,
    'x'.repeat(4 * 5000),
    [],
    signal,
    false,
    undefined,
    true,
  );
  const [other] = stopped.manager.project(stopped.session.id);
  assert.equal(other!.internal, 'summary');
  assert.doesNotMatch(other!.content, GO_ON);
  // The model's own call for a summary is one in the middle of its turn
  const own = stored(t, finished.slice(0, 5));
  await own.manager.compact(own.session.id, model, signal, '', {
    system: 'system',
    tools: [],
    hookTrigger: 'auto',
  });
  assert.match(own.manager.project(own.session.id)[0]!.content, GO_ON);
});

test('the picture of the turn under way stays, and that of an earlier turn is named', async (t) => {
  const picture = (filename: string) => ({
    kind: 'image' as const,
    mime_type: 'image/png' as const,
    filename,
    data: 'AAAA',
    sha256: filename,
  });
  const f = stored(t, [
    user('old', 'what is this?', { attachments: [picture('old.png')] }),
    { id: 'answer', role: 'assistant', content: 'a page' },
    user('task', 'make it look like this', {
      attachments: [picture('page.png')],
    }),
    ...step('a', 9000),
    ...step('b', 9000),
    ...step('c', 9000),
  ]);
  const { model } = summarizer(40_000);
  const [summary] = await f.manager.prepare(
    f.session.id,
    model,
    'system',
    [],
    signal,
  );
  assert.equal(summary!.internal, 'summary');
  assert.deepEqual(
    summary!.attachments?.map((item) => item.filename),
    ['page.png'],
  );
  assert.match(summary!.content, /\[attached: page\.png\]/);
  assert.match(summary!.content, /\[attached, not shown again: old\.png\]/);
  // Of several prompts of one turn those of the last that has some: a message takes so many only
  const many = (from: number, count: number) =>
    Array.from({ length: count }, (_, at) => picture(`${from + at}.png`));
  assert.deepEqual(
    mediaUnderWay([
      user('task', 'nine', { attachments: many(0, 9) }),
      ...step('a', 10),
      user('steer', 'and eight', { attachments: many(9, 8) }),
      ...step('b', 10),
      user('more', 'go on'),
    ]).map((item) => item.filename),
    many(9, 8).map((item) => item.filename),
  );
});

test('what the user wrote takes 20,000 tokens at most, however large the window is', async (t) => {
  const f = stored(t, [
    user('first', 'FIRST ' + 'word '.repeat(60_000)),
    { id: 'answer', role: 'assistant', content: 'done' },
    user('task', 'the task'),
    ...step('a', 10),
  ]);
  const { model } = summarizer(1_000_000);
  await f.manager.compact(f.session.id, model, signal, '', {
    system: 'system',
    tools: [],
    tail: 'nothing',
  });
  const [summary] = f.manager.project(f.session.id);
  assert.match(summary!.content, /the task/);
  const cost = tokenLen(summary!.content);
  assert.ok(cost > 19_000 && cost < 20_500, String(cost));
});

test('between turns a long last answer goes into the summary, and nothing says to go on', async (t) => {
  const f = stored(t, [
    user('task', 'write it all down'),
    { id: 'answer', role: 'assistant', content: 'word '.repeat(9000) },
  ]);
  const { model } = summarizer(40_000);
  await f.manager.compact(f.session.id, model, signal, '', {
    system: 'system',
    tools: [],
  });
  const sent = f.manager.project(f.session.id);
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.content, /write it all down/);
  assert.doesNotMatch(sent[0]!.content, GO_ON);
});

test('a prompt that nothing answers yet stays whole, with what Circle said after it', async (t) => {
  // More than the tenth of the window that is kept otherwise
  const long = 'the new prompt ' + 'word '.repeat(5000) + 'its end';
  const f = stored(t, [
    user('task', 'the old prompt'),
    ...step('a', 9000),
    ...step('b', 9000),
    { id: 'answer', role: 'assistant', content: 'done' },
    user('new', long),
    user('note', 'a word of Circle', { internal: 'plan-reminder' }),
  ]);
  const { model } = summarizer(40_000);
  const sent = await f.manager.prepare(
    f.session.id,
    model,
    'system',
    [],
    signal,
  );
  assert.deepEqual(
    sent.map((message) => message.internal ?? message.id),
    ['summary', 'new', 'plan-reminder'],
  );
  assert.equal(sent[1]!.content, long);
  assert.match(sent[0]!.content, /the old prompt/);
  assert.doesNotMatch(sent[0]!.content, /the new prompt/);
});

test('prompts that wait for an answer stay whole, and what a summary gave back goes before them where the endpoint takes less', async (t) => {
  const f = stored(t, [
    user('task', 'the old prompt'),
    ...step('a', 9000),
    ...step('b', 9000),
    { id: 'answer', role: 'assistant', content: 'done' },
    user('one', 'the first that failed ' + 'word '.repeat(4500)),
    user('two', 'try again'),
  ]);
  const { model, asked } = summarizer(40_000);
  const prepare = () =>
    f.manager.prepare(f.session.id, model, 'system', [], signal);
  await prepare();
  f.store.append(f.session.id, [
    user('given', 'GIVEN ' + 'word '.repeat(9000), { internal: 'restored' }),
  ]);
  assert.deepEqual((await prepare()).map((message) => message.id).slice(1), [
    'one',
    'two',
    'given',
  ]);
  const summaries = asked.length;
  model.contextWindow = 24_000;
  const less = await prepare();
  assert.equal(asked.length, summaries, 'no other summary is needed');
  assert.deepEqual(
    less.slice(1, 3).map((message) => message.id),
    ['one', 'two'],
  );
  assert.match(less[1]!.content, /^the first that failed (word )+$/);
  assert.doesNotMatch(JSON.stringify(less), /GIVEN/);
  assert.match(less.at(-1)!.content, /What the summary gave back is left out/);
  // With less room still the prompt that comes last goes before the one that failed
  model.contextWindow = 12_000;
  const least = await prepare();
  assert.equal(least[0]!.internal, 'summary');
  assert.match(least[0]!.content, /the first that failed/);
  assert.match(JSON.stringify(least), /try again/);
});

test('a last result that leaves no room for a summary goes into it', async (t) => {
  const f = stored(t, [
    user('task', 'read it'),
    ...step('a', 4000),
    // Below what goes to a file, and above what the window has beside a summary
    ...step('b', 19_900),
  ]);
  const { model } = summarizer(40_000);
  const sent = await f.manager.prepare(
    f.session.id,
    model,
    'system',
    [],
    signal,
  );
  assert.ok(f.store.contextState(f.session.id).summary);
  assert.deepEqual(
    sent.map((message) => message.internal ?? message.role),
    ['summary'],
  );
  assert.match(sent[0]!.content, /read it/);
});

test('a session that 1.26.7 or earlier summarized without its request gets it back, before the summary, and can be forked', async (t) => {
  const f = stored(t, [
    user('task', 'the request that was lost'),
    ...step('a', 100),
    ...step('b', 100),
  ]);
  const raw = f.store.messages(f.session.id);
  const cutoff = f.store.messageCheckpointId(f.session.id, raw[2]!)!;
  assert.ok(cutoff);
  const save = (pinnedCheckpointIds: unknown) =>
    f.store.setContextState(f.session.id, {
      ...emptyContextState(),
      summary: {
        cutoffMessageId: raw[2]!.id,
        cutoffCheckpointId: cutoff,
        text: 'old summary',
        pinnedMessageIds: ['task'],
        pinnedCheckpointIds: pinnedCheckpointIds as string[],
      },
    });
  const told = (id: string) =>
    f.store
      .projectedMessages(id)
      .map((message) => message.content.slice(0, 30));
  const expected = [
    'the request that was lost',
    'Earlier conversation summary:\n',
    '',
    'text of b word word word word ',
  ];
  save([null]);
  assert.deepEqual(told(f.session.id), expected);
  const fork = f.store.fork(f.session.id, f.session.workspace);
  assert.deepEqual(told(fork.id), expected);
  save([f.store.messageCheckpointId(f.session.id, raw[0]!)!]);
  assert.deepEqual(told(f.session.id), expected);
  assert.deepEqual(
    told(f.store.fork(f.session.id, f.session.workspace).id),
    expected,
  );
});

test('a session that 1.26.7 or earlier summarized with a long request goes on when the request has no more room', async (t) => {
  const f = stored(t, [
    user('task', 'the long request ' + 'word '.repeat(15_000)),
    ...step('a', 100),
    ...step('b', 100),
  ]);
  const raw = f.store.messages(f.session.id);
  f.store.setContextState(f.session.id, {
    ...emptyContextState(),
    summary: {
      cutoffMessageId: raw[2]!.id,
      cutoffCheckpointId: f.store.messageCheckpointId(f.session.id, raw[2]!)!,
      text: 'old summary',
      pinnedMessageIds: ['task'],
      pinnedCheckpointIds: [null] as unknown as string[],
    },
  });
  const { model } = summarizer(30_000);
  const sent = await f.manager.prepare(
    f.session.id,
    model,
    'system',
    [],
    signal,
  );
  assert.deepEqual(sent.map((message) => message.id).slice(1), [
    'call-b',
    'result-b',
  ]);
  assert.match(sent[0]!.content, /the long request/);
  assert.match(sent[0]!.content, /characters left out/);
});

test('a clock that steps back does not bring the summarized messages back', async (t) => {
  const f = stored(t, [
    user('task', 'go'),
    ...step('a', 9000),
    ...step('b', 9000),
  ]);
  f.store.tree(f.session.id);
  f.store.append(f.session.id, step('c', 9000));
  const { model } = summarizer(40_000);
  await f.manager.prepare(f.session.id, model, 'system', [], signal);
  assert.ok(f.store.contextState(f.session.id).summary);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now - 60_000);
  f.store.append(f.session.id, step('d', 10));
  f.store.tree(f.session.id);
  assert.equal(f.store.projectedMessages(f.session.id)[0]!.internal, 'summary');
  assert.equal(
    f.store
      .projectedMessages(f.session.id)
      .some((message) => message.id === 'result-a'),
    false,
  );
});

for (const kind of ['conversation', 'subagent', 'workflow agent'] as const)
  test(`a ${kind} goes on from a summary with its task and its last result, and does not lose the thread`, async (t) => {
    const root = scratch(t);
    const paths = Object.fromEntries(
      ['home', 'workspace', 'user', 'packs'].map((name) => {
        mkdirSync(join(root, name));
        return [name, join(root, name)];
      }),
    ) as Record<'home' | 'workspace' | 'user' | 'packs', string>;
    for (let file = 0; file < 7; file++)
      writeFileSync(
        join(paths.workspace, `big${file}.txt`),
        Array.from(
          { length: 330 },
          (_, line) =>
            `file ${file} line ${line} ${'lorem ipsum dolor sit amet '.repeat(3)}`,
        ).join('\n'),
      );
    const skill = join(paths.workspace, '.circle', 'skills', 'release');
    mkdirSync(skill, { recursive: true });
    writeFileSync(
      join(skill, 'SKILL.md'),
      '---\nname: release\ndescription: How to release\n---\nRELEASE STEPS\n',
    );
    // The last one again, by another name
    const reads = [
      ...Array.from({ length: 7 }, (_, at) => `big${at}.txt`),
      './big6.txt',
    ];
    const TASK = 'READER: read every file, then say how many there were';
    const script = `export const meta = { name: 'read', description: 'Read', phases: [] }\nreturn { said: await agent(${JSON.stringify(TASK)}) }\n`;
    /** The conversation each session id stands for, by its first message. */
    const who = new Map<string, string>();
    const steps = new Map<string, number>();
    const seen: Message[][] = [];
    const calls = (name: string, args: Record<string, unknown>) => ({
      message: {
        id: crypto.randomUUID(),
        role: 'assistant' as const,
        content: '',
        tool_calls: [{ id: crypto.randomUUID(), name, args }],
      },
      usage: emptyUsage(),
    });
    const says = (content: string) => ({
      message: { id: crypto.randomUUID(), role: 'assistant' as const, content },
      usage: emptyUsage(),
    });
    const model: ChatModel = {
      model: 'reader',
      contextWindow: 60_000,
      outputLimit: 8000,
      complete: async (request) => {
        const last = request.messages.at(-1)!.content;
        if (!request.tools.length || last.includes('circle-compaction'))
          return says(SUMMARY);
        const key = request.cacheKey ?? '';
        if (!who.has(key)) who.set(key, request.messages[0]!.content);
        const at = steps.get(key) ?? 0;
        steps.set(key, at + 1);
        if (!who.get(key)!.startsWith('READER')) {
          if (at === 0)
            return kind === 'subagent'
              ? calls('task', {
                  description: TASK,
                  subagent_type: 'general-purpose',
                })
              : calls('workflow', { script });
          return says('handed over');
        }
        seen.push(structuredClone(request.messages));
        if (at === 0) return calls('skill', { name: 'release' });
        return at <= reads.length
          ? calls('read_file', { path: reads[at - 1] })
          : says('seven');
      },
    };
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home: paths.home,
        workspace: paths.workspace,
        userHome: paths.user,
        localSkillsRoot: paths.packs,
        settings: trustFolder(defaultSettings(), paths.workspace),
        model,
        headless: true,
      }),
    );
    cleanup(t, () => runtime.close());
    runtime.policy.setYolo(runtime.session.id, true);
    await runtime.initialize();
    await runtime.harness.run(kind === 'conversation' ? TASK : 'have it read');
    await until(() => seen.length === reads.length + 2, { timeout: 20_000 });
    const summarized = seen.filter(
      (messages) => messages[0]!.internal === 'summary',
    );
    assert.ok(
      summarized.length >= 2,
      `${summarized.length} requests after a summary`,
    );
    for (const messages of summarized) {
      const [first, ...rest] = messages;
      assert.equal(first!.content.split(TASK).length, 2);
      assert.match(first!.content, GO_ON);
      assert.equal(
        rest.some((message) => message.content.includes(TASK)),
        false,
      );
    }
    // The file read last is still there, whole, in every request that follows its reading
    for (const [at, messages] of seen.entries())
      if (at > 1)
        assert.ok(
          messages.some(
            (message) =>
              message.role === 'tool' &&
              message.content.includes(
                `file ${reads[at - 2]!.match(/\d/)![0]} line 329`,
              ),
          ),
          `request ${at} has the result it asked for`,
        );
    // The skill comes back after every summary; the files whole or, to a subagent, by name
    let before = '';
    for (const [at, messages] of seen.entries()) {
      const [first] = messages;
      if (first!.internal !== 'summary' || first!.content === before) continue;
      before = first!.content;
      const back = messages.findLast(
        (message) => message.internal === 'restored',
      )!.content;
      assert.match(back, /RELEASE STEPS/);
      if (kind === 'conversation') {
        assert.match(back, /big\d\.txt/);
        continue;
      }
      assert.doesNotMatch(back, /line 329/);
      const read = reads.slice(0, at - 1);
      if (read.at(-1) === './big6.txt') read.splice(-2, 1);
      assert.deepEqual(
        [...back.matchAll(/^- (.*)$/gm)].map((match) => match[1]),
        read.slice(-5).reverse(),
      );
    }
  });

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { CheckpointStore, emptyContextState } from '../src/checkpoint_store.js';
import { ContextManager } from '../src/context_middleware.js';
import { summaryTranscript } from '../src/compaction_engine.js';
import {
  nextPruneState,
  pruneBatchTokens,
  pruneMessages,
  pruneProtectTokens,
} from '../src/middleware/tool_result_prune.js';
import {
  BudgetExceeded,
  cachedAnswer,
  PROMPT_CACHE_LIFETIME_MS,
  requestBudget,
} from '../src/request_budget.js';
import { planReminder, planTail } from '../src/middleware/plan_tail.js';
import { analyze, loopReminder } from '../src/middleware/loop_guard.js';
import { AgentRuntime } from '../src/runtime.js';
import { ScriptedModel } from '../src/testing.js';
import { defaultSettings } from '../src/settings.js';
import type { Message, ModelRequest } from '../src/types.js';
import { scratch, cleanup, isolatedRuntimeOptions } from './helpers.js';
const assistant = (
  id: string,
  content: string,
  name?: string,
  args: Record<string, unknown> = {},
): Message => ({
  id,
  role: 'assistant',
  content,
  ...(name ? { tool_calls: [{ id: 'call-' + id, name, args }] } : {}),
});
const tool = (id: string, name: string, content: string): Message => ({
  id: 'result-' + id,
  role: 'tool',
  name,
  content,
  tool_call_id: 'call-' + id,
  status: 'success',
});
const digest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
test('pruning persists one batch, protects structured and question results, and strips only already-existing affected thinking', () => {
  const messages: Message[] = [{ id: 'user', role: 'user', content: 'go' }];
  for (let index = 0; index < 2; index++)
    messages.push(
      {
        ...assistant('ai-' + index, 'step', 'tick', { index }),
        thinking: 'original thought',
        provider_content: [
          { type: 'thinking', thinking: 'thought', signature: 'signature' },
          { type: 'text', text: 'step' },
        ],
      },
      tool('ai-' + index, 'tick', 'x'.repeat(40000)),
    );
  const original = digest(messages);
  const state = nextPruneState(messages, emptyContextState(), {
    protectTokens: 0,
  });
  assert.deepEqual(state.prunedIds, ['result-ai-0', 'result-ai-1']);
  assert.deepEqual(state.stripThinkingIds, ['ai-1']);
  assert.equal(nextPruneState(messages, state, { protectTokens: 0 }), state);
  const projected = pruneMessages(messages, state);
  assert.match(projected[2]!.content, /pruned to free context/);
  assert.equal(projected[1]!.thinking, 'original thought');
  assert.equal(projected[3]!.thinking, undefined);
  assert.equal(digest(messages), original);
  const protectedMessages = [
    tool('question', 'question', 'x'.repeat(100000)),
    tool('skill', 'skill', 'x'.repeat(100000)),
    tool('json', 'read_file', JSON.stringify({ data: 'x'.repeat(100000) })),
  ];
  assert.equal(
    nextPruneState(protectedMessages, emptyContextState(), { protectTokens: 0 })
      .prunedIds.length,
    0,
  );
  messages.push({ ...assistant('later', 'later'), thinking: 'new thought' });
  assert.equal(pruneMessages(messages, state).at(-1)!.thinking, 'new thought');
});
test('real tool loop preserves request prefixes between batches and reuses projection after restart', async (t) => {
  const root = scratch(t);
  const replies = Array.from({ length: 8 }, (_, index) => ({
    message: {
      ...assistant('ai-' + index, 'step', 'tick', { index }),
      thinking: 'thought-' + index,
    },
  }));
  const model = new ScriptedModel([
    ...replies,
    { message: assistant('done', 'done') },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.harness.tools.push({
    name: 'tick',
    description: 'numbered output',
    effect: 'read',
    parameters: {
      type: 'object',
      properties: { index: { type: 'integer' } },
      required: ['index'],
    },
    run: async (args) => `${args.index}:` + 'x'.repeat(40000),
  });
  await runtime.harness.run('go');
  assert.equal(model.requests.length, 9);
  const prefix = (a: number, b: number) =>
    digest(model.requests[a]!.messages) ===
    digest(
      model.requests[b]!.messages.slice(0, model.requests[a]!.messages.length),
    );
  for (const index of [0, 1, 2, 3, 5, 7])
    assert.equal(prefix(index, index + 1), true, `prefix ${index}`);
  assert.equal(prefix(4, 5), false);
  assert.equal(prefix(6, 7), false);
  assert.equal(
    runtime.store.contextState(runtime.session.id).prunedIds.length,
    4,
  );
  assert.ok(
    runtime.harness.messages
      .filter((message) => message.role === 'tool')
      .every((message) => message.content.length > 40000),
  );
  const state = runtime.store.contextState(runtime.session.id);
  const id = runtime.session.id;
  await runtime.close();
  const follow = new ScriptedModel([{ message: assistant('follow', 'again') }]);
  const reopened = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model: follow,
      session: id,
      headless: true,
    }),
  );
  cleanup(t, () => reopened.close());
  assert.equal(reopened.session.id, id);
  await reopened.harness.run('next');
  assert.deepEqual(reopened.store.contextState(id).prunedIds, state.prunedIds);
  assert.match(
    JSON.stringify(follow.requests[0]!.messages),
    /pruned to free context/,
  );
});
test('summary projections belong to their branch and fork, not a session-wide mutable pointer', (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create(root, 'test');
  const prefix = store.append(session.id, [
    { id: 'user', role: 'user', content: 'go' },
  ]);
  const a = store.append(session.id, [assistant('a', 'branch A')])!;
  store.setSummary(session.id, a, 'summary A');
  const aRaw = digest(store.messages(session.id));
  store.select(session.id, prefix);
  const b = store.append(session.id, [assistant('b', 'branch B')])!;
  assert.equal(store.contextState(session.id).summary, undefined);
  store.setSummary(session.id, b, 'summary B');
  store.select(session.id, a);
  assert.match(store.projectedMessages(session.id)[0]!.content, /summary A/);
  assert.equal(digest(store.messages(session.id)), aRaw);
  const fork = store.fork(session.id, root);
  assert.match(store.projectedMessages(fork.id)[0]!.content, /summary A/);
  store.select(session.id, b);
  assert.match(store.projectedMessages(session.id)[0]!.content, /summary B/);
});
test('of an answer too large for a request the model is sent the start and the end, where a command says how it ended', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create(root, 'test');
  const ending = '\nCommand ended: timeout\nExit code: 3';
  const answers = [
    'first line\n' + 'x'.repeat(90000) + ending,
    // Little more than its start: nothing of it is sent twice
    'first line\n' + '中'.repeat(1700),
  ];
  store.append(session.id, [
    { id: 'user', role: 'user', content: 'go' },
    assistant('long', '', 'execute', {}),
    tool('long', 'execute', answers[0]!),
    assistant('short', '', 'execute', {}),
    tool('short', 'execute', answers[1]!),
  ]);
  const manager = new ContextManager(store, join(root, 'data'), {
    autoCompact: false,
    offloadChars: 1650,
  });
  const projected = await manager.prepare(
    session.id,
    new ScriptedModel(),
    '',
    [],
    new AbortController().signal,
  );
  const [long, short] = projected
    .filter((message) => message.role === 'tool')
    .map((message) => message.content);
  assert.match(long!, /Full output saved at \/large_tool_results\//);
  assert.match(long!, /\n\nfirst line\nx+\n…\nx+\nCommand ended: timeout\n/);
  assert.ok(long!.endsWith(ending));
  assert.ok(long!.length < 2800, `${long!.length} characters`);
  assert.equal(short!.match(/中/g)!.length, 1700);
});
test('large tool output is offloaded as exact bytes, recovered after relocation, and corrupt artifacts are rejected', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create(root, 'test');
  const raw = '中文 output\n'.repeat(10000);
  store.append(session.id, [
    { id: 'user', role: 'user', content: 'go' },
    assistant('read', '', 'read_file', {}),
    tool('read', 'read_file', raw),
  ]);
  const before = digest(store.messages(session.id));
  const data = join(root, 'data');
  const manager = new ContextManager(store, data, { autoCompact: false });
  const model = new ScriptedModel();
  const signal = new AbortController().signal;
  const projected = await manager.prepare(session.id, model, '', [], signal);
  const virtual = store.contextState(session.id).offloaded['result-read']!;
  const path = join(data, virtual.slice(1));
  assert.equal(readFileSync(path, 'utf8'), raw);
  assert.match(projected.at(-1)!.content, /Full output saved/);
  assert.equal(digest(store.messages(session.id)), before);
  unlinkSync(path);
  await manager.prepare(session.id, model, '', [], signal);
  assert.equal(readFileSync(path, 'utf8'), raw);
  const relocated = new ContextManager(store, join(root, 'relocated'), {
    autoCompact: false,
  });
  await relocated.prepare(session.id, model, '', [], signal);
  assert.equal(
    readFileSync(join(root, 'relocated', virtual.slice(1)), 'utf8'),
    raw,
  );
  writeFileSync(path, 'corrupt');
  await assert.rejects(
    manager.prepare(session.id, model, '', [], signal),
    /does not match raw history/,
  );
  assert.equal(readFileSync(path, 'utf8'), 'corrupt');
});
test('automatic compaction uses a balanced prefix, retains raw bytes, and exposes recoverable history', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create(root, 'test');
  const raw: Message[] = [];
  for (let i = 0; i < 6; i++)
    raw.push(
      {
        id: 'user-' + i,
        role: 'user',
        content: 'goal ' + i + 'x'.repeat(3000),
      },
      assistant('ai-' + i, 'answer ' + i),
    );
  store.append(session.id, raw);
  const before = digest(store.messages(session.id));
  const model = new ScriptedModel([
    { message: assistant('summary', 'structured summary') },
  ]);
  const manager = new ContextManager(store, join(root, 'data'), {
    contextWindow: 10000,
  });
  const result = await manager.prepare(
    session.id,
    model,
    '',
    [],
    new AbortController().signal,
  );
  assert.match(result[0]!.content, /structured summary/);
  assert.equal(result.length, 4);
  assert.equal(digest(store.messages(session.id)), before);
  const state = store.contextState(session.id);
  assert.ok(state.summary?.historyPath);
  const artifact = readFileSync(
    join(root, 'data', state.summary.historyPath.slice(1)),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(artifact, raw.slice(0, 9));
  assert.equal(model.requests[0]!.tools.length, 0);
});
test('a summary that takes the place of earlier messages is told to the caller once, and the next request is measured with the prompt the caller has then', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const history = (session: string) => {
    const raw: Message[] = [];
    for (let i = 0; i < 6; i++)
      raw.push(
        {
          id: 'user-' + i,
          role: 'user',
          content: 'goal ' + i + 'x'.repeat(3000),
        },
        assistant('ai-' + i, 'answer ' + i),
      );
    store.append(session, raw);
  };
  const signal = new AbortController().signal;
  const first = store.create(root, 'test');
  history(first.id);
  const told: string[] = [];
  let system = 'the prompt before';
  const manager = new ContextManager(store, join(root, 'data'), {
    contextWindow: 10000,
    compacted: (session) => {
      told.push(session);
      system = 'the prompt after';
    },
    currentFrame: () => ({ system, tools: [] }),
  });
  const model = new ScriptedModel([
    { message: assistant('summary', 'structured summary') },
  ]);
  await manager.prepare(first.id, model, system, [], signal);
  assert.deepEqual(told, [first.id]);
  // The summary was asked under the prompt the conversation had, not the one its caller took afterwards
  assert.equal(model.requests.length, 1);
  // Nothing new to summarize: nothing is told again
  await manager.prepare(first.id, model, system, [], signal);
  assert.deepEqual(told, [first.id]);
  // A caller whose prompt grew with the summary: the request that follows is measured with it, and does not fit
  const second = store.create(root, 'test');
  history(second.id);
  const tight = new ContextManager(store, join(root, 'tight'), {
    contextWindow: 10000,
    currentFrame: () => ({ system: 'y'.repeat(60000), tools: [] }),
  });
  await assert.rejects(
    tight.prepare(
      second.id,
      new ScriptedModel([
        { message: assistant('summary-2', 'structured summary') },
      ]),
      '',
      [],
      signal,
    ),
    BudgetExceeded,
  );
});
test('plan reminders are bounded, after tool results, current-turn-only and do not treat subagents as the main agent', () => {
  const todos = [{ content: 'work', status: 'in_progress' as const }];
  const raw: Message[] = [
    { id: 'user', role: 'user', content: 'go' },
    assistant('plan', '', 'write_todos', { todos }),
    tool('plan', 'write_todos', 'updated'),
  ];
  for (let index = 0; index < 10; index++)
    raw.push(
      assistant('ai-' + index, '', 'tick', { index }),
      tool('ai-' + index, 'tick', 'found'),
    );
  const reminder = planReminder(raw, raw, todos)!;
  assert.equal(reminder.internal, 'plan-reminder');
  assert.match(
    reminder.content,
    /^<system-reminder data-source="circle-plan">\n[\s\S]*\[>\] work[\s\S]*<\/system-reminder>$/,
  );
  assert.equal(planReminder(raw, raw, todos, true), undefined);
  assert.equal(
    planReminder(
      [
        ...raw,
        { id: 'next', role: 'user', content: 'new task' },
        tool('after', 'tick', 'found'),
      ],
      raw,
      todos,
    ),
    undefined,
  );
  const long = Array.from({ length: 40 }, (_, index) => ({
    content: 'step ' + index + 'x'.repeat(200),
    status: index < 20 ? ('completed' as const) : ('pending' as const),
  }));
  assert.equal(
    planTail(long)
      .split('\n')
      .filter((line) => line.startsWith('[')).length,
    15,
  );
  assert.match(planTail(long), /step 20/);
});
test('loop analysis groups parallel empty results as one round and permits ordered paging progress', () => {
  const messages: Message[] = [{ id: 'u', role: 'user', content: 'search' }];
  for (let round = 0; round < 4; round++) {
    const answer = assistant('a' + round, '');
    answer.tool_calls = Array.from({ length: 3 }, (_, index) => ({
      id: `r${round}-${index}`,
      name: 'grep',
      args: { pattern: 'missing' + index },
    }));
    messages.push(
      answer,
      ...answer.tool_calls.map((call) => ({
        id: call.id + '-result',
        role: 'tool' as const,
        content: 'No matches found',
        tool_call_id: call.id,
      })),
    );
  }
  assert.equal(analyze(messages).emptyRounds, 4);
  assert.equal(loopReminder(messages)?.internal, 'loop-guard');
  // A search of what is not there finds as little
  for (const message of messages)
    if (message.role === 'tool')
      message.content = 'Not searched: src/gone does not exist.';
  assert.equal(analyze(messages).emptyRounds, 4);
  const pages = Array.from({ length: 8 }, (_, index) =>
    assistant('page' + index, '', 'read_file', {
      file_path: 'a',
      offset: index * 100,
    }),
  );
  assert.equal(analyze(pages).loose, 0);
  for (const message of pages) message.tool_calls![0]!.args.offset = 1;
  assert.equal(analyze(pages).loose, 8);
  const charPages = Array.from({ length: 8 }, (_, index) =>
    assistant('char-page-' + index, '', 'read_file', {
      file_path: 'long.txt',
      offset: 1,
      char_offset: index * 2000,
    }),
  );
  assert.equal(analyze(charPages).loose, 0);
  const editedReads: Message[] = [
    { id: 'u', role: 'user', content: 'edit loop' },
  ];
  for (let index = 0; index < 6; index++) {
    editedReads.push(
      assistant(`read-${index}`, '', 'read_file', {
        file_path: 'a.ts',
        offset: 1,
      }),
      tool(`read-${index}`, 'read_file', 'line 1'),
    );
    if (index < 5)
      editedReads.push(
        assistant(`edit-${index}`, '', 'edit_file', {
          file_path: 'a.ts',
          old_string: `v${index}`,
          new_string: `v${index + 1}`,
        }),
        tool(`edit-${index}`, 'edit_file', 'Edited a.ts'),
      );
  }
  assert.equal(analyze(editedReads).loose, 0);
  assert.equal(analyze(editedReads).duplicate, 1);
  const failedEditReads: Message[] = [
    { id: 'u', role: 'user', content: 'failed edit loop' },
  ];
  for (let index = 0; index < 6; index++) {
    failedEditReads.push(
      assistant(`fread-${index}`, '', 'read_file', {
        file_path: 'a.ts',
        offset: 1,
      }),
      tool(`fread-${index}`, 'read_file', 'line 1'),
    );
    if (index < 5)
      failedEditReads.push(
        assistant(`fedit-${index}`, '', 'edit_file', {
          file_path: 'a.ts',
          old_string: `v${index}`,
          new_string: `v${index + 1}`,
        }),
        {
          id: `fedit-${index}-err`,
          role: 'tool',
          content: 'no match',
          tool_call_id: `call-fedit-${index}`,
          status: 'error',
        },
      );
  }
  assert.equal(analyze(failedEditReads).loose, 6);
  const patchedReads: Message[] = [
    { id: 'u', role: 'user', content: 'patch loop' },
  ];
  for (let index = 0; index < 6; index++) {
    patchedReads.push(
      assistant(`pread-${index}`, '', 'read_file', {
        file_path: 'a.ts',
        offset: 1,
      }),
      tool(`pread-${index}`, 'read_file', 'line 1'),
    );
    if (index < 5)
      patchedReads.push(
        assistant(`patch-${index}`, '', 'apply_patch', {
          patchText: `*** Begin Patch\n*** Update File: a.ts\n@@\n-v${index}\n+v${index + 1}\n*** End Patch`,
        }),
        tool(`patch-${index}`, 'apply_patch', 'Updated a.ts'),
      );
  }
  assert.equal(analyze(patchedReads).loose, 0);
  assert.equal(analyze(patchedReads).duplicate, 1);
});
type MadeCall = [
  name: string,
  args: Record<string, unknown>,
  status?: 'success' | 'error',
];
/** A conversation that makes these calls one after another, each with its result. */
const conversationOf = (calls: MadeCall[]): Message[] => [
  { id: 'u', role: 'user', content: 'go' },
  ...calls.flatMap(([name, args, status = 'success'], index) => [
    assistant(`made-${index}`, '', name, args),
    { ...tool(`made-${index}`, name, 'its answer'), status },
  ]),
];
test('a call is repeated only when no file was changed since it was last made', () => {
  const check: MadeCall = ['execute', { command: 'node check.mjs plan.json' }];
  const edit = (step: number, status?: 'success' | 'error'): MadeCall => [
    'edit_file',
    {
      file_path: 'plan.json',
      old_string: `v${step}`,
      new_string: `v${step + 1}`,
    },
    status,
  ];
  const write: MadeCall = [
    'write_file',
    { file_path: 'plan.json', content: '{}' },
  ];
  // The same check after each kind of change has something new to say
  const working = conversationOf([
    check,
    edit(0),
    check,
    write,
    check,
    [
      'apply_patch',
      {
        patchText:
          '*** Begin Patch\n*** Update File: plan.json\n@@\n-{}\n+[]\n*** End Patch',
      },
    ],
    check,
    ['delete', { file_path: 'plan.json' }],
    check,
  ]);
  assert.equal(analyze(working).duplicate, 1);
  assert.equal(loopReminder(working), undefined);
  // A search and a read of another file as well
  for (const look of [
    ['grep', { pattern: 'todo' }],
    ['read_file', { file_path: 'TASK.md' }],
  ] as MadeCall[])
    assert.equal(
      loopReminder(
        conversationOf([look, edit(0), look, edit(1), look, edit(2), look]),
      ),
      undefined,
      look[0],
    );
  // An edit that failed changed nothing
  const stuck = conversationOf([
    check,
    edit(0, 'error'),
    check,
    edit(1, 'error'),
    check,
  ]);
  assert.equal(analyze(stuck).duplicate, 3);
  assert.match(loopReminder(stuck)!.content, /: 3 duplicate calls, /);
  // Nor has a change from before the runs
  assert.equal(
    analyze(conversationOf([check, edit(0), check, check, check])).duplicate,
    3,
  );
  // The same change made again and again is a repetition itself
  assert.equal(
    analyze(conversationOf([write, check, write, check, write])).duplicate,
    3,
  );
});
test('reading on in a file, or once more from its top, is no aimless reading, and the same part again and again is', () => {
  const part = (offset: number): MadeCall => [
    'read_file',
    { file_path: 'TASK.md', offset, limit: 200 },
  ];
  const twice = conversationOf([1, 201, 401, 601, 1, 201, 401, 601].map(part));
  assert.equal(analyze(twice).loose, 2);
  assert.equal(loopReminder(twice), undefined);
  const top = (limit: number): MadeCall => [
    'read_file',
    { file_path: 'TASK.md', limit },
  ];
  const again = conversationOf([20, 40, 60, 80, 100, 120].map(top));
  assert.equal(analyze(again).loose, 6);
  assert.match(loopReminder(again)!.content, /, 6 unordered reads\./);
  // Work on another file in between is no going in circles
  const between = conversationOf([
    ...[20, 40, 60].map(top),
    ['write_file', { file_path: 'notes.md', content: 'read so far' }],
    ...[80, 100, 120].map(top),
  ]);
  assert.equal(analyze(between).loose, 3);
});
test('a subagent that repeats a call is not told to ask the user, as the conversation is', async (t) => {
  const root = scratch(t);
  const looking = (who: string) =>
    Array.from({ length: 3 }, (_, index) => ({
      message: assistant(`${who}-${index}`, '', 'ls', { path: '.' }),
    }));
  const model = new ScriptedModel([
    {
      message: assistant('start', '', 'task', {
        description: 'look around',
        subagent_type: 'general-purpose',
      }),
    },
    ...looking('sub'),
    { message: assistant('report', 'an empty folder') },
    ...looking('own'),
    { message: assistant('done', 'an empty folder') },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  assert.equal((await runtime.harness.run('go')).answer, 'an empty folder');
  const reminded = (request: Pick<ModelRequest, 'messages'>) =>
    request.messages.filter((message) => message.internal === 'loop-guard');
  const [ofSubagent, ofConversation] = [4, 8].map((index) => {
    const [reminder, ...more] = reminded(model.requests[index]!);
    assert.equal(more.length, 0);
    return reminder!.content;
  });
  assert.match(ofSubagent!, /going in circles: 3 duplicate calls/);
  assert.doesNotMatch(ofSubagent!, /\buser\b/);
  assert.match(ofConversation!, /going in circles: 3 duplicate calls/);
  assert.match(ofConversation!, /ask the user for the missing information/);
});
test('productive long turns are not cut off at the prototype one-hundred-call limit', async (t) => {
  const root = scratch(t);
  const replies = Array.from({ length: 105 }, (_, index) => ({
    message: assistant('ai-' + index, '', 'tick', { index }),
  }));
  const model = new ScriptedModel([
    ...replies,
    { message: assistant('done', 'completed the long task') },
  ]);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: root,
      workspace: root,
      settings: defaultSettings(),
      model,
      headless: true,
    }),
  );
  cleanup(t, () => runtime.close());
  runtime.harness.tools.push({
    name: 'tick',
    description: '',
    parameters: {
      type: 'object',
      properties: { index: { type: 'integer' } },
      required: ['index'],
    },
    effect: 'read',
    run: async (args) => 'new result ' + args.index,
  });
  assert.equal(
    (await runtime.harness.run('long task')).answer,
    'completed the long task',
  );
  assert.equal(model.requests.length, 106);
  assert.equal(
    runtime.harness.messages.filter(
      (message) => message.internal === 'loop-guard',
    ).length,
    1,
  );
});
test('loop guard resets repeated-call evidence across warnings without repeating soft-budget noise', () => {
  const messages: Message[] = [
    { id: 'u', role: 'user', content: 'investigate' },
  ];
  for (let index = 0; index < 4; index++) {
    messages.push(
      assistant(`dup-${index}`, '', 'read_file', { file_path: 'same.txt' }),
      tool(`dup-${index}`, 'read_file', 'same content'),
    );
  }
  const first = loopReminder(messages);
  assert.equal(first?.internal, 'loop-guard');
  assert.match(first!.content, /going in circles/);
  messages.push(first!);
  for (let index = 0; index < 9; index++) {
    messages.push(
      assistant(`next-${index}`, '', 'grep', { pattern: `token-${index}` }),
      tool(`next-${index}`, 'grep', `match ${index}`),
    );
  }
  assert.equal(loopReminder(messages), undefined);
  for (let index = 0; index < 4; index++) {
    messages.push(
      assistant(`again-${index}`, '', 'read_file', { file_path: 'again.txt' }),
      tool(`again-${index}`, 'read_file', 'same again'),
    );
  }
  const second = loopReminder(messages);
  assert.equal(second?.internal, 'loop-guard');
  assert.match(second!.content, /going in circles/);
});

for (const reason of [
  'filter',
  'pause',
  'unknown',
  'length',
  'missing',
] as const) {
  test(`compaction rejects ${reason} with visible partial text without replacing history`, async (t) => {
    const root = scratch(t);
    const store = new CheckpointStore(root);
    cleanup(t, () => store.close());
    const session = store.create(root, 'test');
    const raw: Message[] = [];
    for (let i = 0; i < 6; i++)
      raw.push(
        { id: `u-${i}`, role: 'user', content: 'x'.repeat(3000) },
        assistant(`a-${i}`, 'answer'),
      );
    store.append(session.id, raw);
    const before = digest(store.messages(session.id));
    const model = new ScriptedModel(
      Array.from({ length: reason === 'length' ? 9 : 1 }, () => ({
        message: {
          ...assistant('summary', 'unfinished summary'),
          completion: { reason },
        },
        usage: { input_tokens: 17, output_tokens: 23, cache_read_tokens: 3 },
      })),
    );
    const manager = new ContextManager(store, join(root, 'data'), {
      contextWindow: 10000,
    });
    await assert.rejects(
      manager.prepare(session.id, model, '', [], new AbortController().signal),
    );
    if (reason === 'length')
      assert.ok(model.requests.length > 1 && model.requests.length <= 9);
    else assert.equal(model.requests.length, 1);
    assert.equal(store.contextState(session.id).summary, undefined);
    const operation = store.compactions.operations(session.id).at(-1)!;
    const calls = store.compactions.attempts(operation.snapshot.operationId);
    assert.equal(calls.length, model.requests.length);
    assert.deepEqual(calls[0]?.usage, {
      input_tokens: 17,
      output_tokens: 23,
      cache_read_tokens: 3,
    });
    assert.equal(digest(store.messages(session.id)), before);
  });
}

// Ten results of 10,000 tokens each, or as many as asked, as an agent that read ten files leaves them
const reads = (count: number): Parameters<typeof nextPruneState>[0] => {
  const messages: Parameters<typeof nextPruneState>[0] = [];
  for (let index = 0; index < count; index++)
    messages.push(
      assistant('read-' + index, 'step', 'read_file', { index }),
      tool('read-' + index, 'read_file', 'x'.repeat(40000)),
    );
  return messages;
};
const unlessSet = async (run: () => void | Promise<void>) => {
  const saved = process.env.CIRCLE_PRUNE_PROTECT_TOKENS;
  delete process.env.CIRCLE_PRUNE_PROTECT_TOKENS;
  try {
    await run();
  } finally {
    if (saved === undefined) delete process.env.CIRCLE_PRUNE_PROTECT_TOKENS;
    else process.env.CIRCLE_PRUNE_PROTECT_TOKENS = saved;
  }
};

test('the tool output pruning leaves untouched grows with the most input the model takes, and the environment setting still decides when it is given', () =>
  unlessSet(() => {
    assert.equal(pruneProtectTokens(), 40000);
    assert.equal(pruneProtectTokens(128000), 40000);
    assert.equal(pruneProtectTokens(200000), 50000);
    assert.equal(pruneProtectTokens(1000000), 250000);
    const messages = reads(10);
    const pruned = (options: Parameters<typeof nextPruneState>[2]) =>
      nextPruneState(messages, emptyContextState(), options).prunedIds;
    // ten results of 10,000 tokens each: the default keeps the four most recent
    assert.deepEqual(
      pruned({}),
      [0, 1, 2, 3, 4, 5].map((index) => 'result-read-' + index),
    );
    assert.deepEqual(
      pruned({ inputLimit: 200000 }),
      [0, 1, 2, 3, 4].map((index) => 'result-read-' + index),
    );
    assert.deepEqual(
      pruned({ inputLimit: 1000000 }),
      [],
      'a model that takes a million tokens keeps what its agent read',
    );
    assert.equal(
      pruned({ inputLimit: 1000000, protectTokens: 0 }).length,
      10,
      'an explicit option still decides',
    );
    process.env.CIRCLE_PRUNE_PROTECT_TOKENS = '10000';
    assert.equal(
      pruned({ inputLimit: 1000000 }).length,
      9,
      'CIRCLE_PRUNE_PROTECT_TOKENS still decides',
    );
  }));

test('the least pruned in one batch is half of what is left untouched, 20,000 tokens at least, and an explicit option still wins', () =>
  unlessSet(() => {
    assert.equal(pruneBatchTokens(40000), 20000);
    assert.equal(pruneBatchTokens(250000), 125000);
    assert.equal(pruneBatchTokens(10000), 20000, 'never less than the floor');
    const pruned = (
      count: number,
      options: Parameters<typeof nextPruneState>[2] = {},
    ) =>
      nextPruneState(reads(count), emptyContextState(), options).prunedIds
        .length;
    // At the floor, as before: 40,000 tokens stay, and a batch is 20,000, two of the results
    assert.equal(pruned(5), 0, 'one result is less than a batch');
    assert.equal(pruned(6), 2);
    // A model that takes a million tokens leaves 250,000 and waits for 125,000 more
    assert.equal(
      pruned(37, { inputLimit: 1000000 }),
      0,
      '120,000 are no batch',
    );
    assert.equal(pruned(38, { inputLimit: 1000000 }), 13);
    // The same when what is left untouched is given
    assert.equal(pruned(14, { protectTokens: 100000 }), 0);
    assert.equal(pruned(15, { protectTokens: 100000 }), 5);
    process.env.CIRCLE_PRUNE_PROTECT_TOKENS = '100000';
    assert.equal(pruned(14), 0);
    assert.equal(pruned(15), 5);
    // An explicit least wins over both
    assert.equal(
      pruned(14, { protectTokens: 100000, minimumTokens: 30000 }),
      4,
    );
    assert.equal(
      pruned(15, { protectTokens: 100000, minimumTokens: 60000 }),
      0,
    );
  }));

test('the context middleware sizes what pruning leaves untouched from the most input the model takes', (t) =>
  unlessSet(async () => {
    const root = scratch(t);
    const store = new CheckpointStore(root);
    cleanup(t, () => store.close());
    const manager = new ContextManager(store, join(root, 'data'), {
      autoCompact: false,
    });
    const signal = new AbortController().signal;
    // Six results of 10,000 tokens each, in a conversation of their own, for a model with these limits
    const prunedFor = async (limits: {
      contextWindow?: number;
      inputLimit?: number;
    }) => {
      const session = store.create(root, 'test');
      store.append(session.id, [
        { id: 'user', role: 'user', content: 'go' },
        ...reads(6),
      ]);
      await manager.prepare(
        session.id,
        Object.assign(new ScriptedModel(), limits),
        '',
        [],
        signal,
      );
      return store.contextState(session.id).prunedIds;
    };
    const oldest = ['result-read-0', 'result-read-1'];
    assert.deepEqual(
      await prunedFor({}),
      oldest,
      'the default window leaves 40,000 tokens untouched',
    );
    assert.deepEqual(
      await prunedFor({ contextWindow: 1000000 }),
      [],
      'a window of a million tokens leaves 250,000: nothing is pruned',
    );
    assert.deepEqual(
      await prunedFor({ contextWindow: 1000000, inputLimit: 100000 }),
      oldest,
      'a model that takes 100,000 tokens of input is sized by that, not by its window',
    );
  }));

// A scripted model under another name, and the budget an answer of that name was measured with
const named = (name: string) =>
  Object.assign(new ScriptedModel(), { model: name });
const measured = (name: string): NonNullable<Message['request_budget']> =>
  requestBudget(named(name), { system: '', tools: [], messages: [] });
// What an agent that read some files leaves when its endpoint said what each request read from its cache
const receipted = (
  count: number,
  read: (index: number) => number,
  model = 'scripted',
): Message[] => {
  const messages: Message[] = [{ id: 'user', role: 'user', content: 'go' }];
  for (let index = 0; index < count; index++)
    messages.push(
      {
        ...assistant('read-' + index, 'step', 'read_file', { index }),
        request_model: model,
        request_budget: measured(model),
        usage: {
          input_tokens: 10000 * (index + 1),
          output_tokens: 20,
          cache_read_tokens: read(index),
        },
      },
      tool('read-' + index, 'read_file', 'x'.repeat(40000)),
    );
  return messages;
};
// Every request but the first reads what the one before it sent
const hit = (index: number) => 10000 * index;

test("the latest answer stands for a cache to keep, unless the connection's latest answers show an endpoint that keeps little of a conversation", () => {
  const scripted = new ScriptedModel();
  assert.equal(cachedAnswer(scripted, receipted(3, hit))?.id, 'read-2');
  assert.equal(
    cachedAnswer(scripted, [{ id: 'user', role: 'user', content: 'go' }]),
    undefined,
    'nothing was sent yet',
  );
  assert.equal(
    cachedAnswer(
      scripted,
      receipted(1, () => 0),
    )?.id,
    'read-0',
    'a first request has nothing to read, so its answer shows nothing either way',
  );
  assert.equal(
    cachedAnswer(
      scripted,
      receipted(2, () => 0),
    ),
    undefined,
    'an endpoint without a cache',
  );
  assert.equal(
    cachedAnswer(
      scripted,
      receipted(6, () => 2000),
    ),
    undefined,
    'an endpoint that keeps the start of a request and none of the conversation',
  );
  assert.equal(
    cachedAnswer(
      scripted,
      receipted(6, (index) => (index === 5 ? 0 : hit(index))),
    )?.id,
    'read-5',
    'one step that reached a machine with nothing cached is no endpoint without a cache',
  );
  assert.equal(
    cachedAnswer(
      scripted,
      receipted(6, (index) => (index < 2 ? hit(index) : 0)),
    ),
    undefined,
    'the four latest answers read nothing',
  );
  // What an endpoint wrote at a breakpoint is what the next request reads
  const written = receipted(2, () => 0);
  written[3] = {
    ...written[3]!,
    usage: { ...written[3]!.usage!, cache_write_tokens: 20000 },
  };
  assert.equal(cachedAnswer(scripted, written)?.id, 'read-1');
  // A stopped step's counts are estimates
  const stopped = receipted(3, hit);
  stopped[5] = { ...stopped[5]!, interrupted: true };
  assert.equal(cachedAnswer(scripted, stopped)?.id, 'read-1');
  // Another connection's endpoint holds nothing of what this one was sent
  assert.equal(cachedAnswer(named('another'), receipted(3, hit)), undefined);
  const switched = [
    ...receipted(3, hit, 'earlier'),
    ...receipted(1, () => 0).slice(1),
  ];
  assert.equal(cachedAnswer(named('earlier'), switched), undefined);
  assert.equal(
    cachedAnswer(scripted, switched),
    switched.at(-2),
    "the earlier model's answers say nothing of this one's endpoint",
  );
});

test('old tool output is cut only when that throws away no cache the endpoint would read, or when nothing else makes the room', (t) =>
  unlessSet(async () => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 3) });
    const root = scratch(t);
    const store = new CheckpointStore(root);
    cleanup(t, () => store.close());
    const model = new ScriptedModel();
    const signal = new AbortController().signal;
    // Six results of 10,000 tokens each: two of them are older than the 40,000 tokens that stay
    assert.equal(
      nextPruneState(receipted(6, hit), emptyContextState()).prunedIds.length,
      2,
    );
    assert.equal(
      nextPruneState(receipted(6, hit), emptyContextState(), {
        cacheWarm: true,
      }).prunedIds.length,
      0,
    );
    // The same conversation as a session's next request finds it, this long after its last answer
    let asked = 0;
    const pruned = async (
      messages: Message[],
      options: {
        idle?: number;
        autoCompact?: boolean;
        contextWindow?: number;
      } = {},
    ) => {
      const session = store.create(root, 'test');
      store.append(session.id, messages);
      t.mock.timers.setTime(Date.now() + (options.idle ?? 0));
      const manager = new ContextManager(store, join(root, 'data'), {
        contextWindow: options.contextWindow ?? 400000,
        prune: { protectTokens: 40000 },
        autoCompact: options.autoCompact,
        // A compaction that a hook stops: only pruning is left to make room
        compactHooks: {
          before: async () => {
            asked++;
            return { blocked: 'not in this test', instructions: '' };
          },
          after: async () => {},
        },
      });
      const sent = await manager.prepare(session.id, model, '', [], signal);
      const ids = store.contextState(session.id).prunedIds;
      assert.equal(
        sent.filter((message) => /pruned to free context/.test(message.content))
          .length,
        ids.length,
      );
      return ids.length;
    };
    assert.equal(
      await pruned(receipted(6, hit)),
      0,
      'the endpoint reads the conversation from its cache',
    );
    assert.equal(
      await pruned(receipted(6, () => 0)),
      2,
      'the endpoint reads nothing from a cache',
    );
    assert.equal(
      await pruned(receipted(6, () => 2000)),
      2,
      'the endpoint keeps the start of a request only',
    );
    assert.equal(
      await pruned(receipted(6, hit, 'another')),
      2,
      'the next request goes to another connection',
    );
    assert.equal(
      await pruned(receipted(6, hit), { autoCompact: false }),
      2,
      'without automatic compaction nothing else makes room',
    );
    assert.equal(
      await pruned(receipted(6, hit), {
        idle: PROMPT_CACHE_LIFETIME_MS - 1000,
      }),
      0,
    );
    assert.equal(
      await pruned(receipted(6, hit), { idle: PROMPT_CACHE_LIFETIME_MS }),
      2,
      'no endpoint keeps an unread prefix that long',
    );
    assert.equal(asked, 0, 'none of these needed a compaction');
    // A window the conversation fits only without its two oldest results
    const narrow = { contextWindow: 160000 };
    const whole = requestBudget(
      model,
      { system: '', tools: [], messages: receipted(6, hit) },
      narrow.contextWindow,
    );
    assert.equal(whole.fits, false);
    assert.equal(
      await pruned(receipted(6, hit), narrow),
      2,
      'the compaction was stopped, and the request does not fit: the cache is beside the point',
    );
    assert.equal(asked, 1, 'compaction is asked first');
    // What is left when even that makes too little room
    await assert.rejects(
      pruned(receipted(6, hit), { contextWindow: 100000 }),
      BudgetExceeded,
    );
  }));
test('a response stopped for repeating itself in an older session is read without its repeats, by a request and by a summary, and stays whole in history', async (t) => {
  const root = scratch(t);
  const store = new CheckpointStore(root);
  cleanup(t, () => store.close());
  const session = store.create(root, 'test');
  const round =
    'The login takes a client certificate. Import the client CA before the next try.\n\n';
  const looping = `Reading the manual first.\n\n${round.repeat(11)}`;
  const stopped: Message = {
    id: 'stopped',
    role: 'assistant',
    content: looping,
    completion: { reason: 'missing', client_stop: 'repetition' },
    truncated: true,
  };
  // As a session stored before this was: the stopped response, and no note after it
  store.append(session.id, [
    { id: 'user', role: 'user', content: 'go' },
    stopped,
    { id: 'again', role: 'user', content: 'continue' },
  ]);
  const before = digest(store.messages(session.id));
  const manager = new ContextManager(store, join(root, 'data'), {
    autoCompact: false,
  });
  const projected = await manager.prepare(
    session.id,
    new ScriptedModel(),
    '',
    [],
    new AbortController().signal,
  );
  const sent = projected.find((message) => message.id === 'stopped')!;
  assert.ok(sent.content.startsWith('Reading the manual first.'));
  assert.equal(sent.content.split('Import the client CA').length - 1, 1);
  assert.deepEqual(sent.completion, stopped.completion);
  // Every request reads it the same way, and history is not touched
  const again = await manager.prepare(
    session.id,
    new ScriptedModel(),
    '',
    [],
    new AbortController().signal,
  );
  assert.equal(
    again.find((message) => message.id === 'stopped')!.content,
    sent.content,
  );
  assert.equal(digest(store.messages(session.id)), before);

  const transcript = summaryTranscript(stopped);
  assert.equal(transcript.split('Import the client CA').length - 1, 1);
  assert.match(transcript, /\[incomplete response: stopped after repeating\]/);
});

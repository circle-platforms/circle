import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CheckpointStore } from '../src/checkpoint_store.js';
import { filesNamedIn } from '../src/conversation_files.js';
import { ContextManager } from '../src/context_middleware.js';
import { planPath } from '../src/plan_file.js';
import { defaultRunOptions, type RunOptions } from '../src/run_options.js';
import { AgentRuntime } from '../src/runtime.js';
import { toSessionBundle } from '../src/session_export.js';
import { newGoal, PAUSE_REASONS, pausedGoal } from '../src/session_goal.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';
import { cleanup, scratch, isolatedRuntimeOptions } from './helpers.js';

const FOLDERS = ['large_tool_results', 'conversation_history'];
const signal = new AbortController().signal;
/** Too long for a request, and different for each conversation. */
const printed = (id: string) => `${id} printed\n`.padEnd(100).repeat(850);

function setup(t: TestContext) {
  const home = scratch(t);
  const workspace = scratch(t);
  const summary = { id: 'summary', role: 'assistant', content: 'done so far' };
  const model = new ScriptedModel(
    Array.from({ length: 8 }, () => ({ message: { ...summary } as Message })),
  );
  const open = (session?: string, run?: RunOptions) => {
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        ...(session ? { session } : {}),
        ...(run ? { run } : {}),
        settings: defaultSettings(),
        model,
        headless: true,
      }),
    );
    cleanup(t, () => runtime.close());
    return runtime;
  };
  /** A tool of the conversation printed much, and a summary took the place of what was said. */
  const work = async (runtime: AgentRuntime, id = runtime.session.id) => {
    const call = `call-${id}`;
    const context = new ContextManager(
      runtime.store,
      runtime.sandbox.offloadRoot!,
      { contextWindow: 30_000 },
    );
    runtime.store.append(id, [
      { id: `first-${id}`, role: 'user', content: 'first' },
      { id: `did-${id}`, role: 'assistant', content: 'did it. '.repeat(3000) },
      { id: `go-${id}`, role: 'user', content: 'go' },
      {
        id: `ask-${id}`,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: call, name: 'execute', args: {} }],
      },
      {
        id: `result-${id}`,
        role: 'tool',
        name: 'execute',
        tool_call_id: call,
        content: printed(id),
      },
    ]);
    await context.prepare(id, model, '', [], signal);
    await context.compact(id, model, signal);
  };
  /** A later summary fails. It has saved the messages it was to replace. */
  const fail = async (runtime: AgentRuntime) => {
    runtime.store.append(runtime.session.id, [
      { id: 'again', role: 'user', content: 'again' },
      { id: 'did', role: 'assistant', content: 'did it. '.repeat(3000) },
      { id: 'more', role: 'user', content: 'more' },
      { id: 'did more', role: 'assistant', content: 'did it' },
    ]);
    const context = new ContextManager(
      runtime.store,
      runtime.sandbox.offloadRoot!,
      { contextWindow: 30_000 },
    );
    const nothing = new ScriptedModel([]);
    await assert.rejects(context.compact(runtime.session.id, nothing, signal));
  };
  const files = (project: string) =>
    FOLDERS.flatMap((folder) =>
      existsSync(join(project, folder))
        ? readdirSync(join(project, folder)).map((name) => `${folder}/${name}`)
        : [],
    ).sort();
  return { workspace, model, open, work, fail, files };
}

test('a deleted conversation takes its long results and the messages its summaries replaced with it, with those of its subagents and from every project', async (t) => {
  const f = setup(t);
  const other = f.open();
  await f.work(other);
  const project = other.sandbox.offloadRoot!;
  const kept = f.files(project);
  assert.equal(kept.length, 2);
  const runtime = f.open();
  const { store, session } = runtime;
  const subagent = store.create(f.workspace, 'm', 'one', undefined, session.id);
  await f.work(runtime);
  await f.work(runtime, subagent.id);
  // As of a version that kept no record of a summary beside it
  (store as unknown as { db: DatabaseSync }).db
    .prepare('DELETE FROM compaction_operations WHERE session_id = ?')
    .run(subagent.id);
  assert.equal(f.files(project).length, 6);
  await f.fail(runtime);
  assert.equal(f.files(project).length, 7);
  // It worked in another project before
  const before = join(dirname(project), 'before');
  await new ContextManager(store, before).prepare(
    session.id,
    f.model,
    '',
    [],
    signal,
  );
  assert.equal(f.files(before).length, 2);
  await runtime.deleteSession();
  assert.deepEqual(f.files(project), kept);
  assert.deepEqual(f.files(before), []);
});

test('the files a copy of a conversation shares with it stay until the last of the two is deleted, whichever goes first', async (t) => {
  const f = setup(t);
  for (const order of ['original', 'copy']) {
    const runtime = f.open();
    const { store, session } = runtime;
    // What a subagent put aside only its own record lists, and nothing writes it again
    const subagent = store.create(
      f.workspace,
      'm',
      'one',
      undefined,
      session.id,
    );
    await f.work(runtime);
    await f.work(runtime, subagent.id);
    store.setContextState(session.id, {
      ...store.contextState(session.id),
      subagentSessionIds: [subagent.id],
    });
    await f.fail(runtime);
    const project = runtime.sandbox.offloadRoot!;
    const files = f.files(project);
    assert.equal(files.length, 5);
    const other = f.open(store.fork(session.id, f.workspace).id);
    const [first, last] =
      order === 'original' ? [runtime, other] : [other, runtime];
    await first.deleteSession();
    assert.deepEqual(f.files(project), files, order);
    await last.deleteSession();
    assert.deepEqual(f.files(project), [], order);
  }
});

test('files that conversations name of each other go when both go in one step', async (t) => {
  const f = setup(t);
  const [first, second] = [f.open(), f.open()];
  await f.work(first);
  await f.work(second);
  const project = first.sandbox.offloadRoot!;
  const files = f.files(project);
  assert.equal(files.length, 4);
  const tell = (runtime: AgentRuntime, id: string) =>
    runtime.store.append(runtime.session.id, [
      { id, role: 'user', content: files.map((file) => `/${file}`).join() },
    ]);
  tell(first, 'of the second');
  tell(second, 'of the first');
  await second.close();
  first.options.beforeDelete = async () => [second.session.id];
  await first.deleteSession();
  assert.deepEqual(f.files(project), []);
});

test('an import beside the conversation it was exported from keeps the messages its summary replaced in a file of its own, as the text of some was left out', async (t) => {
  const f = setup(t);
  const first = f.open();
  first.store.append(first.session.id, [
    {
      id: 'rules',
      role: 'user',
      internal: 'instructions',
      content: 'Write tests first.',
    },
  ]);
  await f.work(first);
  const project = first.sandbox.offloadRoot!;
  const before = f.files(project);
  const bundle = toSessionBundle(first.store, first.session.id);
  const goesOn = async (runtime: AgentRuntime) =>
    assert.equal((await runtime.harness.run('go on')).answer, 'done so far');
  for (const words of ['once', 'again']) {
    const imported = f.open();
    await imported.importSession(bundle);
    await goesOn(imported);
    assert.equal(f.files(project).length, before.length + 1, words);
    await goesOn(first);
    await imported.deleteSession();
    assert.deepEqual(f.files(project), before);
  }
});

test('a file stays while another conversation names it in passing, also far down a long history and beside pictures', async (t) => {
  const f = setup(t);
  const [first, second] = [f.open(), f.open()];
  await f.work(first);
  const project = first.sandbox.offloadRoot!;
  const [replaced, result] = f.files(project);
  second.store.append(
    second.session.id,
    Array.from({ length: 2500 }, (_, i) => ({
      id: `said-${i}`,
      role: 'user' as const,
      content: i % 500 ? 'more' : 'picture'.repeat(100_000),
    })),
  );
  // Circle tells the model of a server's result in the answer of the call, or in a notice
  const own = ['c', 'd'].map((char) => {
    const file = `large_tool_results/${char.repeat(24)}.txt`;
    writeFileSync(join(project, file), 'the result');
    return file;
  });
  const kept = (file: string) => `so it was kept in full in /${file}. Read`;
  second.store.append(second.session.id, [
    {
      id: 'ask',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'call', name: 'mcp__lab__read', args: {} }],
    },
    {
      id: 'answer',
      role: 'tool',
      tool_call_id: 'call',
      name: 'mcp__lab__read',
      content: `${kept(own[0]!)} it. See also /${result}`,
    },
    {
      id: 'notice',
      role: 'user',
      internal: 'job_notice',
      content: kept(own[1]!),
    },
    { id: 'read', role: 'user', content: `What is this? ${kept(result!)}` },
  ]);
  await first.deleteSession();
  assert.deepEqual(new Set(f.files(project)), new Set([result, ...own]));
  assert.notEqual(replaced, result);
  // Nor does it go with one that it was not made for: its own can be in memory only
  await second.deleteSession();
  assert.deepEqual(f.files(project), [result]);
});

test('a picture goes with the last conversation that was told of it, and not with one that only met it in a list', async (t) => {
  const f = setup(t);
  for (const order of ['original', 'copy']) {
    const runtime = f.open();
    const { store, session } = runtime;
    const project = runtime.sandbox.offloadRoot!;
    const picture = (folder: string, name: string) => {
      mkdirSync(join(project, folder), { recursive: true });
      writeFileSync(join(project, folder, name), 'a picture');
      return join(project, folder, name);
    };
    const time = '2026-12-24T13-52-02-90';
    const own = {
      pasted: picture('pasted_images', `${time}1Z.png`),
      sent: picture('images', `${'a1'.repeat(8)}.jpg`),
      screen: picture('screenshots', `${time}2Z.png`),
      page: picture('screenshots', `${time}3Z-browser.png`),
    };
    // Of a conversation that is only in memory, or that was not told of it yet
    const others = picture('screenshots', `${time}4Z.png`);
    const answer = (name: string, content: string): Message[] => [
      {
        id: `ask-${name}`,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: name, name, args: {} }],
      },
      { id: name, role: 'tool', tool_call_id: name, name, content },
    ];
    store.append(session.id, [
      { id: 'pasted', role: 'user', content: `look at @${own.pasted}` },
      {
        id: 'sent',
        role: 'user',
        content: `and this\n\n[Images this model does not read, saved as files: ${own.sent}]`,
      },
      ...answer('screenshot', `Screenshot of it, saved as ${own.screen}.`),
      ...answer('browser_screenshot', `The picture is saved as ${own.page}.`),
      ...answer('execute', `${own.screen}\n${others}`),
    ]);
    const copy = f.open(store.fork(session.id, f.workspace).id);
    const [first, last] =
      order === 'original' ? [runtime, copy] : [copy, runtime];
    const left = () => [...Object.values(own), others].filter(existsSync);
    await first.deleteSession();
    assert.deepEqual(left(), [...Object.values(own), others], order);
    await last.deleteSession();
    assert.deepEqual(left(), [others], order);
  }
});

test('a picture is not a conversation’s own because a command of a person lists it, a file they name does, or a text they import', async (t) => {
  const f = setup(t);
  const runtime = f.open();
  const { store, session } = runtime;
  const project = runtime.sandbox.offloadRoot!;
  const time = '2026-12-24T13-52-02-90';
  const at = (folder: string, name: string) => {
    mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, folder, name), 'a picture');
    return join(project, folder, name);
  };
  const others = [1, 2, 3, 4, 6].map((n) =>
    at('pasted_images', `${time}${n}Z.png`),
  );
  const [listed, inlined, imported, spoken, taught] = others;
  const written = at('images', `${'b2'.repeat(8)}.png`);
  const goal = at('pasted_images', `${time}5Z.png`);
  const given = at('pasted_images', `${time}7Z.png`);
  const loop = at('images', `${'c3'.repeat(8)}.png`);
  const typed = 'see @notes.md';
  const note = `<file path="notes.md">\n@${inlined}\n</file>`;
  store.append(session.id, [
    {
      id: 'listed',
      role: 'user',
      content: `$ ls\n@${listed}\n${written}`,
      shell: { command: 'ls', output: `@${listed}`, exit_code: 0 },
    },
    {
      id: 'inlined',
      role: 'user',
      content: `${typed}\n\n${note}`,
      inlined: {
        start: typed.length,
        end: typed.length + 2 + note.length,
        paths: ['notes.md'],
      },
    },
    { id: 'imported', role: 'user', content: `saved as ${imported}` },
    {
      id: 'spoken',
      role: 'user',
      internal: 'hook_notice',
      content: `@${spoken}`,
    },
    { id: 'goal', role: 'user', internal: 'goal', content: `like @${goal}` },
    {
      id: 'skill',
      role: 'user',
      internal: 'skill',
      content: `[Circle system] Skill \`design\` loaded via /skill.\nUser arguments: make it look\nlike @${given}\nFollow it for subsequent requests until the user says otherwise.\n\nas in @${taught}`,
    },
    {
      id: 'loop',
      role: 'user',
      internal: 'loop',
      content: `again\n\n[Images this model does not read, saved as files: ${loop}]\n\n[Not attached: x.png (no such file)]`,
    },
  ]);
  await runtime.deleteSession();
  const all = [...others, written, goal, loop, given];
  assert.deepEqual(all.filter(existsSync), [...others, written]);
});

test('a picture is known by its whole path, also where backslashes stand in it', () => {
  const name = '2026-12-24T13-52-02-901Z-browser.png';
  const path = `C:\\Users\\me\\.circle\\projects\\app-1\\screenshots\\${name}`;
  for (const text of [path, JSON.stringify({ content: `saved as ${path}.` })])
    assert.deepEqual(filesNamedIn(text), [`/screenshots/${name}`]);
  // A run and a long result too, also as a path from the folder they are in
  const [run, result, history] = [
    'workflow_runs/w1234abcd',
    `large_tool_results/${'a1'.repeat(12)}.txt`,
    `conversation_history/${'b2'.repeat(12)}.jsonl`,
  ];
  for (const [text, file] of [
    [`read ${run}`, run],
    [`${run}/result.txt`.replaceAll('/', '\\'), run],
    [result, result],
    [`C:/a/${history}`.replaceAll('/', '\\'), history],
  ])
    for (const written of [text!, JSON.stringify({ content: `\n${text}` })])
      assert.deepEqual(filesNamedIn(written), [`/${file}`], written);
  // A list of a folder, of which a new line or a tab stands before the names
  const list = `screenshots/${name}\nscreenshots/${name}\tscreenshots/${name}`;
  for (const text of [list, JSON.stringify({ content: list })])
    assert.equal(filesNamedIn(text).length, 3);
  assert.deepEqual(
    filesNamedIn('docs/images/logo.png and screenshots/a.png'),
    [],
  );
});

test('looking for who names a file lets other work have its turn', async (t) => {
  const f = setup(t);
  const { store, session } = f.open();
  // As messages with pictures are
  store.append(
    session.id,
    Array.from({ length: 20 }, (_, i) => ({
      id: `said-${i}`,
      role: 'user' as const,
      content: 'x'.repeat(2_000_000),
    })),
  );
  let turns = 0;
  const others = async () => {
    for (; turns >= 0; turns++) await nextTurn();
  };
  void others();
  // After each message, however fast it is read
  store.atOnce = 0;
  const named = await store.namedFiles(new Set(['/large_tool_results/x']));
  const had = turns;
  turns = Number.NEGATIVE_INFINITY;
  assert.equal(named.size, 0);
  assert.ok(had >= 20, `${had} turns`);
});

test('a deletion does not look through the whole history for each message', (t) => {
  const home = scratch(t);
  new CheckpointStore(home).close();
  const db = new DatabaseSync(join(home, 'circle.sqlite'));
  cleanup(t, () => db.close());
  const plan = db
    .prepare('EXPLAIN QUERY PLAN SELECT id FROM checkpoints WHERE parent = ?')
    .all('one');
  assert.match(String(plan[0]!.detail), /USING INDEX checkpoints_parent/);
});

test('a picture stays that a message waiting in another conversation names, or its goal', async (t) => {
  const f = setup(t);
  for (const [at, waits] of ['message', 'goal'].entries()) {
    const [first, second] = [f.open(), f.open()];
    const folder = join(first.sandbox.offloadRoot!, 'pasted_images');
    mkdirSync(folder, { recursive: true });
    const [named, own] = [1, 2].map((n) =>
      join(folder, `2026-12-24T13-52-0${at}-90${n}Z.png`),
    ) as [string, string];
    for (const path of [named, own]) writeFileSync(path, 'a picture');
    first.store.append(first.session.id, [
      {
        id: `sent before the ${waits}`,
        role: 'user',
        content: `@${named} @${own}`,
      },
    ]);
    const { store, session } = second;
    const text = `and @${named}`;
    if (waits === 'goal')
      store.setGoal(
        session.id,
        pausedGoal(newGoal(text), 'user', PAUSE_REASONS.user),
      );
    else
      store.inputs.enqueue(session.id, 'epoch', 'followUp', {
        text,
        display: text,
      });
    await first.deleteSession();
    assert.deepEqual([named, own].map(existsSync), [true, false], waits);
  }
});

test('a picture stays that a message names which was sent from the queue while who names it was looked for', async (t) => {
  const f = setup(t);
  const [first, second] = [f.open(), f.open()];
  const folder = join(first.sandbox.offloadRoot!, 'pasted_images');
  const picture = join(folder, '2026-12-24T13-52-02-901Z.png');
  mkdirSync(folder, { recursive: true });
  writeFileSync(picture, 'a picture');
  const text = `look at @${picture}`;
  first.store.append(first.session.id, [
    { id: 'sent', role: 'user', content: text },
  ]);
  const { store, session } = second;
  const waits = { text, display: text };
  const { id } = store.inputs.enqueue(session.id, 'now', 'followUp', waits);
  // The turn of the second one ends after any of the tables has been read but the messages
  const search = first.store as unknown as {
    eachWith: (texts: readonly string[], ...more: unknown[]) => Promise<void>;
  };
  const each = search.eachWith.bind(search);
  let read = '';
  search.eachWith = async (texts, ...more) => {
    if (
      read !== 'checkpoints' &&
      store.inputs.list(session.id, 'queued').length
    )
      if (read)
        store.appendInput(session.id, id, 'now', {
          id,
          role: 'user',
          content: text,
        });
    await each(texts, ...more);
    read = texts[0]!;
  };
  await first.deleteSession();
  assert.equal(store.messages(session.id).length, 1);
  assert.equal(existsSync(picture), true);
});

test('files stay when it cannot be told who else names them, and the plan goes from every project', async (t) => {
  const f = setup(t);
  const runtime = f.open();
  await f.work(runtime);
  const project = runtime.sandbox.offloadRoot!;
  const files = f.files(project);
  const plans = [project, join(dirname(project), 'before')].map((folder) =>
    planPath(folder, runtime.session.id),
  );
  for (const plan of plans) {
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, 'a plan');
  }
  runtime.store.namedFiles = () => Promise.reject(new Error('busy'));
  await runtime.deleteSession();
  assert.deepEqual(f.files(project), files);
  assert.deepEqual(plans.map(existsSync), [false, false]);
});

test('a conversation that is only in memory leaves the files of the saved ones alone when it is deleted', async (t) => {
  const f = setup(t);
  const saved = f.open();
  await f.work(saved);
  const project = saved.sandbox.offloadRoot!;
  const files = f.files(project);
  const memory = f.open(undefined, {
    ...defaultRunOptions(),
    no_session: true,
  });
  await f.work(memory);
  memory.store.append(memory.session.id, [
    { id: 'read', role: 'user', content: `read /${files[1]}` },
  ]);
  assert.equal(f.files(project).length, 4);
  await memory.deleteSession();
  assert.deepEqual(f.files(project), files);
});

// The bot host as the Hub's contract uses it (ChatOperationV2): the list a window pages through, the decisions, where a
// request stands, the limit on runs at once, what a frame says of its member, and the requests a restart cuts off.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BotError,
  RemoteBot,
  type BotCompleteFn,
  type RemoteModel,
} from '../src/remote_bot.js';
import { collectMemberDeliverables } from '../src/remote_bot_runtime.js';
import { cleanup, scratch, until } from './helpers.js';

type TestContext = Parameters<typeof scratch>[0];

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-hub-contract-key',
};

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return {
    open,
    wait: (signal: AbortSignal) =>
      Promise.race([
        opened,
        new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        ),
      ]),
  };
}

function host(
  t: TestContext,
  complete?: BotCompleteFn,
  home = scratch(t, 'hub-contract-'),
) {
  const bot = new RemoteBot(home, complete);
  cleanup(t, () => bot.close());
  return { bot, home };
}

type Run = (owner: string, op: Record<string, unknown>) => any;
const runner =
  (bot: RemoteBot): Run =>
  (owner, op) =>
    bot.run(owner, op as never, config);

const discover = (run: Run, owner: string): { id: string; current: string } =>
  run(owner, { action: 'discover' });

const history = (run: Run, owner: string, conversation: string) =>
  run(owner, { action: 'history', conversation, after: 0 }) as {
    events: { role: string; code?: string; text: string; request: string }[];
    approvals: { id: string; status: string; toolName: string }[];
    deliverables: { name: string; sha256: string }[];
    queued: { request: string; text: string; queue_position?: number }[];
    status: string;
    queue_position: number | null;
    pending_interaction: { id: string; kind: string } | null;
    active: { request: string } | null;
  };

const said = (events: { role: string; text: string }[]) =>
  events.filter((e) => e.role !== 'notice').map((e) => e.text);

test('list_conversations pages through the conversations of a member by a cursor, and finds by words and by mind map', (t) => {
  const { bot } = host(t, async () => 'ok');
  const run = runner(bot);
  const { current: first } = discover(run, 'alice');
  const made = [first];
  for (let i = 0; i < 4; i++)
    made.push(
      run('alice', { action: 'new', request: randomUUID() }).conversation,
    );
  discover(run, 'bob');
  // A conversation of its own time and its own mind maps each
  made.forEach((id, index) => {
    bot.db
      .prepare(
        'UPDATE conversation_meta SET title=?, updated_at=?, mindmaps=? WHERE conversation=?',
      )
      .run(
        'topic ' + index,
        '2026-05-0' + (index + 1) + 'T00:00:00.000Z',
        JSON.stringify(index % 2 ? ['login.km'] : ['payment.km']),
        id,
      );
  });
  const newestFirst = [...made].reverse();
  const one = run('alice', { action: 'list_conversations', limit: 2 });
  assert.equal(
    one.current,
    made.at(-1),
    'the current one is the last he opened',
  );
  assert.deepEqual(
    one.conversations.map((c: { id: string }) => c.id),
    newestFirst.slice(0, 2),
  );
  assert.ok(typeof one.nextCursor === 'string');
  const two = run('alice', {
    action: 'list_conversations',
    limit: 2,
    cursor: one.nextCursor,
  });
  const three = run('alice', {
    action: 'list_conversations',
    limit: 2,
    cursor: two.nextCursor,
  });
  assert.deepEqual(
    [...one.conversations, ...two.conversations, ...three.conversations].map(
      (c: { id: string }) => c.id,
    ),
    newestFirst,
  );
  assert.equal(three.nextCursor, undefined, 'the last page says no more');
  // One that is changed after he saw a page is not shown twice
  bot.db
    .prepare('UPDATE conversation_meta SET updated_at=? WHERE conversation=?')
    .run('2026-06-01T00:00:00.000Z', made[0]!);
  const rest = run('alice', {
    action: 'list_conversations',
    limit: 2,
    cursor: one.nextCursor,
  });
  assert.deepEqual(
    rest.conversations.map((c: { id: string }) => c.id),
    newestFirst.slice(2, 4),
  );
  assert.deepEqual(
    run('alice', {
      action: 'list_conversations',
      mindmap: 'login',
    }).conversations.map((c: { id: string }) => c.id),
    [made[3], made[1]],
  );
  assert.deepEqual(
    run('alice', {
      action: 'list_conversations',
      query: 'topic 2',
    }).conversations.map((c: { id: string }) => c.id),
    [made[2]],
  );
  assert.equal(
    run('bob', { action: 'list_conversations' }).conversations.length,
    1,
    'the conversations of another member are not in his list',
  );
  assert.throws(
    () =>
      run('alice', { action: 'list_conversations', cursor: 'not a cursor' }),
    (error: unknown) => error instanceof BotError && error.status === 400,
  );
});

test('decide: an approval is decided by its member alone, the same decision again is the same answer, another is refused', async (t) => {
  const asked = gate();
  const decisions: string[] = [];
  const { bot } = host(t, async (_h, _c, _m, _s, _t, _test, control) => {
    asked.open();
    decisions.push(
      await control!.requestApproval('execute', 'run the check', {
        command: 'check',
      }),
    );
    return 'outcome ' + decisions.at(-1);
  });
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  run('alice', { action: 'set_mode', conversation: current, mode: 'manual' });
  run('alice', {
    action: 'send',
    conversation: current,
    request: randomUUID(),
    text: 'go',
  });
  await until(() => history(run, 'alice', current).approvals.length > 0, {
    label: 'the approval to wait',
  });
  const card = history(run, 'alice', current).approvals[0]!;
  assert.equal(card.status, 'pending');
  const waiting = history(run, 'alice', current);
  assert.equal(waiting.status, 'awaiting_decision');
  assert.deepEqual(waiting.pending_interaction?.id, card.id);
  const decide = (owner: string, decision: string) =>
    run(owner, {
      action: 'decide',
      conversation: current,
      interactionId: card.id,
      decision,
    });
  // Not his conversation: nothing is known of it, and nothing is decided
  assert.throws(
    () => decide('bob', 'allow_once'),
    (error: unknown) => error instanceof BotError && error.status === 404,
  );
  assert.equal(history(run, 'alice', current).approvals[0]!.status, 'pending');
  const first = decide('alice', 'allow_once');
  assert.equal(first.status, 'approved');
  assert.deepEqual(decide('alice', 'allow_once'), first);
  assert.throws(
    () => decide('alice', 'deny'),
    (error: unknown) => error instanceof BotError && error.status === 409,
  );
  await until(
    () =>
      said(history(run, 'alice', current).events).includes('outcome approve'),
    {
      label: 'the bot to go on',
    },
  );
  assert.deepEqual(decisions, ['approve']);
});

test('decide: allow_session is an always, deny a rejection, and an approval that is not there is not found', async (t) => {
  const seen: string[] = [];
  const { bot } = host(t, async (_h, _c, messages, _s, _t, _test, control) => {
    seen.push(await control!.requestApproval('execute', 'run', {}));
    return 'done ' + messages.at(-1)!.content;
  });
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  run('alice', { action: 'set_mode', conversation: current, mode: 'manual' });
  for (const [text, wire] of [
    ['one', 'allow_session'],
    ['two', 'deny'],
  ] as const) {
    run('alice', {
      action: 'send',
      conversation: current,
      request: randomUUID(),
      text,
    });
    await until(
      () =>
        history(run, 'alice', current).approvals.some(
          (a) => a.status === 'pending',
        ),
      { label: 'an approval for ' + text },
    );
    const card = history(run, 'alice', current).approvals.find(
      (a) => a.status === 'pending',
    )!;
    run('alice', {
      action: 'decide',
      conversation: current,
      interactionId: card.id,
      decision: wire,
    });
    await until(
      () =>
        said(history(run, 'alice', current).events).includes('done ' + text),
      {
        label: 'the reply to ' + text,
      },
    );
  }
  assert.deepEqual(seen, ['always', 'reject']);
  assert.throws(
    () =>
      run('alice', {
        action: 'decide',
        conversation: current,
        interactionId: 'no-such-approval',
        decision: 'allow_once',
      }),
    (error: unknown) => error instanceof BotError && error.status === 404,
  );
});

test('decide with an answer answers the open question once, and only his', async (t) => {
  let calls = 0;
  const messagesSeen: { role: string; content: string }[][] = [];
  const { bot } = host(t, async (_h, _c, messages) => {
    messagesSeen.push(messages.map(({ role, content }) => ({ role, content })));
    if (++calls === 1)
      return {
        text: 'Which case?',
        call: {
          id: 'ask-1',
          name: 'question',
          args: { questions: [{ question: 'Which case?' }] },
        },
      };
    return 'compiling';
  });
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  run('alice', {
    action: 'send',
    conversation: current,
    request: randomUUID(),
    text: 'compile',
  });
  await until(
    () =>
      history(run, 'alice', current).pending_interaction?.kind === 'question',
    {
      label: 'the question to wait',
    },
  );
  const question = history(run, 'alice', current).pending_interaction!.id;
  const answer = {
    action: 'decide',
    conversation: current,
    interactionId: question,
    decision: 'answer',
    answers: { 'Which case?': ['case 42'] },
  };
  assert.throws(
    () => run('bob', answer),
    (error: unknown) => error instanceof BotError && error.status === 404,
  );
  assert.throws(
    () => run('alice', { ...answer, interactionId: 'another' }),
    (error: unknown) => error instanceof BotError && error.status === 404,
  );
  const sent = run('alice', answer);
  assert.deepEqual(
    run('alice', answer),
    sent,
    'the same answer again is the same message',
  );
  await until(
    () => said(history(run, 'alice', current).events).includes('compiling'),
    {
      label: 'the bot to go on',
    },
  );
  assert.equal(
    history(run, 'alice', current).events.filter((e) => e.text === 'case 42')
      .length,
    1,
  );
  assert.equal(
    messagesSeen[1]!.find((m) => m.role === 'tool')?.content,
    'case 42',
  );
});

test('where a request stands: the place of what waits, the limit, and only his own are told', async (t) => {
  const hold = gate();
  const { bot } = host(t, async (_h, _c, messages, signal) => {
    await hold.wait(signal);
    return 'done ' + messages.at(-1)!.content;
  });
  cleanup(t, () => hold.open());
  const run = runner(bot);
  const alice = discover(run, 'alice').current;
  const bob = discover(run, 'bob').current;
  const carol = discover(run, 'carol').current;
  bot.setConcurrencyLimit(1);
  const send = (owner: string, conversation: string, text: string) =>
    run(owner, { action: 'send', conversation, request: randomUUID(), text });
  assert.deepEqual(Object.keys(send('alice', alice, 'one')), ['request']);
  const second = send('bob', bob, 'two');
  const third = send('carol', carol, 'three');
  assert.deepEqual(
    [second.queued, second.queue_position, third.queue_position],
    [true, 1, 2],
  );
  assert.deepEqual(run('bob', { action: 'queue_status', conversation: bob }), {
    conversation: bob,
    status: 'queued',
    queue_position: 1,
    concurrency_limit: 1,
  });
  assert.equal(
    run('alice', { action: 'queue_status', conversation: alice }).status,
    'running',
  );
  assert.deepEqual(run('bob', { action: 'queue_status' }), {
    conversation: null,
    running: 0,
    waiting: 1,
    concurrency_limit: 1,
  });
  assert.throws(
    () => run('bob', { action: 'queue_status', conversation: alice }),
    (error: unknown) => error instanceof BotError && error.status === 404,
  );
  const waiting = history(run, 'carol', carol);
  assert.deepEqual(
    [waiting.status, waiting.queue_position, waiting.queued[0]?.queue_position],
    ['queued', 2, 2],
  );
  assert.doesNotMatch(JSON.stringify(waiting), /one|two/);
  // The Hub raises the limit: what waits goes on, oldest first
  bot.setConcurrencyLimit(3);
  hold.open();
  await until(
    () => said(history(run, 'carol', carol).events).includes('done three'),
    {
      label: 'the third to be answered',
    },
  );
  assert.equal(history(run, 'carol', carol).status, 'idle');
});

test('the limit the Hub gave is kept over a restart, and a frame brings it with the workspace of its member', async (t) => {
  const home = scratch(t, 'hub-limit-');
  const first = new RemoteBot(home);
  first.noteContext('alice', { concurrencyLimit: 2 });
  await first.close();
  const again = new RemoteBot(home, async () => 'ok');
  cleanup(t, () => again.close());
  const run = runner(again);
  const { current } = discover(run, 'alice');
  // The limit is read back: a reply that waits for nothing still says the limit holds
  assert.deepEqual(run('alice', { action: 'queue_status' }), {
    conversation: null,
    running: 0,
    waiting: 0,
    concurrency_limit: 2,
  });
  assert.equal(history(run, 'alice', current).status, 'idle');
  const own = again.workspaceOf('alice');
  assert.doesNotThrow(() => again.noteContext('alice', { workspace: own }));
  assert.throws(
    () => again.noteContext('alice', { workspace: again.workspaceOf('bob') }),
    (error: unknown) =>
      error instanceof BotError &&
      error.status === 503 &&
      error.code === 'workspace_mismatch',
  );
  assert.throws(
    () => again.noteContext('alice', { workspace: join(home, 'elsewhere') }),
    (error: unknown) =>
      error instanceof BotError && error.code === 'workspace_mismatch',
  );
});

test('a request the host was stopped in the middle of is not told as stopped, and goes on after the restart without being sent again', async (t) => {
  const home = scratch(t, 'hub-restart-');
  const midway = gate();
  const asked: string[] = [];
  const first = new RemoteBot(home, async (_h, _c, messages, signal) => {
    asked.push('first ' + messages.at(-1)!.content);
    await midway.wait(signal);
    signal.throwIfAborted();
    return 'unreachable';
  });
  const run1 = runner(first);
  const { current } = discover(run1, 'alice');
  const request = randomUUID();
  run1('alice', {
    action: 'send',
    conversation: current,
    request,
    text: 'compile the cases',
  });
  await until(() => asked.length > 0, { label: 'the bot to be at work' });
  await first.close();

  const second = new RemoteBot(home, async (_h, _c, messages) => {
    asked.push(
      'second ' + messages.map((m) => m.role + ':' + m.content).join('|'),
    );
    return 'the compile is done';
  });
  cleanup(t, () => second.close());
  const run2 = runner(second);
  const cut = history(run2, 'alice', current);
  assert.deepEqual(
    cut.events.map((e) => [e.role, e.code]),
    [
      ['user', undefined],
      ['notice', 'host_restarted_interrupted'],
    ],
    'the host that stopped said nothing of it; the next one marks where it was cut',
  );
  assert.equal(cut.status, 'interrupted');
  assert.equal(
    asked.length,
    1,
    'nothing goes on before the model connection is there',
  );
  second.configure(config, 1, true);
  await until(
    () =>
      said(history(run2, 'alice', current).events).includes(
        'the compile is done',
      ),
    {
      label: 'the request to be finished',
    },
  );
  assert.equal(asked[1], 'second user:compile the cases');
  const done = history(run2, 'alice', current);
  assert.equal(done.events.filter((e) => e.role === 'user').length, 1);
  assert.equal(done.status, 'idle');
});

test('a request the member stopped stays stopped when the host restarts', async (t) => {
  const home = scratch(t, 'hub-stopped-');
  const first = new RemoteBot(home, async (_h, _c, _m, signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    signal.throwIfAborted();
    return 'unreachable';
  });
  const run1 = runner(first);
  const { current } = discover(run1, 'alice');
  const request = randomUUID();
  run1('alice', {
    action: 'send',
    conversation: current,
    request,
    text: 'compile',
  });
  await until(() => history(run1, 'alice', current).active !== null, {
    label: 'the bot at work',
  });
  run1('alice', { action: 'stop', conversation: current, request });
  await until(
    () =>
      history(run1, 'alice', current).events.some(
        (e) => e.code === 'reply_stopped',
      ),
    {
      label: 'the stop to show',
    },
  );
  await first.close();
  let calls = 0;
  const second = new RemoteBot(home, async () => {
    calls++;
    return 'unexpected';
  });
  cleanup(t, () => second.close());
  second.configure(config, 1, true);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(calls, 0);
  assert.equal(history(runner(second), 'alice', current).status, 'idle');
});

test('what a restart cut off goes on oldest first and under the limit, each for its member', async (t) => {
  const home = scratch(t, 'hub-order-');
  const stuck = gate();
  const first = new RemoteBot(home, async (_h, _c, _m, signal) => {
    await stuck.wait(signal);
    signal.throwIfAborted();
    return 'unreachable';
  });
  const run1 = runner(first);
  const conversations: Record<string, string> = {};
  for (const owner of ['alice', 'bob', 'carol']) {
    conversations[owner] = discover(run1, owner).current;
    run1(owner, {
      action: 'send',
      conversation: conversations[owner],
      request: randomUUID(),
      text: 'compile for ' + owner,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await first.close();

  const order: string[] = [];
  const release = gate();
  const second = new RemoteBot(
    home,
    async (_h, _c, messages, signal) => {
      order.push(messages.at(-1)!.content);
      await release.wait(signal);
      return 'done: ' + messages.at(-1)!.content;
    },
    { maxConcurrentRuns: 1 },
  );
  cleanup(t, () => second.close());
  cleanup(t, () => release.open());
  second.configure(config, 1, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    order,
    ['compile for alice'],
    'under the limit only the oldest goes on',
  );
  assert.equal(
    history(runner(second), 'bob', conversations.bob!).status,
    'queued',
  );
  release.open();
  await until(() => order.length === 3, { label: 'all three to go on' });
  assert.deepEqual(order, [
    'compile for alice',
    'compile for bob',
    'compile for carol',
  ]);
});

test('a file the bot delivered is put in the own file area of the member, where the Hub serves it, and in no other', async (t) => {
  const stepsOf = (bot: RemoteBot, owner: string, text: string) => {
    const dir = join(bot.workspaceOf(owner), 'deliverables');
    writeFileSync(join(dir, 'cases.txt'), text);
    return collectMemberDeliverables(dir, 'c');
  };
  let deliver!: (items: unknown[]) => void;
  const { bot, home } = host(t, async (_h, _c, _m, _s, _t, _test, control) => {
    deliver = (items) => control!.recordDeliverables!(items as never);
    return 'delivered';
  });
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  discover(run, 'bob');
  run('alice', {
    action: 'send',
    conversation: current,
    request: randomUUID(),
    text: 'make it',
  });
  await until(() => deliver !== undefined, { label: 'the turn to start' });
  const items = await stepsOf(bot, 'alice', 'the cases of the first member');
  deliver(items);
  const sha = createHash('sha256')
    .update('the cases of the first member')
    .digest('hex');
  const ownerHash = (id: string) =>
    createHash('sha256').update(id).digest('hex');
  const copy = join(home, 'files', ownerHash('alice'), sha);
  assert.equal(readFileSync(copy, 'utf8'), 'the cases of the first member');
  if (process.platform !== 'win32')
    assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.equal(existsSync(join(home, 'files', ownerHash('bob'), sha)), false);
  await until(() => history(run, 'alice', current).deliverables.length === 1, {
    label: 'the file to be listed',
  });
  assert.equal(history(run, 'alice', current).deliverables[0]!.sha256, sha);
  assert.deepEqual(run('bob', { action: 'deliverables' }).deliverables, []);
});

test('a file the limits of the Hub do not let him keep is not listed, and the conversation says why once', async (t) => {
  let deliver!: (items: unknown[]) => void;
  const { bot, home } = host(t, async (_h, _c, _m, _s, _t, _test, control) => {
    deliver = (items) => control!.recordDeliverables!(items as never);
    return 'delivered';
  });
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  run('alice', {
    action: 'send',
    conversation: current,
    request: randomUUID(),
    text: 'make it',
  });
  await until(() => deliver !== undefined, { label: 'the turn to start' });
  const big = {
    name: 'huge.bin',
    path: 'huge.bin',
    size: 101 * 1024 * 1024,
    sha256: 'a'.repeat(64),
    createdAt: new Date().toISOString(),
  };
  deliver([big]);
  deliver([big]);
  const notices = () =>
    history(run, 'alice', current).events.filter(
      (e) => e.code === 'deliverable_too_large',
    );
  await until(() => notices().length === 1, { label: 'the notice' });
  assert.match(notices()[0]!.text, /huge\.bin is larger than 100 MiB/);
  assert.deepEqual(history(run, 'alice', current).deliverables, []);
  // A full file area: 256 files
  const area = join(
    home,
    'files',
    createHash('sha256').update('alice').digest('hex'),
  );
  mkdirSync(area, { recursive: true });
  for (let i = 0; i < 256; i++)
    writeFileSync(
      join(
        area,
        createHash('sha256')
          .update('f' + i)
          .digest('hex'),
      ),
      'x',
    );
  const dir = join(bot.workspaceOf('alice'), 'deliverables');
  writeFileSync(join(dir, 'late.txt'), 'one more');
  deliver(await collectMemberDeliverables(dir, current));
  await until(
    () =>
      history(run, 'alice', current).events.some(
        (e) => e.code === 'deliverable_quota_exceeded',
      ),
    { label: 'the quota notice' },
  );
  assert.deepEqual(history(run, 'alice', current).deliverables, []);
});

test('a model that never answers does not hold the limit forever: a stop ends it', async (t) => {
  const { bot } = host(t, async (_h, _c, _m, signal) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    signal.throwIfAborted();
    return 'unreachable';
  });
  bot.setConcurrencyLimit(1);
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  const request = randomUUID();
  run('alice', {
    action: 'send',
    conversation: current,
    request,
    text: 'hang',
  });
  await until(() => history(run, 'alice', current).status === 'running', {
    label: 'running',
  });
  assert.deepEqual(
    run('alice', { action: 'stop', conversation: current, request }),
    { stopping: true },
  );
  await until(() => history(run, 'alice', current).status === 'idle', {
    label: 'idle again',
  });
});

// ---- the Hub renews the credential of a member while a request of his is queued or running ---------------------------------------

test('working names the members who have a request queued or running, and one a restart cut off only once it is under way again', async (t) => {
  const home = scratch(t, 'hub-working-');
  const stuck = gate();
  cleanup(t, () => stuck.open());
  const first = new RemoteBot(home, async (_h, _c, _m, signal) => {
    await stuck.wait(signal);
    signal.throwIfAborted();
    return 'unreachable';
  });
  const run1 = runner(first);
  const conversations: Record<string, string> = {};
  for (const owner of ['alice', 'bob']) {
    conversations[owner] = discover(run1, owner).current;
    assert.deepEqual(
      first.working().includes(owner),
      false,
      'a member with no request is not named',
    );
  }
  run1('alice', {
    action: 'send',
    conversation: conversations.alice,
    request: randomUUID(),
    text: 'compile for alice',
  });
  run1('bob', {
    action: 'send',
    conversation: conversations.bob,
    request: randomUUID(),
    text: 'compile for bob',
  });
  assert.deepEqual(first.working(), ['alice', 'bob']);
  await first.close();

  // The host starts again under a limit of one run. What it cut off waits for a call of each member, which brings his
  // credential: it has none to renew until then
  const release = gate();
  cleanup(t, () => release.open());
  const second = new RemoteBot(
    home,
    async (_h, _c, _m, signal) => {
      await release.wait(signal);
      return 'done';
    },
    { maxConcurrentRuns: 1, workspaceRuntime: true },
  );
  cleanup(t, () => second.close());
  second.configure(config, 1, true);
  assert.deepEqual(second.working(), []);
  const hub = { url: 'http://127.0.0.1:1/mcp', token: 'cbd_member' };
  second.noteContext('alice', { hub });
  assert.deepEqual(second.working(), ['alice'], 'alice runs');
  second.noteContext('bob', { hub });
  assert.deepEqual(
    second.working(),
    ['alice', 'bob'],
    'bob waits for a place under the limit: his request is queued',
  );
  // A message sent while the limit is reached waits in the queue, and its member is named too
  const run2 = runner(second);
  const carol = discover(run2, 'carol').current;
  run2('carol', {
    action: 'send',
    conversation: carol,
    request: randomUUID(),
    text: 'compile for carol',
  });
  assert.deepEqual(second.working(), ['alice', 'bob', 'carol']);
  // When they are all done, nobody is
  release.open();
  await until(() => second.working().length === 0, {
    label: 'the requests to end',
  });
});

// ---- since when a member has had a request queued or running -----------------------------------------------------------------

// The clock of the host is the test's: it moves it a minute at a time, so that the instant each request is accepted at is exact
const START = Date.UTC(2031, 0, 5, 8, 0, 0);
const MINUTE = 60_000;
const minute = (n: number) => new Date(START + n * MINUTE).toISOString();

/** Waits for a state the host reaches by itself, in turns of the loop: with the clock stopped, nothing else can say when to give up. */
async function settles(condition: () => boolean, what: string): Promise<void> {
  const stop = process.hrtime.bigint() + 20_000_000_000n;
  while (!condition()) {
    if (process.hrtime.bigint() > stop)
      throw new Error('timed out waiting for ' + what);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

test('working says since when each member has had a request queued or running: the earliest of them as it was accepted, and nothing for a member who has none', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const holds = new Map<string, ReturnType<typeof gate>>();
  const underWay: string[] = [];
  const bot = new RemoteBot(
    scratch(t, 'hub-since-'),
    async (_h, _c, messages, signal) => {
      const text = messages.at(-1)!.content;
      underWay.push(text);
      await holds.get(text)!.wait(signal);
      signal.throwIfAborted();
      return 'done: ' + text;
    },
    { maxConcurrentRuns: 1 },
  );
  cleanup(t, async () => {
    for (const hold of holds.values()) hold.open();
    await bot.close();
    t.mock.timers.reset();
  });
  const run = runner(bot);
  const aliceA = discover(run, 'alice').current;
  const aliceB = run('alice', {
    action: 'new',
    request: randomUUID(),
  }).conversation;
  const bobA = discover(run, 'bob').current;
  discover(run, 'carol');
  const send = (owner: string, conversation: string, text: string) => {
    holds.set(text, gate());
    return run(owner, {
      action: 'send',
      conversation,
      request: randomUUID(),
      text,
    });
  };
  const messageAt = (text: string) =>
    (
      bot.db
        .prepare("SELECT at FROM event WHERE role='user' AND text=?")
        .get(text) as { at: string }
    ).at;

  assert.deepEqual(
    bot.workingSince(),
    {},
    'with no request the answer is empty',
  );

  // Minute 0: the first request of alice runs. Minute 5: the limit is one, so bob's waits in the queue. Minute 10: a second of
  // alice's, in another conversation, waits too: she has one that runs and one that queues, and hers is the earlier
  send('alice', aliceA, 'alice one');
  assert.deepEqual(bot.workingSince(), { alice: minute(0) });
  t.mock.timers.tick(5 * MINUTE);
  assert.equal(send('bob', bobA, 'bob one').queued, true);
  assert.deepEqual(bot.workingSince(), { alice: minute(0), bob: minute(5) });
  t.mock.timers.tick(5 * MINUTE);
  assert.equal(send('alice', aliceB, 'alice two').queued, true);
  assert.deepEqual(
    bot.workingSince(),
    { alice: minute(0), bob: minute(5) },
    "the one that runs is the earlier of alice's two",
  );
  assert.deepEqual(
    bot.working(),
    ['alice', 'bob'],
    'carol has no request: she is named in neither',
  );

  // Minute 15: the first ends. The request that waited longest starts, and it is dated by when bob sent it, not by when it
  // started: alice's own is the one that waits now
  t.mock.timers.tick(5 * MINUTE);
  await settles(() => underWay.includes('alice one'), 'the first request');
  holds.get('alice one')!.open();
  await settles(() => underWay.includes('bob one'), 'the request that waited');
  assert.equal(
    messageAt('bob one'),
    minute(15),
    'its message is written when it starts',
  );
  assert.deepEqual(bot.workingSince(), {
    alice: minute(10),
    bob: minute(5),
  });

  // Minute 20: bob's ends and alice's second starts: nobody but alice has one
  t.mock.timers.tick(5 * MINUTE);
  holds.get('bob one')!.open();
  await settles(() => underWay.includes('alice two'), 'the second of alice');
  assert.equal(messageAt('alice two'), minute(20));
  assert.deepEqual(bot.workingSince(), { alice: minute(10) });

  // Minute 25: the last ends, and nobody is named
  t.mock.timers.tick(5 * MINUTE);
  holds.get('alice two')!.open();
  await settles(() => bot.working().length === 0, 'the last request to end');
  assert.deepEqual(bot.workingSince(), {});
});

test('a request a restart cut off is dated by when it was accepted, once it runs again or waits for a place, and not before a call of its member brings it back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const home = scratch(t, 'hub-since-restart-');
  const stuck = gate();
  cleanup(t, () => stuck.open());
  const first = new RemoteBot(
    home,
    async (_h, _c, _m, signal) => {
      await stuck.wait(signal);
      signal.throwIfAborted();
      return 'unreachable';
    },
    { maxConcurrentRuns: 1 },
  );
  const run1 = runner(first);
  const conversations: Record<string, string> = {};
  for (const owner of ['alice', 'bob', 'carol'])
    conversations[owner] = discover(run1, owner).current;
  // Alice's request runs from minute 0; bob's, at minute 1, and carol's, at minute 2, wait behind it in the queue
  for (const owner of ['alice', 'bob', 'carol']) {
    run1(owner, {
      action: 'send',
      conversation: conversations[owner],
      request: randomUUID(),
      text: 'compile for ' + owner,
    });
    t.mock.timers.tick(MINUTE);
  }
  assert.deepEqual(first.workingSince(), {
    alice: minute(0),
    bob: minute(1),
    carol: minute(2),
  });
  await first.close();

  // The host is down until minute 13 and starts again under a limit of one run
  t.mock.timers.tick(10 * MINUTE);
  const release = gate();
  cleanup(t, () => release.open());
  const second = new RemoteBot(
    home,
    async (_h, _c, _m, signal) => {
      await release.wait(signal);
      return 'done';
    },
    { maxConcurrentRuns: 1, workspaceRuntime: true },
  );
  cleanup(t, async () => {
    await second.close();
    t.mock.timers.reset();
  });
  second.configure(config, 1, true);
  assert.deepEqual(
    second.workingSince(),
    {},
    'what it cut off waits for a call of each member, and none is named before',
  );
  const hub = { url: 'http://127.0.0.1:1/mcp', token: 'cbd_member' };
  second.noteContext('alice', { hub });
  assert.deepEqual(
    second.workingSince(),
    { alice: minute(0) },
    'alice runs again, dated by her message',
  );
  second.noteContext('bob', { hub });
  second.noteContext('carol', { hub });
  assert.deepEqual(
    second.workingSince(),
    { alice: minute(0), bob: minute(1), carol: minute(2) },
    'bob and carol wait for a place, as they waited in the queue: the restart is not the time they were accepted',
  );
  // A message that comes now waits behind them, and is dated by the minute it came
  const run2 = runner(second);
  const dave = discover(run2, 'dave').current;
  assert.equal(
    run2('dave', {
      action: 'send',
      conversation: dave,
      request: randomUUID(),
      text: 'compile for dave',
    }).queued,
    true,
  );
  assert.deepEqual(second.workingSince(), {
    alice: minute(0),
    bob: minute(1),
    carol: minute(2),
    dave: minute(13),
  });
  release.open();
  await settles(() => second.working().length === 0, 'the requests to end');
  assert.deepEqual(second.workingSince(), {});
});

test('a renewal takes the place of the credential he brought, for the address it came with, while a request of his is queued or running', async (t) => {
  const midway = gate();
  cleanup(t, () => midway.open());
  const seen: { token: string; started: unknown }[] = [];
  const home = scratch(t, 'hub-renew-');
  const bot = new RemoteBot(
    home,
    async (_h, _c, messages, signal, _t, _test, control) => {
      seen.push({ token: control!.hubToken!(), started: { ...control!.hub } });
      if (messages.at(-1)!.content === 'long') await midway.wait(signal);
      seen.push({ token: control!.hubToken!(), started: { ...control!.hub } });
      return 'done';
    },
    { maxConcurrentRuns: 1 },
  );
  cleanup(t, () => bot.close());
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  const address = { url: 'http://127.0.0.1:1/mcp' };
  const send = (text: string, context?: Parameters<RemoteBot['run']>[6]) =>
    bot.run(
      'alice',
      { action: 'send', conversation: current, request: randomUUID(), text },
      config,
      undefined,
      false,
      1,
      context,
    );
  assert.equal(bot.renew('alice', 'cbd_early'), false, 'nothing runs yet');
  send('long', { hub: { ...address, token: 'cbd_one' } });
  await until(() => seen.length === 1, { label: 'the request to run' });
  // The second message waits behind the first: it is queued, and his credential is renewed for it too
  send('short');
  assert.equal(
    bot.renew('bob', 'cbd_other'),
    false,
    'a member with no request has no credential renewed',
  );
  assert.equal(bot.renew('alice', 'cbd_two'), true);
  assert.equal(
    bot.db.prepare('SELECT count(*) AS n FROM bot WHERE owner=?').get('bob')!.n,
    0,
    'a renewal for one who never was here makes nothing of him',
  );
  midway.open();
  await until(() => seen.length === 4, { label: 'both requests to run' });
  assert.deepEqual(
    seen.map((one) => one.token),
    ['cbd_one', 'cbd_two', 'cbd_two', 'cbd_two'],
    'the request that ran goes on with the new one, and the one that waited starts with it',
  );
  // What a request started with stays what it started with: the address, and the credential it was given then
  assert.deepEqual(seen[0]!.started, { ...address, token: 'cbd_one' });
  assert.deepEqual(seen[1]!.started, { ...address, token: 'cbd_one' });
  assert.deepEqual(seen[2]!.started, { ...address, token: 'cbd_two' });
  await until(() => bot.working().length === 0, {
    label: 'the requests to end',
  });
  assert.equal(
    bot.renew('alice', 'cbd_late'),
    false,
    'his chain ends with his request',
  );
});

test('a renewal is taken only for the address his last call brought, and one that credential may not go to, or none, is not', async (t) => {
  const midway = gate();
  cleanup(t, () => midway.open());
  const home = scratch(t, 'hub-renew-refused-');
  const seen: string[] = [];
  const bot = new RemoteBot(
    home,
    async (_h, _c, _m, signal, _t, _test, control) => {
      seen.push(control!.hubToken?.() ?? 'no credential');
      await midway.wait(signal);
      seen.push(control!.hubToken?.() ?? 'no credential');
      return 'done';
    },
  );
  cleanup(t, () => bot.close());
  const run = runner(bot);
  const send = (owner: string, context?: Parameters<RemoteBot['run']>[6]) =>
    bot.run(
      owner,
      {
        action: 'send',
        conversation: discover(run, owner).current,
        request: randomUUID(),
        text: 'compile',
      },
      config,
      undefined,
      false,
      1,
      context,
    );
  send('nothing');
  send('no-address', { hub: { token: 'cbd_a' } });
  send('plain-http', { hub: { url: 'http://192.0.2.7/mcp', token: 'cbd_b' } });
  send('user-info', {
    hub: { url: 'https://user:secret@192.0.2.7/mcp', token: 'cbd_c' },
  });
  send('sound', { hub: { url: 'http://127.0.0.1:1/mcp', token: 'cbd_d' } });
  await until(() => seen.length === 5, { label: 'the requests to run' });
  assert.deepEqual(bot.working().sort(), [
    'no-address',
    'nothing',
    'plain-http',
    'sound',
    'user-info',
  ]);
  for (const owner of ['nothing', 'no-address', 'plain-http', 'user-info'])
    assert.equal(bot.renew(owner, 'cbd_new'), false, owner);
  assert.equal(bot.renew('sound', 'cbd_new'), true);
  midway.open();
  await until(() => seen.length === 10, { label: 'the requests to go on' });
  assert.deepEqual(
    seen.slice(5).sort(),
    ['cbd_a', 'cbd_b', 'cbd_c', 'cbd_new', 'no credential'],
    'only the one that was taken has the new credential',
  );
});

test('a call of his at another address does not move a request that runs, and no credential of his goes to an address it did not come with', async (t) => {
  const midway = gate();
  cleanup(t, () => midway.open());
  const home = scratch(t, 'hub-renew-moved-');
  const seen: string[] = [];
  const bot = new RemoteBot(
    home,
    async (_h, _c, _m, signal, _t, _test, control) => {
      seen.push(control!.hubToken!());
      await midway.wait(signal);
      seen.push(control!.hubToken!());
      return 'done';
    },
  );
  cleanup(t, () => bot.close());
  const run = runner(bot);
  const { current } = discover(run, 'alice');
  bot.run(
    'alice',
    {
      action: 'send',
      conversation: current,
      request: randomUUID(),
      text: 'compile',
    },
    config,
    undefined,
    false,
    1,
    { hub: { url: 'http://127.0.0.1:1/mcp', token: 'cbd_a1' } },
  );
  await until(() => seen.length === 1, { label: 'the request to run' });
  assert.equal(bot.renew('alice', 'cbd_a2'), true);
  // His next call comes by another address of the Hub, as one from his chat platform may: the renewals that follow are for it
  bot.noteContext('alice', {
    hub: { url: 'http://127.0.0.1:2/mcp', token: 'cbd_b1' },
  });
  assert.equal(bot.renew('alice', 'cbd_b2'), true);
  midway.open();
  await until(() => seen.length === 2, { label: 'the request to go on' });
  assert.deepEqual(
    seen,
    ['cbd_a1', 'cbd_a2'],
    'it has the latest it was given for its own address, and nothing that came with the other',
  );
});

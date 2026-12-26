// The passwords he saved in his own Circle, as the host that runs his bot holds and uses them: opened in memory with the key his Circle
// sends with his calls, held while a request of his is queued or running and forgotten after, used where a tool names a secret and
// never read by the model, written to a disk or given to another member's bot.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  encodeMemberSecretKey,
  newMemberSecretKey,
  sealMemberSecret,
  type SealedSecret,
} from '../src/member_secret_seal.js';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import {
  MemberSecretUnavailable,
  MemberSecrets,
} from '../src/remote_bot_member_secrets.js';
import type { BotCallContext } from '../src/remote_bot_protocol.js';
import { ScriptedModel } from '../src/testing.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../src/types.js';
import { PASSWORD, startDevice } from './story/support/terminal-device.js';
import { cleanup, scratch, until } from './helpers.js';

type TestContext = Parameters<typeof scratch>[0];

const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-turn-key',
};
const calls = (id: string, ...tools: [string, Record<string, unknown>][]) => ({
  message: {
    id,
    role: 'assistant' as const,
    content: '',
    tool_calls: tools.map(([name, args], index) => ({
      id: id + '-' + index,
      name,
      args,
    })),
  },
  usage: emptyUsage(),
});
const says = (text: string) => ({
  message: { id: randomUUID(), role: 'assistant' as const, content: text },
  usage: emptyUsage(),
});

/** What his own Circle gives for a secret he saved: the copy the Hub keeps, and the key the call carries. */
function saved(name: string, value: string) {
  const key = newMemberSecretKey();
  return { key, copy: sealMemberSecret(name, value, key) };
}

/** A bot host with a scripted model, as 'circle remote-bot' runs one for the members, and what a test needs to talk to it. */
function bot(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
) {
  const home = scratch(t, 'member-secrets-');
  const model = new ScriptedModel(replies);
  const host = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
  });
  cleanup(t, () => host.close());
  const conversations = new Map<string, string>();
  const conversationOf = (owner: string): string => {
    if (!conversations.has(owner))
      conversations.set(
        owner,
        (host.run(owner, { action: 'discover' }) as { current: string })
          .current,
      );
    return conversations.get(owner)!;
  };
  const history = (owner: string) =>
    host.run(owner, {
      action: 'history',
      conversation: conversationOf(owner),
      after: 0,
    }) as {
      events: { role: string; code?: string; text: string }[];
      approvals: { id: string; status: string; toolName: string }[];
    };
  /** A message of his from his own Circle: the call brings the copies the Hub keeps, and the key. */
  const send = (
    owner: string,
    text: string,
    context?: BotCallContext,
    files?: { name: string; size: number; sha256: string }[],
  ) => {
    host.run(
      owner,
      {
        action: 'send',
        conversation: conversationOf(owner),
        request: randomUUID(),
        text,
        ...(files ? { files } : {}),
      },
      config,
      undefined,
      false,
      1,
      context,
    );
  };
  /** A message of his from the chat platform: the Hub gives the copies and has no key. */
  const inbound = (owner: string, text: string, context?: BotCallContext) => {
    conversationOf(owner);
    host.inbound(
      owner,
      randomUUID(),
      text,
      config,
      { source: 'channel', issuer: 'issuer', subject: 'subject' },
      [],
      1,
      context,
    );
  };
  const answered = (owner: string, text: string) =>
    until(() => history(owner).events.some((e) => e.text === text), {
      timeout: 20_000,
      label: () =>
        'the reply ' +
        text +
        '; the conversation says ' +
        JSON.stringify(
          history(owner).events.map((e) => [e.role, e.code, e.text]),
        ),
    });
  /** The first time his bot reaches a device the host key is his to trust: he says yes. */
  const trusts = async (owner: string) => {
    await until(
      () =>
        history(owner).approvals.some(
          (a) => a.status === 'pending' && a.toolName === 'terminal_connect',
        ),
      {
        timeout: 20_000,
        label: 'the question about the host key of the device',
      },
    );
    const card = history(owner).approvals.find((a) => a.status === 'pending')!;
    host.run(owner, {
      action: 'decide',
      conversation: conversationOf(owner),
      interactionId: card.id,
      decision: 'allow_once',
    });
  };
  /** Every file under the host's folder that holds one of these words, the log of its database included. */
  const holding = (...needles: string[]): string[] => {
    host.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (entry.isFile()) {
          const bytes = readFileSync(path);
          if (needles.some((needle) => bytes.includes(needle)))
            found.push(path);
        }
      }
    };
    walk(home);
    return found;
  };
  return {
    host,
    home,
    model,
    history,
    send,
    inbound,
    answered,
    trusts,
    holding,
  };
}

/** What his bot's model does to sign in to a device with the profile it saves, which names his secret and never has it. */
const signsIn = (port: number, secret = 'DEVICE_PASS') => [
  async () =>
    calls('save', [
      'terminal_profile_save',
      {
        name: 'lab-device',
        transport: 'ssh',
        host: '127.0.0.1',
        port,
        user: 'operator',
        password_secret: secret,
      },
    ]),
  async () => calls('connect', ['terminal_connect', { profile: 'lab-device' }]),
  says('done'),
];

const toolResults = (model: ScriptedModel): string =>
  model.requests
    .flatMap((request) => request.messages)
    .filter((message) => message.role === 'tool')
    .map((message) => String(message.content))
    .join('\n');

test('his bot signs in to a device with the password he saved: the device is offered that password, the model has only its name, and no file of the host holds it or the key', async (t) => {
  const device = await startDevice(t);
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  const turn = bot(t, signsIn(device.port));
  turn.send('alice', 'sign in to the lab device', {
    memberSecrets: [copy],
    memberSecretKey: key,
  });
  await turn.trusts('alice');
  await turn.answered('alice', 'done');
  assert.deepEqual(device.offered, [PASSWORD]);
  assert.deepEqual(device.authed, ['operator']);
  // The model named the secret, got the console back, and was never given the value or the key
  assert.match(toolResults(turn.model), /LAB-DEVICE/);
  const seenByModel = JSON.stringify(turn.model.requests);
  assert.ok(seenByModel.includes('DEVICE_PASS'), 'it knows the name');
  assert.ok(!seenByModel.includes(PASSWORD));
  assert.ok(!seenByModel.includes(encodeMemberSecretKey(key)));
  assert.ok(!JSON.stringify(turn.history('alice')).includes(PASSWORD));
  // What the host keeps for his bot: the database, his folders, nothing of it is the value or the key
  assert.deepEqual(
    turn.holding(PASSWORD, encodeMemberSecretKey(key), key.toString('hex')),
    [],
  );
});

test('the passwords he saved are named to the model like those saved in his own Circle, and what a device shows of one is hidden as there', async (t) => {
  const device = await startDevice(t, {
    respond: (line) => 'the device took ' + line,
  });
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  const turn = bot(t, [
    ...signsIn(device.port).slice(0, 2),
    async () =>
      calls('type', [
        'terminal_send',
        { session: 't1', text: '%DEVICE_PASS%', enter: true },
      ]),
    says('typed'),
  ]);
  turn.send('alice', 'sign in and type the password', {
    memberSecrets: [copy],
    memberSecretKey: key,
  });
  await turn.trusts('alice');
  await turn.answered('alice', 'typed');
  // The line the device was sent has the password in it; what the model read back has its name
  assert.ok(device.input.some((line) => line.includes(PASSWORD)));
  const read = JSON.stringify(turn.model.requests.at(-1)!.messages);
  assert.ok(!read.includes(PASSWORD));
  assert.match(read, /the device took %DEVICE_PASS%/);
  assert.match(
    turn.model.requests[0]!.system ?? '',
    /Secrets, which you know only by name: DEVICE_PASS/,
  );
});

test("a member's file is read to the model with the name of a password they saved, in the message it came with and in the ones after it", async (t) => {
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  const turn = bot(t, [says('first'), says('second')]);
  const body = Buffer.from(`user: alice\npassword line ${PASSWORD}\n`);
  const sha256 = createHash('sha256').update(body).digest('hex');
  const folder = join(
    turn.home,
    'files',
    createHash('sha256').update('alice').digest('hex'),
  );
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, sha256), body);
  const context = { memberSecrets: [copy], memberSecretKey: key };
  turn.send('alice', 'what is in it?', context, [
    { name: 'lab.txt', size: body.length, sha256 },
  ]);
  await turn.answered('alice', 'first');
  turn.send('alice', 'and now?', context);
  await turn.answered('alice', 'second');
  assert.equal(turn.model.requests.length, 2);
  for (const request of turn.model.requests) {
    const said = JSON.stringify(request.messages);
    assert.ok(said.includes('user: alice\\npassword line %DEVICE_PASS%'), said);
    assert.equal(said.includes(PASSWORD), false);
  }
});

test('a request that comes with no key runs without his passwords, and the tool says there is a copy and no key at the moment', async (t) => {
  const device = await startDevice(t);
  const { copy } = saved('DEVICE_PASS', PASSWORD);
  const turn = bot(t, signsIn(device.port));
  turn.inbound('alice', 'sign in to the lab device', { memberSecrets: [copy] });
  await turn.answered('alice', 'done');
  assert.deepEqual(device.offered, [], 'the device was offered nothing');
  const result = toolResults(turn.model);
  assert.match(result, /DEVICE_PASS cannot be opened at the moment/);
  assert.match(result, /open his Circle once/);
  assert.doesNotMatch(
    result,
    /saved none of that name|does not open with the key/,
  );
  // The model is told the name exists and cannot be opened, so that it can say so
  assert.match(
    turn.model.requests[0]!.system ?? '',
    /saved these secrets in his own Circle[^.]*DEVICE_PASS/,
  );
  assert.ok(!JSON.stringify(turn.model.requests).includes(PASSWORD));
});

test('he saved none of that name, and the copy that does not open with the key: each case is told as itself', async (t) => {
  const device = await startDevice(t);
  const mine = saved('DEVICE_PASS', PASSWORD);
  const another = saved('DEVICE_PASS', PASSWORD);
  const none = bot(t, signsIn(device.port, 'NO_SUCH_PASS'));
  none.send('alice', 'sign in', {
    memberSecrets: [mine.copy],
    memberSecretKey: mine.key,
  });
  await none.answered('alice', 'done');
  const noneResult = toolResults(none.model);
  assert.match(
    noneResult,
    /no saved secret NO_SUCH_PASS: he has saved none of that name in his own Circle/,
  );
  assert.doesNotMatch(
    noneResult,
    /cannot be opened at the moment|does not open with the key/,
  );

  const foreign = bot(t, signsIn(device.port));
  foreign.send('alice', 'sign in', {
    memberSecrets: [mine.copy],
    memberSecretKey: another.key,
  });
  await foreign.answered('alice', 'done');
  const foreignResult = toolResults(foreign.model);
  assert.match(
    foreignResult,
    /DEVICE_PASS does not open with the key his Circle gave/,
  );
  assert.doesNotMatch(
    foreignResult,
    /saved none of that name|cannot be opened at the moment/,
  );
  assert.deepEqual(device.offered, []);
});

test('the key is held while a request of his is queued or running, so a message from the chat platform in that time runs with his passwords, and it is forgotten after', async (t) => {
  const device = await startDevice(t);
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  let open!: () => void;
  const held = new Promise<void>((resolve) => (open = resolve));
  const turn = bot(t, [
    // His own Circle's request waits in the model until the test lets it go
    async () => {
      await held;
      return says('first');
    },
    ...signsIn(device.port),
    // After both are over a message from the chat platform finds no key
    ...signsIn(device.port),
  ]);
  // Let go before the host closes: it waits for a request that waits
  cleanup(t, () => open());
  turn.send('alice', 'wait for me', {
    memberSecrets: [copy],
    memberSecretKey: key,
  });
  // The chat platform's message waits behind it in his conversation
  turn.inbound('alice', 'sign in to the lab device', { memberSecrets: [copy] });
  assert.equal(
    turn.history('alice').events.some((e) => e.text === 'first'),
    false,
    'the first request is still running',
  );
  open();
  await turn.trusts('alice');
  await turn.answered('alice', 'done');
  assert.deepEqual(
    device.offered,
    [PASSWORD],
    'the queued request used the key that came before it',
  );
  // Nothing of his is queued or running now: the key is gone, and so is what it opened
  const before = turn.model.requests.length;
  turn.inbound('alice', 'sign in again', { memberSecrets: [copy] });
  await until(() => turn.model.requests.length >= before + 3, {
    timeout: 20_000,
    label: 'the third request to run',
  });
  await until(
    () =>
      turn.history('alice').events.filter((e) => e.text === 'done').length >= 2,
    { timeout: 20_000, label: 'the third request to end' },
  );
  assert.deepEqual(device.offered, [PASSWORD], 'no second sign-in');
  assert.match(
    toolResults(turn.model),
    /DEVICE_PASS cannot be opened at the moment/,
  );
});

test('a key that comes with a call while none of his requests is live is not kept', async (t) => {
  const device = await startDevice(t);
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  const turn = bot(t, signsIn(device.port));
  // A poll of his Circle, with the key: nothing of his is queued or running
  const conversation = (
    turn.host.run('alice', { action: 'discover' }) as { current: string }
  ).current;
  turn.host.run(
    'alice',
    { action: 'history', conversation, after: 0 },
    config,
    undefined,
    false,
    1,
    { memberSecrets: [copy], memberSecretKey: key },
  );
  turn.inbound('alice', 'sign in to the lab device', { memberSecrets: [copy] });
  await turn.answered('alice', 'done');
  assert.deepEqual(device.offered, []);
  assert.match(
    toolResults(turn.model),
    /DEVICE_PASS cannot be opened at the moment/,
  );
});

test("one member's passwords are used only by his own bot: another member's request names the same secret and gets none of it", async (t) => {
  const device = await startDevice(t);
  const alice = saved('DEVICE_PASS', PASSWORD);
  let open!: () => void;
  const held = new Promise<void>((resolve) => (open = resolve));
  // Two members' requests reach the model together: it answers each by what that request said, not by the order they come in
  const answers = (request: ModelRequest): Promise<ModelResponse> => {
    const lastUser = request.messages.map((m) => m.role).lastIndexOf('user');
    const said = String(request.messages[lastUser]?.content ?? '');
    const results = request.messages
      .slice(lastUser + 1)
      .filter((m) => m.role === 'tool').length;
    if (said === 'wait') return held.then(() => says('alice waited'));
    const step = signsIn(device.port)[results]!;
    return Promise.resolve(typeof step === 'function' ? step() : step);
  };
  const turn = bot(
    t,
    Array.from({ length: 16 }, () => answers),
  );
  cleanup(t, () => open());
  // Alice has a request live, with her key held; Bob's bot asks for the same name, with no copy of his own, then with her copy
  turn.send('alice', 'wait', {
    memberSecrets: [alice.copy],
    memberSecretKey: alice.key,
  });
  turn.send('bob', 'sign in to the lab device');
  await turn.answered('bob', 'done');
  assert.match(
    toolResults(turn.model),
    /no saved secret DEVICE_PASS: he has saved none of that name/,
  );
  turn.send('bob', 'and again', { memberSecrets: [alice.copy] });
  await until(
    () =>
      turn.history('bob').events.filter((e) => e.text === 'done').length >= 2,
    {
      timeout: 20_000,
      label: 'the second request of bob',
    },
  );
  assert.match(
    toolResults(turn.model),
    /DEVICE_PASS cannot be opened at the moment/,
    'her copy does not open without her key, and her key is not his',
  );
  assert.deepEqual(
    device.offered,
    [],
    'the device was never offered her password',
  );
  // His own key does not open her copy either
  const bob = saved('DEVICE_PASS', 'bobs-own-password');
  turn.send('bob', 'once more', {
    memberSecrets: [alice.copy],
    memberSecretKey: bob.key,
  });
  await until(
    () =>
      turn.history('bob').events.filter((e) => e.text === 'done').length >= 3,
    {
      timeout: 20_000,
      label: 'the third request of bob',
    },
  );
  assert.match(
    toolResults(turn.model),
    /DEVICE_PASS does not open with the key his Circle gave/,
  );
  assert.deepEqual(device.offered, []);
  open();
  await turn.answered('alice', 'alice waited');
});

// ---- what the host holds, without a model -----------------------------------------------------------------------------------

const unavailable = (
  action: () => unknown,
): MemberSecretUnavailable['why'] | string => {
  try {
    action();
  } catch (error) {
    return error instanceof MemberSecretUnavailable ? error.why : String(error);
  }
  return 'available';
};

test("a copy opens in memory with the key that sealed it, one member's at a time, and a call that brings nothing changes nothing", () => {
  const secrets = new MemberSecrets();
  const alice = saved('DEVICE_PASS', PASSWORD);
  const jump = sealMemberSecret('JUMP_PASS', 'jump-word-1', alice.key);
  secrets.note('alice', { copies: [alice.copy, jump], key: alice.key });
  const view = secrets.viewFor('alice');
  assert.deepEqual(view.values(), {
    DEVICE_PASS: PASSWORD,
    JUMP_PASS: 'jump-word-1',
  });
  assert.equal(
    view.values(),
    view.values(),
    'the same object until what it is made of changes',
  );
  assert.equal(view.reveal('JUMP_PASS'), 'jump-word-1');
  // The same copies again, and a key it has: nothing changes
  const same = view.values();
  secrets.note('alice', { copies: [jump, alice.copy], key: alice.key });
  assert.equal(view.values(), same);
  // A call that brings no copies leaves those held; one that brings a list says what he has now
  secrets.note('alice', { key: alice.key });
  assert.equal(view.reveal('DEVICE_PASS'), PASSWORD);
  secrets.note('alice', { copies: [alice.copy] });
  assert.deepEqual(view.values(), { DEVICE_PASS: PASSWORD });
  assert.equal(
    unavailable(() => view.reveal('JUMP_PASS')),
    'not_saved',
  );
  // Another member's view has nothing of Alice's
  const bob = secrets.viewFor('bob');
  assert.deepEqual(bob.values(), {});
  assert.equal(
    unavailable(() => bob.reveal('DEVICE_PASS')),
    'not_saved',
  );
  secrets.note('bob', { copies: [alice.copy], key: newMemberSecretKey() });
  assert.equal(
    unavailable(() => bob.reveal('DEVICE_PASS')),
    'not_opened',
  );
  assert.deepEqual(bob.unopened(), [
    { name: 'DEVICE_PASS', why: 'not_opened' },
  ]);
});

test('the three cases a secret cannot be used in have words of their own, and no word of them is a value or a key', () => {
  const secrets = new MemberSecrets();
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  const view = secrets.viewFor('alice');
  secrets.note('alice', { copies: [copy] });
  const wording = (why: string, name = 'DEVICE_PASS') => {
    try {
      view.reveal(name);
    } catch (error) {
      assert.ok(error instanceof MemberSecretUnavailable);
      assert.equal(error.why, why);
      return error.message;
    }
    throw new Error('it opened');
  };
  const keyMissing = wording('key_missing');
  assert.deepEqual(view.unopened(), [
    { name: 'DEVICE_PASS', why: 'key_missing' },
  ]);
  secrets.note('alice', { key: newMemberSecretKey() });
  const notOpened = wording('not_opened');
  const notSaved = wording('not_saved', 'OTHER_PASS');
  assert.equal(new Set([keyMissing, notOpened, notSaved]).size, 3);
  assert.match(keyMissing, /open his Circle once/);
  for (const words of [keyMissing, notOpened, notSaved]) {
    assert.doesNotMatch(words, new RegExp(PASSWORD));
    assert.ok(!words.includes(encodeMemberSecretKey(key)));
  }
  secrets.note('alice', { key });
  assert.equal(view.reveal('DEVICE_PASS'), PASSWORD);
});

test("what a member's calls brought is forgotten when no request of his is live, and kept while one is", () => {
  const secrets = new MemberSecrets();
  const { key, copy } = saved('DEVICE_PASS', PASSWORD);
  const view = secrets.viewFor('alice');
  secrets.note('alice', { copies: [copy], key });
  secrets.settle('alice', true);
  assert.equal(view.reveal('DEVICE_PASS'), PASSWORD);
  secrets.note('bob', { copies: [copy], key });
  secrets.settle('alice', false);
  assert.equal(
    unavailable(() => view.reveal('DEVICE_PASS')),
    'not_saved',
    'nothing of his is held',
  );
  assert.deepEqual(view.values(), {});
  assert.equal(
    secrets.viewFor('bob').reveal('DEVICE_PASS'),
    PASSWORD,
    "another member's is his own",
  );
  secrets.clear();
  assert.equal(
    unavailable(() => secrets.viewFor('bob').reveal('DEVICE_PASS')),
    'not_saved',
  );
  // At most a few keys of one member are held: one past them forgets the oldest
  const first = saved('DEVICE_PASS', PASSWORD);
  secrets.note('carol', { copies: [first.copy], key: first.key });
  for (let more = 0; more < 8; more++)
    secrets.note('carol', { key: newMemberSecretKey() });
  assert.equal(
    unavailable(() => secrets.viewFor('carol').reveal('DEVICE_PASS')),
    'not_opened',
  );
});

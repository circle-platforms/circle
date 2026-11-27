// Steps 16 to 19 of the owner's story: his bot on the Hub's machine, his conversations with it, and WeCom.
//
// What Circle's own code does of the bot today is the bot host (src/remote_bot.ts, what 'circle remote-bot' runs on the
// Hub's machine), the way the desktop sends it operations (apps/desktop/src/remote-bot.ts), and Circle in a terminal.
// The tests below stand a stand-in Hub in front of the real host (support/bot-fake-hub.ts): each computer of a member sends
// with the desktop's own function and a token of its own, the Hub keeps the bot's model connection, and the model is
// scripted or a service on loopback. No real Hub, model or WeCom is reached.
//
// Not tests here, and where they belong:
// S16-1 what the page says when the bot is not enabled is interface text of the desktop (apps/workbench: the failure
//       'my bot is disabled' of classifyRemoteBotFailure in test/remote-bot.test.ts); the target names the Hub's
//       "Bot 管理" page as where the administrator enables it, which today's wording does not.
// S16-2 whether signing in to the Hub asks for a separate consent for this computer is the Hub's decision (the scope it
//       asks for); Circle's handling of a scope the Hub asks for is generic (tests/mcp-oauth.test.ts).
// S17-8 the words that tell the member to ask the administrator are interface text of the desktop (apps/workbench:
//       formatRemoteBotNotice in test/remote-bot.test.ts); what the host says is tested below.
// S18-3 Windows 10 needs a Windows machine.
// S19-2, S19-7 (the Hub's pages, and the administrator unbinding an account) belong to the Hub and to apps/wecom's own tests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  RemoteBotError,
  remoteBotPort,
} from '../../apps/desktop/src/remote-bot.js';
import { HUB_SERVER } from '../../src/hub_connection.js';
import type { remoteCompletion } from '../../src/remote_bot.js';
import {
  defaultSettings,
  loadSettings,
  saveCredentials,
  saveSettings,
} from '../../src/settings.js';
import { BUILTIN_SLASH } from '../../src/tui/slash_commands.js';
import { cleanup, scratch } from '../helpers.js';
import {
  BOT_KEY,
  botHub,
  computerOver,
  modelService,
  said,
  untilHistory,
  type BotHub,
  type Computer,
} from './support/bot-fake-hub.js';
import { openStory } from './support/reopen-session.js';
import { answer } from './support/terminal-steps.js';

type TestContext = Parameters<typeof scratch>[0];
const LIMIT = { timeout: 120_000 };

const MEMBER = 'synthetic-member-a';
const OTHER = 'synthetic-member-b';

/** A reply of the bot's model, written as the host takes it. */
const replying =
  (text: string | ((last: string) => string)): typeof remoteCompletion =>
  async (_home, _config, messages) => {
    const last = messages.at(-1)!.content;
    return typeof text === 'function' ? text(last) : text;
  };

/** A wait the test opens, that ends too when the reply it holds up is stopped or the Hub shuts down. */
function gate(t: TestContext) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  cleanup(t, () => open());
  return {
    open,
    wait: (signal: AbortSignal): Promise<void> =>
      Promise.race([
        opened,
        new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        ),
      ]),
  };
}

/** The member says something on a computer and waits until the bot has answered it, in the conversation it is in. */
async function talk(
  computer: Computer,
  conversation: string,
  text: string,
  reply: string,
) {
  await computer.say(conversation, text);
  return untilHistory(
    computer,
    conversation,
    (history) => said(history).includes(reply),
    'the bot to say ' + reply,
  );
}

// ---- S16: whether the member has a bot, and which model it uses ---------------------------------------------------------

/**
 * The member's own Circle on his computer: its own model connection if `modelEndpoint` is given, and the Hub as an MCP
 * server with his sign-in. The desktop reaches the bot through this home alone.
 */
function membersCircle(
  t: TestContext,
  hub: BotHub,
  computer: Computer,
  modelEndpoint?: string,
): string {
  const home = scratch(t, 'circle-story-member-');
  const settings = defaultSettings();
  settings.mcpServers = {
    [HUB_SERVER]: {
      type: 'http',
      url: hub.origin + '/mcp',
      headers: { Authorization: 'Bearer ' + computer.token },
    },
  } as typeof settings.mcpServers;
  if (modelEndpoint) {
    settings.auth.base_url = modelEndpoint;
    settings.auth.model = 'members-own-model';
    saveCredentials({ api_key: 'synthetic-members-own-key' }, home);
  }
  saveSettings(settings, home);
  return home;
}

test(
  'S16-3 机器人用的是管理员在 Hub 上配的大模型，和他电脑上 Circle 连的那个无关：请求只到 Hub 配的服务，带的是 Hub 保管的密钥',
  LIMIT,
  async (t) => {
    const own = await modelService(t, () => ({
      content: 'the member own model',
    }));
    const bots = await modelService(t, () => ({
      content: 'hello from the bot model',
    }));
    // No scripted model: the host calls the model connection the Hub hands it, over HTTP
    const hub = await botHub(t, {
      model: { endpoint: bots.endpoint, model: 'bot-model-1' },
    });
    const signedIn = hub.computer(MEMBER, 'mac');
    const home = membersCircle(t, hub, signedIn, own.endpoint);
    const before = readFileSync(join(home, 'settings.json'), 'utf8');
    const mac = computerOver(MEMBER, signedIn.token, remoteBotPort(home));
    const { current } = await mac.discover();
    await talk(mac, current, 'hello', 'hello from the bot model');
    assert.equal(bots.calls.length, 1);
    assert.equal(bots.calls[0]!.authorization, 'Bearer ' + BOT_KEY);
    assert.equal(bots.calls[0]!.model, 'bot-model-1');
    // His own model was never asked, and his own key never went anywhere else
    assert.equal(own.calls.length, 0);
    assert.doesNotMatch(
      JSON.stringify(bots.calls),
      /synthetic-members-own-key/,
    );
    assert.equal(readFileSync(join(home, 'settings.json'), 'utf8'), before);
  },
);

test(
  'S16-3 密钥只在 Hub 那台机器上：模型回显密钥、模型服务在报错里带着密钥时，Hub 发给任何一台电脑的内容里都没有它',
  LIMIT,
  async (t) => {
    const bots = await modelService(t, (call, before) =>
      before === 0
        ? { content: 'you sent ' + call.authorization }
        : {
            status: 401,
            message: 'invalid key ' + call.authorization,
            type: 'invalid_request_error',
          },
    );
    const hub = await botHub(t, { model: { endpoint: bots.endpoint } });
    const mac = hub.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const echoed = await talk(
      mac,
      current,
      'what key do you use',
      'you sent Bearer [redacted]',
    );
    assert.ok(said(echoed).includes('you sent Bearer [redacted]'));
    await mac.say(current, 'and now');
    const failed = await untilHistory(
      mac,
      current,
      (history) => history.events.some((event) => event.role === 'notice'),
      'a notice that the model refused',
    );
    assert.ok(
      failed.events.some((event) => event.code === 'model_auth_failed'),
    );
    assert.doesNotMatch(hub.sent.join('\n'), new RegExp(BOT_KEY));
  },
);

test(
  'S16-4 他电脑上的 Circle 没有连大模型：照样能用机器人，问和答都在 Hub 那边',
  LIMIT,
  async (t) => {
    const asked: string[] = [];
    const hub = await botHub(t, {
      complete: replying((last) => {
        asked.push(last);
        return 'the bot answers: ' + last;
      }),
    });
    const signedIn = hub.computer(MEMBER, 'mac');
    // A Circle that has never been given a model: only the Hub is in it
    const home = membersCircle(t, hub, signedIn);
    assert.equal(loadSettings(home).auth.base_url, '');
    const mac = computerOver(MEMBER, signedIn.token, remoteBotPort(home));
    const { current } = await mac.discover();
    const history = await talk(
      mac,
      current,
      'hello bot',
      'the bot answers: hello bot',
    );
    assert.deepEqual(said(history), [
      'hello bot',
      'the bot answers: hello bot',
    ]);
    assert.deepEqual(asked, ['hello bot']);
  },
);

// S16-5: Circle in a terminal has no entry for the bot. Expected: the same as the desktop's sidebar entry "my bot": a
// slash command (or an entry of /help) that opens his bot and its current conversation, so a person in a terminal sees the
// bot and can talk to it. The name of the command is not decided, so the test looks for any command that is about the bot.
test('S16-5 终端版 Circle 里也能看到并使用机器人：斜杠命令里有机器人的入口', () => {
  const entry = BUILTIN_SLASH.find((command) =>
    /bot|机器人/i.test(
      [command.name, command.description, ...(command.aliases ?? [])].join(' '),
    ),
  );
  assert.ok(
    entry,
    'no command of the terminal is about the bot: ' +
      BUILTIN_SLASH.map((command) => command.name).join(' '),
  );
});

test(
  'S16-6 每个人有自己的一块地方：一个人上传到自己名下的文件，别人拿同样的文件说明引用不到，模型也看不到内容',
  LIMIT,
  async (t) => {
    const seen: string[] = [];
    const hub = await botHub(t, {
      complete: async (_home, _config, messages) => {
        seen.push(messages.at(-1)!.content);
        return 'read it';
      },
    });
    const bytes = Buffer.from('mind map of the synthetic product');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    // The Hub put the file in this member's own area of the bot's host
    const area = join(
      hub.home,
      'files',
      createHash('sha256').update(MEMBER).digest('hex'),
    );
    mkdirSync(area, { recursive: true, mode: 0o700 });
    writeFileSync(join(area, sha256), bytes);
    const file = { name: 'map.km', size: bytes.length, sha256 };
    const mine = hub.computer(MEMBER, 'mac');
    const theirs = hub.computer(OTHER, 'laptop');
    const ownConversation = (await mine.discover()).current;
    const otherConversation = (await theirs.discover()).current;
    await mine.say(ownConversation, 'use this map', { files: [file] });
    await theirs.say(otherConversation, 'use the same map', { files: [file] });
    await untilHistory(
      mine,
      ownConversation,
      (h) => said(h).includes('read it'),
      'the bot to read his file',
    );
    const refused = await untilHistory(
      theirs,
      otherConversation,
      (h) => h.events.some((event) => event.role === 'notice'),
      'a notice that the file could not be read',
    );
    assert.ok(
      refused.events.some((event) => event.code === 'attachment_unavailable'),
    );
    // The model got the bytes once: for the one whose file it is
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /mind map of the synthetic product/);
  },
);

// S16-6, the rest: the bot works inside the member's own workspace on the Hub's machine. Expected: the bot reads and writes
// there, and his files, his conversations and the results of a compile are all in that one place that no other member can
// see; today the host keeps a folder and a file area for each member but the bot cannot work in them.
test.todo(
  'S16-6 机器人在每个人自己的工作区里干活，他的文件、会话和编译结果都在里面，别人看不到（等机器人和会话同步的设计定下来）',
);

// ---- S17: what the bot does, and who it acts as ------------------------------------------------------------------------

// S17-1: Expected: the bot does what Circle on his computer does: answers, looks at the mind map, takes an environment,
// compiles, runs the on-device checks; every case of steps 8 to 15 holds for the bot too. Today it only chats and reads
// the files he sends.
test.todo(
  'S17-1 机器人能做的事和他电脑上的 Circle 一样：问答、查脑图、占用环境、编译、上机验证（等机器人和会话同步的设计定下来）',
);

test(
  'S17-2 他关掉电脑或断了网：机器人在 Hub 那边照常把这一条回答写完，他回来以后看到进度和结果',
  LIMIT,
  async (t) => {
    const midway = gate(t);
    const hub = await botHub(t, {
      complete: async (_home, _config, _messages, signal, token) => {
        token('step 1 of 2 done; ');
        await midway.wait(signal);
        token('step 2 of 2 done');
        return 'step 1 of 2 done; step 2 of 2 done';
      },
    });
    const mac = hub.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    await mac.say(current, 'compile the cases');
    // He closes the computer: nothing more is sent from it. What he left is being written, and it shows how far it is
    const calls = hub.calls.length;
    const away = await untilHistory(
      hub.computer(MEMBER, 'phone'),
      current,
      (h) => h.active?.draft === 'step 1 of 2 done; ',
      'the progress of the reply to show',
    );
    assert.equal(away.active?.draft, 'step 1 of 2 done; ');
    assert.ok(hub.calls.length > calls);
    midway.open();
    // He comes back, signing in on a computer again: the result is there
    const back = hub.computer(MEMBER, 'mac-again');
    const done = await untilHistory(
      back,
      current,
      (h) => said(h).includes('step 1 of 2 done; step 2 of 2 done'),
      'the finished reply',
    );
    assert.equal(done.active, null);
  },
);

// S17-2, the rest: Expected, once the bot can compile: the compile goes on on the Hub's machine while no computer of his is
// on, and what he sees on coming back is its progress and its result.
test.todo(
  'S17-2 他不在线时机器人在 Hub 那边继续编译，他回来看到编译的进度和结果（等机器人和会话同步的设计定下来）',
);

// S17-3: Expected: the bot's page is Circle's conversation page moved over, with Circle's approval settings, automatic by
// default. In automatic mode nothing asks. In manual mode what needs his yes (a command, a login to a device) stays in the
// conversation as a card, and he clicks yes on any computer he has; the bot goes on after it. Today the bot has no tools
// that need an approval.
test.todo(
  'S17-3 机器人要执行命令、登录设备：自动模式不问；手动模式把要同意的事留在会话里，他在任何一台电脑上点同意（等机器人和会话同步的设计定下来）',
);

test(
  'S17-4 机器人有问题要问他：问题留在会话里，他在另一台电脑上回答，机器人接着做',
  LIMIT,
  async (t) => {
    const seen: { role: string; content: string }[][] = [];
    let calls = 0;
    const hub = await botHub(t, {
      complete: async (_home, _config, messages) => {
        calls++;
        seen.push(messages.map(({ role, content }) => ({ role, content })));
        if (calls === 1)
          return {
            text: 'Which case does this log belong to?',
            call: {
              id: 'ask-1',
              name: 'question',
              args: {
                questions: [
                  { question: 'Which case does this log belong to?' },
                ],
              },
            },
          };
        return 'compiling case 42';
      },
    });
    const mac = hub.computer(MEMBER, 'mac');
    const windows = hub.computer(MEMBER, 'windows');
    const { current } = await mac.discover();
    await mac.say(current, 'compile with this log');
    // The question is in the conversation, and the computer he did not ask from can see it
    const asked = await untilHistory(
      windows,
      current,
      (h) => h.question !== null,
      'the question to wait for an answer',
    );
    assert.ok(said(asked).includes('Which case does this log belong to?'));
    // A member who is not him cannot answer it
    await assert.rejects(
      hub
        .computer(OTHER, 'laptop')
        .say(current, 'case 1', { replyTo: asked.question }),
      (error: unknown) =>
        error instanceof RemoteBotError && error.status === 404,
    );
    // He answers on the other computer; the bot has the answer as the answer to its question and goes on
    await windows.say(current, 'case 42', { replyTo: asked.question });
    const done = await untilHistory(
      mac,
      current,
      (h) => said(h).includes('compiling case 42'),
      'the bot to go on after the answer',
    );
    assert.equal(done.question, null);
    assert.equal(calls, 2);
    const answered = seen[1]!.find((message) => message.role === 'tool');
    assert.equal(answered?.content, 'case 42');
  },
);

test(
  'S17-5 他想让机器人停下：在另一台电脑上说停就停，两边都看到它停了，没写完的那段不当作回答',
  LIMIT,
  async (t) => {
    const started = gate(t);
    const hold = gate(t);
    const hub = await botHub(t, {
      complete: async (_home, _config, _messages, signal, token) => {
        token('half of the reply');
        started.open();
        await hold.wait(signal);
        signal.throwIfAborted();
        return 'the whole reply';
      },
    });
    const mac = hub.computer(MEMBER, 'mac');
    const windows = hub.computer(MEMBER, 'windows');
    const { current } = await mac.discover();
    const first = await mac.say(current, 'compile everything');
    const running = await untilHistory(
      windows,
      current,
      (h) =>
        h.active?.request === first.request &&
        h.active.draft === 'half of the reply',
      'the reply to be under way',
    );
    assert.equal(
      (await windows.stop(current, running.active!.request)).stopping,
      true,
    );
    for (const computer of [mac, windows]) {
      const stopped = await untilHistory(
        computer,
        current,
        (h) => h.events.some((event) => event.code === 'reply_stopped'),
        'the stop to show',
      );
      assert.equal(stopped.active, null);
      assert.deepEqual(
        stopped.events.map((event) => event.role),
        ['user', 'notice'],
        'no reply was kept, only the notice that it stopped',
      );
    }
  },
);

// S17-5, the rest: Expected: when he stops it the bot says where it stopped, as step 12 does: which step was under way and
// what was already done. Today it says only that the reply stopped.
test.todo(
  'S17-5 他让机器人停下时，说明停在哪里（做到哪一步、已经做完什么）（等机器人和会话同步的设计定下来）',
);

// S17-6: Expected: the bot acts with the rights of the Hub member he is, no more and no less: it reads PLM when he can, uses
// the environments and workflows he may use, and nothing else. Today it only chats and reads the files he sends.
test.todo(
  'S17-6 机器人用的是他这个 Hub 成员的权限，不多也不少：他能读 PLM 它才能读，他能用的环境和工作流它才能用（等机器人和会话同步的设计定下来）',
);

// S17-7: Expected: the files the bot hands over are in his own space on the Hub's machine, and he can download them from
// any computer. Today a conversation sends and receives files (the desktop checks each download against its digest,
// apps/desktop/test/remote-bot.test.ts), but there is no space of his own that a compile's deliverables are put in.
test.todo(
  'S17-7 机器人交付的文件在 Hub 那台机器上他自己的空间里，从任何一台电脑都能下载（等机器人和会话同步的设计定下来）',
);

test(
  'S17-8 机器人的大模型额度用完：会话里说明的是额度用完了，不是「没有返回有效回复」',
  LIMIT,
  async (t) => {
    const bots = await modelService(t, () => ({
      status: 402,
      message:
        'You exceeded your current quota, please check your plan and billing details.',
      type: 'insufficient_quota',
    }));
    const hub = await botHub(t, { model: { endpoint: bots.endpoint } });
    const mac = hub.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    await mac.say(current, 'compile the cases');
    const failed = await untilHistory(
      mac,
      current,
      (h) => h.events.some((event) => event.role === 'notice'),
      'a notice that says why there is no reply',
    );
    const notice = failed.events.find((event) => event.role === 'notice')!;
    assert.match(
      (notice.code ?? '') + ' ' + notice.text,
      /quota|balance|credit|billing|exhaust|insufficient/i,
      'the notice is about the quota: ' + JSON.stringify(notice),
    );
  },
);

test(
  'S17-8 机器人的大模型密钥失效：会话里说明模型拒绝了凭据',
  LIMIT,
  async (t) => {
    const bots = await modelService(t, () => ({
      status: 401,
      message: 'Incorrect API key provided',
      type: 'invalid_request_error',
    }));
    const hub = await botHub(t, { model: { endpoint: bots.endpoint } });
    const mac = hub.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    await mac.say(current, 'compile the cases');
    const failed = await untilHistory(
      mac,
      current,
      (h) => h.events.some((event) => event.role === 'notice'),
      'a notice that the model refused the key',
    );
    const notice = failed.events.find((event) => event.role === 'notice')!;
    assert.equal(notice.code, 'model_auth_failed');
    assert.match(notice.text, /credential|key|auth/i);
  },
);

test(
  'S17-8 管理员处理好以后接着做：额度补上、Hub 把新的连接给了机器人，没答的那条不用他重发，机器人自己答',
  LIMIT,
  async (t) => {
    let topped = false;
    const bots = await modelService(t, () =>
      topped
        ? { content: 'the reply he was waiting for' }
        : {
            status: 402,
            message: 'You exceeded your current quota',
            type: 'insufficient_quota',
          },
    );
    const hub = await botHub(t, { model: { endpoint: bots.endpoint } });
    const mac = hub.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'compile the cases');
    await untilHistory(
      mac,
      current,
      (h) => h.events.some((event) => event.role === 'notice'),
      'a notice that there is no reply',
    );
    // The administrator tops the quota up on the Hub: a new version of the connection reaches the host
    topped = true;
    hub.setModel({ endpoint: bots.endpoint });
    const done = await untilHistory(
      mac,
      current,
      (h) => said(h).includes('the reply he was waiting for'),
      'the bot to answer the message that was left, without his sending it again (' +
        sent.request +
        ')',
      3000,
    );
    assert.equal(
      done.events.filter((event) => event.role === 'user').length,
      1,
      'he sent it once',
    );
  },
);

test(
  'S17-9 好几个人同时让各自的机器人干活：各干各的，一个人看不到另一个人的会话',
  LIMIT,
  async (t) => {
    // Each reply waits for the other: they are under way together, or the test does not end
    const arrived: string[] = [];
    const together = gate(t);
    const hub = await botHub(t, {
      complete: async (_home, _config, messages, signal) => {
        arrived.push(messages.at(-1)!.content);
        if (arrived.length === 2) together.open();
        await together.wait(signal);
        return 'done: ' + messages.at(-1)!.content;
      },
    });
    const first = hub.computer(MEMBER, 'mac');
    const second = hub.computer(OTHER, 'laptop');
    const firstConversation = (await first.discover()).current;
    const secondConversation = (await second.discover()).current;
    assert.notEqual(firstConversation, secondConversation);
    await first.say(firstConversation, 'compile map one');
    await second.say(secondConversation, 'compile map two');
    const one = await untilHistory(
      first,
      firstConversation,
      (h) => said(h).includes('done: compile map one'),
      'the first reply',
    );
    const two = await untilHistory(
      second,
      secondConversation,
      (h) => said(h).includes('done: compile map two'),
      'the second reply',
    );
    assert.deepEqual(said(one), ['compile map one', 'done: compile map one']);
    assert.deepEqual(said(two), ['compile map two', 'done: compile map two']);
    // Neither can read the other's conversation
    for (const [computer, conversation] of [
      [first, secondConversation],
      [second, firstConversation],
    ] as const)
      await assert.rejects(
        computer.history(conversation),
        (error: unknown) =>
          error instanceof RemoteBotError && error.status === 404,
      );
  },
);

// S17-9, the rest: Expected, once the bot can compile: when the Hub's machine is too busy for every member's compile at
// once, the later ones wait in a queue, and each member is told his place in it.
test.todo(
  'S17-9 Hub 那台机器忙不过来时各人的编译排队，并告诉每个人排在第几（等机器人和会话同步的设计定下来）',
);

test(
  'S17-10 他一边让机器人干活，一边在自己电脑上用 Circle 做别的：互不影响，他电脑上的模型不为机器人多收一个请求',
  LIMIT,
  async (t) => {
    const midway = gate(t);
    const hub = await botHub(t, {
      complete: async (_home, _config, messages, signal) => {
        await midway.wait(signal);
        return 'bot reply to ' + messages.at(-1)!.content;
      },
    });
    const mac = hub.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    await mac.say(current, 'compile the cases');
    // While the bot works on the Hub's machine, he works in Circle on his own
    const local = await openStory(t, {
      replies: [answer('local answer one'), answer('local answer two')],
    });
    await local.app.submit('a question for my own Circle');
    assert.equal(local.app.state.messages.at(-1)?.content, 'local answer one');
    const working = await mac.history(current);
    assert.equal(
      working.active?.request !== undefined,
      true,
      'the bot is still at it',
    );
    midway.open();
    await untilHistory(
      mac,
      current,
      (h) => said(h).includes('bot reply to compile the cases'),
      'the bot to finish',
    );
    await local.app.submit('another question for my own Circle');
    assert.equal(local.app.state.messages.at(-1)?.content, 'local answer two');
    // His own model heard from his own Circle only: two requests for two turns, none for the bot
    assert.equal(local.model.requests.length, 2);
    assert.doesNotMatch(
      JSON.stringify(local.model.requests),
      /compile the cases|bot reply/,
    );
  },
);

// ---- S18: conversations on several computers ------------------------------------------------------------------------------

test(
  'S18-1 两台电脑同时开着：看到的是同一个会话，一边说的话另一边马上出现，机器人还在写的回答也看得到',
  LIMIT,
  async (t) => {
    const midway = gate(t);
    const hub = await botHub(t, {
      complete: async (_home, _config, messages, signal, token) => {
        const last = messages.at(-1)!.content;
        token('answering ' + last);
        if (last === 'hello from the Mac') await midway.wait(signal);
        return 'reply to ' + last;
      },
    });
    const mac = hub.computer(MEMBER, 'mac');
    const windows = hub.computer(MEMBER, 'windows');
    const onMac = await mac.discover();
    const onWindows = await windows.discover();
    assert.equal(onWindows.id, onMac.id, 'the same bot');
    assert.equal(onWindows.current, onMac.current, 'the same conversation');
    const first = await mac.say(onMac.current, 'hello from the Mac');
    // The other computer, asking once, already has what was said
    assert.deepEqual(said(await windows.history(onWindows.current)), [
      'hello from the Mac',
    ]);
    // and then the reply that is still being written
    const midway1 = await untilHistory(
      windows,
      onWindows.current,
      (h) =>
        h.active?.request === first.request &&
        h.active.draft === 'answering hello from the Mac',
      'the message and the reply under way to show on the other computer',
    );
    assert.deepEqual(said(midway1), ['hello from the Mac']);
    midway.open();
    await untilHistory(
      windows,
      onWindows.current,
      (h) => said(h).includes('reply to hello from the Mac'),
      'the reply',
    );
    // And the other way round
    await windows.say(onWindows.current, 'hello from Windows');
    const onMacNow = await untilHistory(
      mac,
      onMac.current,
      (h) => said(h).includes('reply to hello from Windows'),
      'the other computer to be heard',
    );
    assert.deepEqual(said(onMacNow), [
      'hello from the Mac',
      'reply to hello from the Mac',
      'hello from Windows',
      'reply to hello from Windows',
    ]);
    const onWindowsNow = await windows.history(onWindows.current);
    assert.deepEqual(
      onWindowsNow.events,
      onMacNow.events,
      'the very same events on both',
    );
  },
);

test(
  'S18-2 新电脑第一次登录：连上 Hub 就看到他的机器人和当前这个会话的全部记录，不用搬数据',
  LIMIT,
  async (t) => {
    const hub = await botHub(t, {
      complete: replying((last) => 'reply to ' + last),
    });
    const old = hub.computer(MEMBER, 'old-mac');
    const { id, current } = await old.discover();
    await talk(old, current, 'first question', 'reply to first question');
    await talk(old, current, 'second question', 'reply to second question');
    const known = await old.history(current);
    // A computer he has never used signs in: the bot and the conversation are there
    const fresh = hub.computer(MEMBER, 'new-laptop');
    const found = await fresh.discover();
    assert.equal(found.id, id);
    assert.equal(found.current, current);
    const all = await fresh.history(found.current);
    assert.deepEqual(all.events, known.events);
    assert.deepEqual(said(all), [
      'first question',
      'reply to first question',
      'second question',
      'reply to second question',
    ]);
  },
);

// S18-2, the rest: Expected: the new computer sees all of his earlier conversations too, not only the current one: a list of
// them to open any from. Today a computer reads the current conversation and a conversation whose number it already knows;
// nothing lists the earlier ones.
test.todo(
  'S18-2 新电脑登录后还能看到他以前所有的会话（一份列表，能打开其中任何一个）（等机器人和会话同步的设计定下来）',
);

// S18-3: Expected: on Windows 10 the bot compiles as it does from a MacBook, and nothing needs to be installed on his computer for
// it: the compile packs are on the Hub's machine. (That Circle's desktop runs on Windows 10 needs a Windows machine and is not a
// test here.)
test.todo(
  'S18-3 在 Windows 10 上通过机器人编译，和 MacBook 上一样，他电脑上不需要有编译包（等机器人和会话同步的设计定下来）',
);

test(
  'S18-4 一台电脑丢了、在 Hub 上断开：它再也读不了会话，别的电脑不受影响，会话还在 Hub 上',
  LIMIT,
  async (t) => {
    const hub = await botHub(t, {
      complete: replying((last) => 'reply to ' + last),
    });
    const lost = hub.computer(MEMBER, 'lost-mac');
    const kept = hub.computer(MEMBER, 'laptop');
    const { current } = await lost.discover();
    const before = await talk(
      lost,
      current,
      'a question',
      'reply to a question',
    );
    hub.revoke(lost.token);
    await assert.rejects(
      lost.history(current),
      (error: unknown) =>
        error instanceof RemoteBotError && error.status === 401,
    );
    await assert.rejects(
      lost.say(current, 'anyone there?'),
      (error: unknown) =>
        error instanceof RemoteBotError && error.status === 401,
    );
    // The other computer reads the same conversation, and goes on in it
    assert.deepEqual((await kept.history(current)).events, before.events);
    await talk(kept, current, 'still here', 'reply to still here');
  },
);

// S18-4, the rest: Expected: he disconnects a lost computer himself, on the Hub's web page, without the administrator.
// That page is the Hub's.
test.todo(
  'S18-4 他自己在 Hub 网页上断开丢了的那台电脑，不用管理员（Hub 一侧的页面；等机器人和会话同步的设计定下来）',
);

// S18-5: Expected: with many conversations he finds one by its time and by its mind map. Today there is no list and no
// search; a computer shows the one conversation.
test.todo(
  'S18-5 会话很多时能按时间和脑图找到（等机器人和会话同步的设计定下来）',
);

test(
  'S18-6 默认只有他自己能看他的会话：别的成员读不了也发不进，他自己的另一台电脑可以',
  LIMIT,
  async (t) => {
    const hub = await botHub(t, {
      complete: replying((last) => 'reply to ' + last),
    });
    const mine = hub.computer(MEMBER, 'mac');
    const colleague = hub.computer(OTHER, 'laptop');
    const { current } = await mine.discover();
    await talk(
      mine,
      current,
      'a private question',
      'reply to a private question',
    );
    for (const attempt of [
      () => colleague.history(current),
      () => colleague.say(current, 'let me in'),
      () => colleague.stop(current, 'any'),
    ])
      await assert.rejects(
        attempt(),
        (error: unknown) =>
          error instanceof RemoteBotError &&
          error.status === 404 &&
          error.code === 'conversation_not_found',
      );
    // His other computer is him
    assert.deepEqual(
      said(await hub.computer(MEMBER, 'phone').history(current)),
      ['a private question', 'reply to a private question'],
    );
  },
);

// S18-6, the rest: Expected: he can share one compile's conversation with a colleague, and then the colleague can read it;
// the administrator cannot read it unless it is shared with him. Today a conversation of the bot can be read by its member
// alone, and there is no way to share it.
test.todo(
  'S18-6 他可以把某一次编译的会话分享给同事，分享后同事能看；管理员默认也看不到（等机器人和会话同步的设计定下来）',
);

// S18-7: Expected: while the Hub's machine is down or being upgraded the bot cannot be used; when it is back every
// conversation is there and what was not finished is finished. Today a restart keeps every conversation (tests/remote-bot.test.ts),
// a message that was waiting is not run and a notice says so, and a reply that was under way is marked as of unknown outcome.
test.todo(
  'S18-7 Hub 停机或升级后恢复：会话都在，没编完的接着编（等机器人和会话同步的设计定下来）',
);

// S18-8: Expected: a conversation he had in Circle on his own computer is synchronised to the Hub like the bot's, so on
// another computer he sees the whole of it, and that computer's own model decides whether it can go on. Today a local
// session lives only on the computer it was made on.
test.todo(
  'S18-8 在本地 Circle 里编的会话也同步到 Hub，换一台电脑能看到完整的会话（等机器人和会话同步的设计定下来）',
);

// ---- S19: WeCom -----------------------------------------------------------------------------------------------------------
// The channel is apps/wecom and has tests of its own (npm --prefix apps/wecom test, which needs the dependencies of that folder
// installed). What those tests already assert is listed with this delivery; what they do not is below.

// S19-1: Expected: an account that is not bound yet and looks for the bot is told only how to bind: scan the code once. Nothing
// else is answered. Today it is told that the account is not bound or has no access, and to contact the administrator,
// and not how to bind.
test.todo(
  'S19-1 还没绑定就在企业微信里找机器人：只告诉他怎么绑定（扫码一次），别的不回答（等机器人和会话同步的设计定下来）',
);

// S19-3: Expected: a compile asked for in WeCom is done by the bot on the Hub's machine as in step 17, and its progress and
// result are sent back to WeCom. Today the bot cannot compile.
test.todo(
  'S19-3 在企业微信里让机器人编译：和第 17 步一样在 Hub 那台机器上做，进度和结果发回企业微信（等机器人和会话同步的设计定下来）',
);

// S19-4: Expected: a file sent to the bot in WeCom (a mind map, say) is put in his workspace and can be compiled as it is. Today the
// file is received, within limits of size and number, and is a file of the conversation; a compile cannot take it.
test.todo(
  'S19-4 在企业微信里发给机器人的文件放进他的工作区，可以直接拿来编译（等机器人和会话同步的设计定下来）',
);

// S19-6: Expected: when the bot needs his yes in manual mode, WeCom asks him, and he answers yes or no in WeCom. Today the bot
// asks nothing that needs a yes.
test.todo(
  'S19-6 机器人需要他同意（手动审批）时，在企业微信里问他，他回复同意或不同意（等机器人和会话同步的设计定下来）',
);

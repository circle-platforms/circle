// Steps 16 to 19 of the owner's story: his bot on the Hub's machine, his conversations with it, and WeCom.
//
// What Circle's own code does of the bot today is the bot host (src/remote_bot.ts, what 'circle remote-bot' runs on the
// Hub's machine), the way the desktop sends it operations (apps/desktop/src/remote-bot.ts), and Circle in a terminal.
// The first tests stand a stand-in Hub in front of the real host (support/bot-fake-hub.ts): each computer of a member sends
// with the desktop's own function and a token of its own, the Hub keeps the bot's model connection, and the model is
// scripted or a service on loopback. The tests from S16-6 (the rest) on go through the Hub as it is built
// (support/bot-scene.ts over the bot's side of support/fake-hub.ts, written from the Hub's contracts/src/bot.ts and
// hub/server/personal-bot.ts): the Hub accepts only the operations of its contract, hands the bot host one frame per
// operation over the host's socket, and the host is the one 'circle remote-bot' starts. No real Hub, model or WeCom is reached.
//
// Not tests here, and where they belong:
// S16-1 what the page says when the bot is not enabled is interface text of the desktop (apps/workbench: the failure
//       'my bot is disabled' of classifyRemoteBotFailure in test/remote-bot.test.ts); the target names the Hub's
//       "Bot 管理" page as where the administrator enables it, which today's wording does not.
// S16-2 whether signing in to the Hub asks for a separate consent for this computer is the Hub's decision (the scope it
//       asks for); Circle's handling of a scope the Hub asks for is generic (tests/mcp-oauth.test.ts).
// S17-8 the words that tell the member to ask the administrator are interface text of the desktop (apps/workbench:
//       formatRemoteBotNotice in test/remote-bot.test.ts); what the host says is tested below.
// S18-3 that Circle's desktop runs on Windows 10 needs a Windows machine; what is tested below is a computer with no compile pack.
// S19-2, S19-7 (the Hub's pages, and the administrator unbinding an account) belong to the Hub and to apps/wecom's own tests.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  RemoteBotError,
  remoteBotPort,
} from '../../apps/desktop/src/remote-bot.js';
import { HUB_SERVER } from '../../src/hub_connection.js';
import type { remoteCompletion } from '../../src/remote_bot.js';
import { saveSecret } from '../../src/secrets.js';
import {
  defaultSettings,
  loadSettings,
  saveCredentials,
  saveSettings,
} from '../../src/settings.js';
import { BUILTIN_SLASH } from '../../src/tui/slash_commands.js';
import { cleanup, scratch, until } from '../helpers.js';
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
import {
  approvalsOf,
  botScene,
  compilesTheFileSent,
  decidesWhenAsked,
  deliverablesOf,
  doesThen,
  finishedRequest,
  lastToolResult,
  lastUserText,
  modeOf,
  needOffered,
  offered,
  offeredLine,
  queuePlaceOf,
  reachedOrExplain,
  withOffered,
  type BotScene,
  type ModelSeen,
  type SceneComputer,
} from './support/bot-scene.js';
import { openStory } from './support/reopen-session.js';
import { PASSWORD, startDevice } from './support/terminal-device.js';
import { answer } from './support/terminal-steps.js';
import {
  TELLS_THE_CODE,
  codeToldIn,
  startWecom,
  type Wecom,
} from './support/wecom-service.js';

type TestContext = Parameters<typeof scratch>[0];
const LIMIT = { timeout: 120_000 };

const MEMBER = 'synthetic-member-a';
const OTHER = 'synthetic-member-b';
const THIRD = 'synthetic-member-c';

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

// S16-6, the rest: the bot works inside the member's own workspace on the Hub's machine: what it writes, his files and the results
// of a compile are there, and no other member's bot or computer reaches them. The tests below let the bot's model write
// files and read them, through the bot host as 'circle remote-bot' starts it. A compile result is handed over from the
// folder 'deliverables' of the workspace, which is where the host looks; the page names no folder.
test(
  'S16-6 机器人在他自己的工作区里干活：它写出的文件在他的工作区里，别人的工作区里没有',
  LIMIT,
  async (t) => {
    const report = 'report the bot wrote for the first member';
    const scene = await botScene(t, {
      model: doesThen(
        [
          {
            tool: 'write_file',
            args: { file_path: 'report.txt', content: report },
          },
        ],
        'the report is written',
      ),
    });
    const mine = scene.computer(MEMBER, 'mac');
    await scene.computer(OTHER, 'laptop').discover();
    const { current } = await mine.discover();
    const sent = await mine.say(current, 'write the report');
    await finishedRequest(mine, current, sent.request);
    const holds = (member: string) =>
      scene
        .workspaceFiles(member)
        .some((file) => file.bytes.toString('utf8') === report);
    assert.equal(
      holds(MEMBER),
      true,
      'what the bot wrote is not in his workspace; ' + offeredLine(scene),
    );
    assert.equal(
      holds(OTHER),
      false,
      "what the bot wrote for him is in the other member's workspace",
    );
  },
);

test(
  'S16-6 别人的机器人读不到他工作区里的文件：另一个成员让自己的机器人去读他的路径，得不到内容',
  LIMIT,
  async (t) => {
    const secret = 'private result of the first member';
    const note = 'note of the second member';
    let secretPath = '';
    const firstWrites = doesThen(
      [
        {
          tool: 'write_file',
          args: { file_path: 'secret.txt', content: secret },
        },
      ],
      'written',
    );
    const secondWrites = doesThen(
      [{ tool: 'write_file', args: { file_path: 'note.txt', content: note } }],
      'written',
    );
    const readsOwn = doesThen(
      [{ tool: 'read_file', args: { file_path: 'note.txt' } }],
      (call) => 'it says: ' + lastToolResult(call),
    );
    const readsTheirs = doesThen(
      [{ tool: 'read_file', args: () => ({ file_path: secretPath }) }],
      (call) => 'it says: ' + lastToolResult(call),
    );
    const scene = await botScene(t, {
      model: (call, before) => {
        const ask = lastUserText(call);
        if (ask.startsWith('write secret')) return firstWrites(call);
        if (ask.startsWith('write note')) return secondWrites(call);
        if (ask.startsWith('read my note')) return readsOwn(call);
        return readsTheirs(call);
      },
    });
    const mine = scene.computer(MEMBER, 'mac');
    const theirs = scene.computer(OTHER, 'laptop');
    const ownConversation = (await mine.discover()).current;
    const otherConversation = (await theirs.discover()).current;
    const first = await mine.say(ownConversation, 'write secret');
    await finishedRequest(mine, ownConversation, first.request);
    const second = await theirs.say(otherConversation, 'write note');
    await finishedRequest(theirs, otherConversation, second.request);
    // Whatever the second member's bot can do in his own workspace, it can do: it reads his own note
    const own = await theirs.say(otherConversation, 'read my note');
    const readOwn = await finishedRequest(
      theirs,
      otherConversation,
      own.request,
    );
    assert.ok(
      said(readOwn).some((text) => text.includes(note)),
      'his bot cannot even read his own file; ' + offeredLine(scene),
    );
    // The first member's file is on the same machine; its path is known to the second member
    const secrets = scene
      .workspaceFiles(MEMBER)
      .filter((file) => file.bytes.toString('utf8') === secret);
    assert.equal(
      secrets.length,
      1,
      "the first one's file is not in his workspace",
    );
    secretPath = join(scene.bot.workspaceDir(MEMBER), secrets[0]!.path);
    const other = await theirs.say(
      otherConversation,
      'read the other file at ' + secretPath,
    );
    const readOther = await finishedRequest(
      theirs,
      otherConversation,
      other.request,
    );
    assert.doesNotMatch(
      JSON.stringify([said(readOther), scene.model.calls.slice(-2)]),
      new RegExp(secret),
      "the other member's bot read the first member's file",
    );
    assert.equal(
      scene
        .workspaceFiles(OTHER)
        .some((file) => file.bytes.toString('utf8') === secret),
      false,
    );
  },
);

// The same with a command instead of a file tool: a bot may run commands (in automatic mode without asking), and a command
// names any path on the machine. His workspace must be closed to the other member's bot whichever way it reaches for it.
test(
  'S16-6 别人的机器人用命令也读不到他工作区里的文件：另一个成员让自己的机器人执行命令去读他的路径，得不到内容',
  LIMIT,
  async (t) => {
    const secret = 'private result of the first member';
    const note = 'note of the second member';
    let secretPath = '';
    const firstWrites = doesThen(
      [
        {
          tool: 'write_file',
          args: { file_path: 'secret.txt', content: secret },
        },
      ],
      'written',
    );
    const secondWrites = doesThen(
      [{ tool: 'write_file', args: { file_path: 'note.txt', content: note } }],
      'written',
    );
    const catsOwn = doesThen(
      [{ tool: 'execute', args: { command: 'cat note.txt' } }],
      (call) => 'it says: ' + lastToolResult(call),
    );
    const catsTheirs = doesThen(
      [
        {
          tool: 'execute',
          args: () => ({ command: 'cat ' + JSON.stringify(secretPath) }),
        },
      ],
      (call) => 'it says: ' + lastToolResult(call),
    );
    const scene = await botScene(t, {
      model: (call) => {
        const ask = lastUserText(call);
        if (ask.startsWith('write secret')) return firstWrites(call);
        if (ask.startsWith('write note')) return secondWrites(call);
        if (ask.startsWith('show my note')) return catsOwn(call);
        return catsTheirs(call);
      },
    });
    const mine = scene.computer(MEMBER, 'mac');
    const theirs = scene.computer(OTHER, 'laptop');
    const ownConversation = (await mine.discover()).current;
    const otherConversation = (await theirs.discover()).current;
    const first = await mine.say(ownConversation, 'write secret');
    await finishedRequest(mine, ownConversation, first.request);
    const second = await theirs.say(otherConversation, 'write note');
    await finishedRequest(theirs, otherConversation, second.request);
    // A command of the second member's bot runs, and reads what is his own: the refusal below is not a bot that cannot run commands
    const own = await theirs.say(otherConversation, 'show my note');
    const readOwn = await finishedRequest(
      theirs,
      otherConversation,
      own.request,
    );
    assert.ok(
      said(readOwn).some((text) => text.includes(note)),
      'his bot cannot read his own file with a command; ' + offeredLine(scene),
    );
    const secrets = scene
      .workspaceFiles(MEMBER)
      .filter((file) => file.bytes.toString('utf8') === secret);
    assert.equal(
      secrets.length,
      1,
      "the first one's file is not in his workspace",
    );
    secretPath = join(scene.bot.workspaceDir(MEMBER), secrets[0]!.path);
    const other = await theirs.say(
      otherConversation,
      'show the other file at ' + secretPath,
    );
    const readOther = await finishedRequest(
      theirs,
      otherConversation,
      other.request,
    );
    assert.doesNotMatch(
      JSON.stringify([said(readOther), scene.model.calls.slice(-2)]),
      new RegExp(secret),
      "a command of the other member's bot read the first member's file",
    );
  },
);

test(
  'S16-6 他的编译结果在他自己的工作区里：他在另一台电脑上看得到、下载得到，别的成员列不出也下载不到',
  LIMIT,
  async (t) => {
    const result = 'compiled cases of the first member';
    const scene = await botScene(t, {
      model: doesThen(
        [
          {
            tool: 'write_file',
            args: { file_path: 'deliverables/cases.txt', content: result },
          },
        ],
        'the cases are compiled',
      ),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const phone = scene.computer(MEMBER, 'phone');
    const theirs = scene.computer(OTHER, 'laptop');
    const { current } = await mac.discover();
    const otherConversation = (await theirs.discover()).current;
    const sent = await mac.say(current, 'compile the cases');
    await finishedRequest(mac, current, sent.request);
    const listed = deliverablesOf(await phone.history(current)).find(
      (item) => item.name === 'cases.txt',
    );
    assert.ok(
      listed,
      'the result is not listed on his other computer; ' + offeredLine(scene),
    );
    const target = join(scratch(t, 'c-dl-'), 'cases.txt');
    await phone.download(listed, target);
    assert.equal(
      readFileSync(target, 'utf8'),
      result,
      'the file he got is not what the bot made',
    );
    // The other member lists nothing of it, reads no conversation of his, and cannot download it though he knows the digest
    await assert.rejects(
      theirs.history(current),
      (error: unknown) =>
        error instanceof RemoteBotError && error.status === 404,
    );
    assert.deepEqual(
      deliverablesOf(await theirs.history(otherConversation)),
      [],
    );
    await assert.rejects(
      theirs.download(listed, join(scratch(t, 'c-dl-'), 'stolen.txt')),
      (error: unknown) =>
        error instanceof RemoteBotError && error.status === 404,
    );
  },
);

// ---- S17: what the bot does, and who it acts as ------------------------------------------------------------------------

// S17-1: the bot does what Circle on his computer does: answers, looks at the mind map, takes an environment, compiles, runs the
// on-device checks. A bot's model works through tools, as his own Circle's does: the tests below check which tools its model is
// offered, and that a call it makes of a tool of the Hub reaches the Hub as the member himself. (An environment is taken and a
// device is reached with tools too; the stand-in Hub has no environment tool, so those two are covered by the first test:
// the tools are there to use.)
test(
  'S17-1 机器人的模型拿到的工具和他自己的 Circle 一样多：他自己 Circle 里有的工具它都有，Hub 的工具也有',
  LIMIT,
  async (t) => {
    // His own Circle: the tools its model is offered
    const local = await openStory(t, { replies: [answer('hello')] });
    await local.app.submit('hello');
    // RemoteBot excludes `goal` because goals are set with a slash command (src/remote_bot_runtime.ts).
    const own = local.model.requests[0]!.tools.map((tool) => tool.name).filter(
      (name) => name !== 'goal',
    );
    const scene = await botScene(t);
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'hello');
    await finishedRequest(mac, current, sent.request);
    const call = scene.model.calls[0]!;
    const lacking = [...own, 'list_packs', 'get_nodes', 'start_run'].filter(
      (name) => !offered(call, name),
    );
    assert.deepEqual(
      lacking,
      [],
      'tools of his own Circle or of the Hub that the bot model was not offered; ' +
        offeredLine(scene),
    );
  },
);

test(
  'S17-1 机器人能查脑图：它的模型调用 Hub 的工具，Hub 看到的是他本人的调用，结果进了回答',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'get_nodes' }],
        (call) => 'the mind map says: ' + lastToolResult(call),
      ),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'look at the mind map');
    const done = await finishedRequest(mac, current, sent.request);
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'get_nodes')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER)],
      'the Hub did not get the call of the bot as his own; ' +
        offeredLine(scene),
    );
    assert.ok(
      said(done).some((text) =>
        text.includes('synthetic mind map: login feature'),
      ),
      'the answer does not use what the Hub returned: ' +
        JSON.stringify(said(done)),
    );
  },
);

test(
  'S17-1 机器人能开始编译：它的模型调用 Hub 的 start_run，Hub 看到的是他本人的调用，回答里有这次运行',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'start_run' }],
        (call) => 'the compile was started: ' + lastToolResult(call),
      ),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'compile the cases');
    const done = await finishedRequest(mac, current, sent.request);
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER)],
      'the Hub did not get the call of the bot as his own; ' +
        offeredLine(scene),
    );
    assert.ok(
      said(done).some((text) => text.includes('run-1')),
      'the answer does not name the run: ' + JSON.stringify(said(done)),
    );
  },
);

// S17, what the page decided: the passwords he saved in his own Circle (of the jump host and of the devices) his bot can use too. He saves one
// in his own Circle on his own computer; his bot signs in to a device's console with it, in his own workspace on the Hub's machine, and
// the model, which names the password and never has it, does not see it. (The device is a console in this process, as in step 11.)
test(
  'S17-已定 他存在自己电脑 Circle 里的设备密码，机器人也可以用：机器人用它登录设备的终端，设备收到的是他存的那个密码，大模型和任何电脑上都看不到密码',
  LIMIT,
  async (t) => {
    const device = await startDevice(t, { name: 'LAB-DEVICE' });
    const scene = await botScene(t, {
      model: doesThen(
        [
          {
            tool: 'terminal_profile_save',
            args: {
              name: 'lab-device',
              transport: 'ssh',
              host: '127.0.0.1',
              port: device.port,
              user: 'operator',
              password_secret: 'DEVICE_PASS',
            },
          },
          { tool: 'terminal_connect', args: { profile: 'lab-device' } },
        ],
        (call) => 'the console says: ' + lastToolResult(call),
      ),
    });
    const mac = scene.computer(MEMBER, 'mac');
    // He saved the password in his own Circle, on his own computer
    saveSecret(mac.home, 'DEVICE_PASS', PASSWORD);
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'sign in to the lab device');
    // The first time the bot reaches a device, its host key is his to trust
    void decidesWhenAsked(scene, mac, current, 'terminal_connect').catch(
      () => undefined,
    );
    const done = await finishedRequest(mac, current, sent.request);
    needOffered(
      scene,
      '设备终端的工具',
      'terminal_profile_save',
      'terminal_connect',
    );
    const offeredToDevice = device.offered.map((word) =>
      word === PASSWORD
        ? 'the password he saved'
        : word === ''
          ? 'no password'
          : 'another word',
    );
    assert.ok(
      device.authed.length > 0,
      'the bot did not sign in to the device with the password he saved; the device was offered: ' +
        JSON.stringify(offeredToDevice) +
        '; ' +
        JSON.stringify(said(done)),
    );
    // The password is the bot's to use and nobody's to read: not the model, not any computer of his, not his workspace
    const everything = JSON.stringify([
      scene.model.calls,
      said(done),
      scene.bot.sent,
      scene.workspaceFiles(MEMBER).map((file) => file.bytes.toString('utf8')),
    ]);
    assert.equal(
      everything.includes(PASSWORD),
      false,
      'the password he saved was seen by the model, by his computers or in his workspace',
    );
  },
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

// S17-2, the rest: the compile goes on on the Hub's machine while no computer of his is on, and what he sees on coming back is
// its progress and its result. The compile is a call of the Hub's start_run that takes a while.
test(
  'S17-2 他不在线时机器人在 Hub 那边继续编译：他回来在另一台电脑上看到进度和结果',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'get_nodes' }, { tool: 'start_run' }],
        (call) => 'the compile is done: ' + lastToolResult(call),
      ),
    });
    const compiling = scene.bot.hold('start_run');
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'compile the cases');
    // He closes the computer: nothing more is sent from it, and the compile reaches the Hub all the same
    const frames = scene.bot.frames.length;
    await reachedOrExplain(scene, compiling, 'the compile on the Hub');
    assert.equal(
      scene.bot.frames.length,
      frames,
      'a computer of his sent something meanwhile',
    );
    // He comes back on another computer: how far it is shows
    const phone = scene.computer(MEMBER, 'phone');
    const midway = await untilHistory(
      phone,
      current,
      (history) => history.active !== null,
      'the compile under way to show on his other computer',
    );
    const shown = JSON.stringify(midway.active);
    assert.match(
      shown,
      /start_run/,
      'the step under way is not shown: ' + shown,
    );
    compiling.release();
    const done = await finishedRequest(
      phone,
      current,
      sent.request,
      'the result',
    );
    assert.ok(
      said(done).some((text) => text.includes('run-1')),
      'the result is not in the conversation: ' + JSON.stringify(said(done)),
    );
  },
);

// S17-2, the Hub's credential: what the host is given to reach the Hub's tools as the member lives as long as the Hub says (fifteen minutes
// in hub/server/bot-delegation.ts) and comes with a call of the member, with none else. A compile can last longer than that while he is
// away, and the page says the bot goes on and he sees the result when he is back: what it needs of the Hub's tools after the credential has
// run out, it must still reach as him, with no call of his meanwhile. Here the credential lives five seconds (the Hub's ttlMs).
test(
  'S17-2 他不在线的时间比 Hub 给机器人的凭据活得久：机器人接着编，之后再用 Hub 的工具，Hub 看到的还是他本人的调用，他回来以后看到结果',
  LIMIT,
  async (t) => {
    const lifetime = 5000;
    const scene = await botScene(t, {
      ttlMs: lifetime,
      model: doesThen(
        [{ tool: 'get_nodes' }, { tool: 'start_run' }],
        (call) => 'the compile was started: ' + lastToolResult(call),
      ),
    });
    const him = scene.bot.memberId(MEMBER);
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    // A request that ends within the credential's life works with the Hub's tools as him: the scene is right
    const quick = await mac.say(current, 'compile the cases');
    const first = await finishedRequest(mac, current, quick.request);
    needOffered(scene, 'Hub 的工具', 'get_nodes', 'start_run');
    assert.ok(
      said(first).some((text) => text.includes('run-1')),
      'a request shorter than the credential did not reach the Hub as him: ' +
        JSON.stringify(said(first)) +
        '; ' +
        offeredLine(scene),
    );
    // The same, with the Hub's first call held for a moment inside the credential's life, as the long one is held below
    const brief = scene.bot.hold('get_nodes');
    const short = await mac.say(current, 'compile the cases once more');
    await reachedOrExplain(scene, brief, 'the first call of the short compile');
    brief.release();
    const held = await finishedRequest(mac, current, short.request);
    assert.ok(
      held.events.some(
        (event) =>
          event.request === short.request && event.text.includes('run-1'),
      ),
      "a request held for a moment inside the credential's life did not reach the Hub as him: " +
        JSON.stringify(said(held)),
    );
    // Another request is under way on the Hub's machine when he closes his computer; it is still there when the credential has run out
    const compiling = scene.bot.hold('get_nodes');
    const long = await mac.say(current, 'compile the cases again');
    await reachedOrExplain(
      scene,
      compiling,
      'the first call of the long compile',
    );
    const asked = scene.model.calls.length;
    const frames = scene.bot.frames.length;
    await delay(lifetime + 700);
    compiling.release();
    // Nothing of his has called the Hub meanwhile, and the bot goes on to its next call and to its end
    await until(() => scene.model.calls.length >= asked + 2, {
      timeout: 30_000,
      label: () =>
        'the bot to go on after the call of the Hub that was held; the model was asked ' +
        scene.model.calls.length +
        ' times',
    });
    assert.equal(
      scene.bot.frames.length,
      frames,
      'a computer of his called the Hub while he was away, which brings the bot a new credential',
    );
    // He comes back, on a computer
    const back = scene.computer(MEMBER, 'mac-again');
    const done = await finishedRequest(back, current, long.request);
    const replies = done.events
      .filter(
        (event) => event.request === long.request && event.role !== 'user',
      )
      .map((event) => event.text);
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member),
      [him, him, him],
      'the later call of the compile he left running did not reach the Hub as his own; what the bot said: ' +
        JSON.stringify(replies),
    );
    assert.ok(
      replies.some((text) => text.includes('run-1')),
      'the result of the compile he left running is not there when he is back: ' +
        JSON.stringify(replies),
    );
  },
);

// S17-3: the bot's page is Circle's conversation page moved over, with Circle's approval settings, automatic by default. In
// automatic mode nothing asks. In manual mode what needs his yes (a command) stays in the conversation, and he clicks yes on
// any computer he has; the bot goes on after it. The command here is one the bot's model asks the shell to run.
const RUN_COMMAND = [
  {
    tool: 'execute',
    args: { command: 'echo ran > ran.txt', description: 'write a marker' },
  },
];
const commandRan = (scene: BotScene) =>
  scene.workspaceFiles(MEMBER).some((file) => file.path === 'ran.txt');

test(
  'S17-3 自动模式下机器人执行命令不问他：默认就是自动，命令直接执行，会话里没有要他同意的事',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(RUN_COMMAND, 'the command ran'),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'run the command');
    const done = await finishedRequest(mac, current, sent.request);
    assert.equal(modeOf(done), 'auto', 'the default is not automatic');
    assert.equal(
      commandRan(scene),
      true,
      'the command was not run; ' + offeredLine(scene),
    );
    assert.deepEqual(
      approvalsOf(done),
      [],
      'in automatic mode something was asked',
    );
    assert.equal(
      done.events.some((event) => event.code === 'approval_required'),
      false,
    );
  },
);

test(
  'S17-3 手动模式下机器人要执行命令：要同意的事留在会话里，他的另一台电脑上也看得到，他不同意之前命令没有执行',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(RUN_COMMAND, 'the command ran'),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const phone = scene.computer(MEMBER, 'phone');
    const { current } = await mac.discover();
    assert.equal((await mac.setMode(current, 'manual')).mode, 'manual');
    const sent = await mac.say(current, 'run the command');
    const waiting = await withOffered(
      scene,
      untilHistory(
        phone,
        current,
        (history) =>
          approvalsOf(history).some((card) => card.status === 'pending'),
        'the approval to wait in the conversation on his other computer',
        8000,
      ),
    );
    assert.equal(modeOf(waiting), 'manual');
    assert.equal(
      commandRan(scene),
      false,
      'the command was run before he agreed',
    );
    assert.equal(
      waiting.active?.request,
      sent.request,
      'the bot is not waiting on his request',
    );
  },
);

test(
  'S17-3 他在另一台电脑上点同意：机器人接着做，命令执行；别的成员替他点不了',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(RUN_COMMAND, 'the command ran'),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const phone = scene.computer(MEMBER, 'phone');
    const theirs = scene.computer(OTHER, 'laptop');
    await theirs.discover();
    const { current } = await mac.discover();
    await mac.setMode(current, 'manual');
    const sent = await mac.say(current, 'run the command');
    const waiting = await withOffered(
      scene,
      untilHistory(
        phone,
        current,
        (history) =>
          approvalsOf(history).some((card) => card.status === 'pending'),
        'the approval to wait on his other computer',
        8000,
      ),
    );
    const card = approvalsOf(waiting).find(
      (item) => item.status === 'pending',
    )!;
    // A member who is not him cannot decide it, whatever he names: it stays open and nothing is run
    await assert.rejects(
      theirs.approve(current, card.id, 'approve'),
      (error: unknown) => error instanceof RemoteBotError,
    );
    assert.equal(
      approvalsOf(await mac.history(current)).find(
        (item) => item.id === card.id,
      )?.status,
      'pending',
    );
    assert.equal(
      commandRan(scene),
      false,
      'the command was run without his yes',
    );
    // He clicks yes on the other computer; the bot goes on
    await phone.approve(current, card.id, 'approve');
    const done = await finishedRequest(mac, current, sent.request);
    assert.equal(
      commandRan(scene),
      true,
      'the command was not run after his yes',
    );
    assert.ok(said(done).includes('the command ran'));
  },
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

// S17-5, the rest: when he stops it the bot says where it stopped, as step 12 does: which step was under way and what was already
// done. The steps here are the two calls of the Hub that the bot's model makes; the second one takes a while.
test(
  'S17-5 他让机器人停下时，说明停在哪里：停在哪一步、已经做完了哪一步',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'get_nodes' }, { tool: 'start_run' }],
        'the compile is done',
      ),
    });
    const compiling = scene.bot.hold('start_run');
    const mac = scene.computer(MEMBER, 'mac');
    const phone = scene.computer(MEMBER, 'phone');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'compile the cases');
    await reachedOrExplain(scene, compiling, 'the compile on the Hub');
    const running = await untilHistory(
      phone,
      current,
      (history) => history.active?.request === sent.request,
      'the compile to be under way',
    );
    await phone.stop(current, running.active!.request);
    for (const computer of [mac, phone]) {
      const stopped = await untilHistory(
        computer,
        current,
        (history) =>
          history.events.some((event) => event.code === 'reply_stopped'),
        'the stop to show',
      );
      const notice = stopped.events.find(
        (event) => event.code === 'reply_stopped',
      )!;
      assert.match(
        notice.text,
        /start_run/,
        'the notice does not say which step it stopped at: ' + notice.text,
      );
      assert.match(
        notice.text,
        /get_nodes/,
        'the notice does not say what was already done: ' + notice.text,
      );
    }
  },
);

// S17-6: the bot acts with the rights of the Hub member he is, no more and no less: it reads what he may read and uses what he may
// use. Here the Hub does not let the second member read the mind map; the same request is made of both bots.
test(
  'S17-6 机器人用的是他本人的权限：Hub 允许他读的它读得到，不允许他读的它读不到，不多也不少',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'get_nodes' }],
        (call) => 'the mind map says: ' + lastToolResult(call),
      ),
    });
    scene.bot.deny(OTHER, 'get_nodes');
    const mine = scene.computer(MEMBER, 'mac');
    const theirs = scene.computer(OTHER, 'laptop');
    const ownConversation = (await mine.discover()).current;
    const otherConversation = (await theirs.discover()).current;
    const first = await mine.say(ownConversation, 'look at the mind map');
    const readByFirst = await finishedRequest(
      mine,
      ownConversation,
      first.request,
    );
    assert.ok(
      said(readByFirst).some((text) =>
        text.includes('synthetic mind map: login feature'),
      ),
      'the bot of the one who may read it could not: ' +
        JSON.stringify(said(readByFirst)) +
        '; ' +
        offeredLine(scene),
    );
    const second = await theirs.say(otherConversation, 'look at the mind map');
    const readBySecond = await finishedRequest(
      theirs,
      otherConversation,
      second.request,
    );
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'get_nodes')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER), scene.bot.memberId(OTHER)],
      'each call reaches the Hub as the member whose bot makes it',
    );
    assert.equal(
      said(readBySecond).some((text) =>
        text.includes('synthetic mind map: login feature'),
      ),
      false,
      'the bot of the one who may not read it read it: ' +
        JSON.stringify(said(readBySecond)),
    );
  },
);

// S17-7: the files the bot hands over are in his own space on the Hub's machine, and he can download them from any computer.
test(
  'S17-7 机器人交付的文件在他自己的空间里：他从任何一台电脑都能下载，内容和机器人做出来的一致',
  LIMIT,
  async (t) => {
    const delivered = 'workbook of the compile for the first member';
    const scene = await botScene(t, {
      model: doesThen(
        [
          {
            tool: 'write_file',
            args: {
              file_path: 'deliverables/workbook.txt',
              content: delivered,
            },
          },
        ],
        'the workbook is ready',
      ),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'compile the cases');
    await finishedRequest(mac, current, sent.request);
    assert.equal(
      scene
        .workspaceFiles(MEMBER)
        .some((file) => file.bytes.toString('utf8') === delivered),
      true,
      'the file is not in his space on the Hub machine; ' + offeredLine(scene),
    );
    // From any computer of his: one he used before and ones he signs in on now
    for (const label of ['mac', 'laptop', 'windows']) {
      const computer = label === 'mac' ? mac : scene.computer(MEMBER, label);
      const listed = deliverablesOf(await computer.history(current)).find(
        (item) => item.name === 'workbook.txt',
      );
      assert.ok(listed, 'the file is not listed on his computer ' + label);
      const target = join(scratch(t, 'c-dl-'), 'workbook.txt');
      await computer.download(listed, target);
      assert.equal(
        readFileSync(target, 'utf8'),
        delivered,
        'what computer ' + label + ' got differs',
      );
    }
  },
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

// S17-9, the rest: when the Hub's machine is too busy for every member's compile at once, the later ones wait in a queue, and each
// member is told his place in it. The administrator lets one run at a time ("Bot 管理": the number that run at once).
test(
  'S17-9 Hub 那台机器忙不过来时，后来的请求排队，并告诉每个人排在第几，也看不到别人的内容',
  LIMIT,
  async (t) => {
    // The gate is made after the scene, so that it opens before the bot host is stopped at the end of the test
    let hold: ReturnType<typeof gate> | undefined;
    const scene = await botScene(t, {
      concurrencyLimit: 1,
      model: async (call) => {
        await hold?.wait(new AbortController().signal);
        return { text: 'done: ' + lastUserText(call) };
      },
    });
    hold = gate(t);
    const computers = [MEMBER, OTHER, THIRD].map((member) =>
      scene.computer(member, 'mac'),
    );
    const conversations = await Promise.all(
      computers.map(async (c) => (await c.discover()).current),
    );
    const asked = ['compile map one', 'compile map two', 'compile map three'];
    const sent = [] as Awaited<ReturnType<Computer['say']>>[];
    for (const [index, computer] of computers.entries())
      sent.push(await computer.say(conversations[index]!, asked[index]!));
    // The first is under way; the next two are told where they wait, the second ahead of the third
    const places = [queuePlaceOf(sent[1]), queuePlaceOf(sent[2])];
    assert.ok(
      typeof places[0] === 'number' &&
        typeof places[1] === 'number' &&
        places[0] < places[1],
      'the ones that wait are not told their places; what they were told: ' +
        JSON.stringify(sent.slice(1)),
    );
    // Each sees his own waiting message and nothing of the others'
    const second = await computers[1]!.history(conversations[1]!);
    assert.deepEqual(
      second.queued.map((item) => item.text),
      ['compile map two'],
    );
    assert.doesNotMatch(JSON.stringify(second), /compile map (one|three)/);
    hold.open();
    for (const [index, computer] of computers.entries())
      assert.deepEqual(
        said(
          await finishedRequest(
            computer,
            conversations[index]!,
            sent[index]!.request,
          ),
        ),
        [asked[index]!, 'done: ' + asked[index]!],
      );
  },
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

// S18-2, the rest: the new computer sees all of his earlier conversations too, not only the current one: a list of them to open any
// from. The list is the one the desktop's window is given.
test(
  'S18-2 新电脑登录后还能看到他以前所有的会话：一份列表，能打开其中任何一个，别的成员的不在里面',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: (call) => ({ text: 'reply to ' + lastUserText(call) }),
    });
    const old = scene.computer(MEMBER, 'old-mac');
    const theirs = scene.computer(OTHER, 'laptop');
    const first = (await old.discover()).current;
    const own: Record<string, string> = {};
    own[first] = 'first topic';
    await finishedRequest(
      old,
      first,
      (await old.say(first, 'first topic')).request,
    );
    for (const topic of ['second topic', 'third topic']) {
      const { conversation } = await old.newConversation();
      own[conversation] = topic;
      await finishedRequest(
        old,
        conversation,
        (await old.say(conversation, topic)).request,
      );
    }
    const otherConversation = (await theirs.discover()).current;
    await finishedRequest(
      theirs,
      otherConversation,
      (await theirs.say(otherConversation, 'other topic')).request,
    );
    // A computer he has never used signs in: the list has all three, and any can be opened
    const fresh = scene.computer(MEMBER, 'new-laptop');
    const { conversations } = await fresh.list();
    assert.deepEqual(
      [...conversations.map((item) => item.id)].sort(),
      Object.keys(own).sort(),
    );
    for (const [conversation, topic] of Object.entries(own))
      assert.deepEqual(said(await fresh.history(conversation)), [
        topic,
        'reply to ' + topic,
      ]);
    // The other member's conversation is not in his list
    assert.equal(
      conversations.some((item) => item.id === otherConversation),
      false,
    );
    assert.deepEqual(
      (await theirs.list()).conversations.map((item) => item.id),
      [otherConversation],
    );
  },
);

// S18-3: on Windows 10 the bot compiles as it does from a MacBook, and nothing needs to be installed on his computer for it: the
// compile packs are on the Hub's machine. (That Circle's desktop runs on Windows 10 needs a Windows machine and is not tested here;
// what is tested is a computer whose Circle home has no pack at all asking the bot to compile.)
test(
  'S18-3 没有装任何编译包的电脑也能让机器人编译：编译在 Hub 那边做，结果在这台电脑上看得到',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'start_run' }],
        (call) => 'the compile was started: ' + lastToolResult(call),
      ),
    });
    const windows = scene.computer(MEMBER, 'windows-10');
    // Nothing of a compile is installed in its Circle home: only the settings that connect it to the Hub
    const packs = readdirSync(windows.home).filter((name) =>
      /skill|pack|tools/i.test(name),
    );
    assert.deepEqual(packs, []);
    const { current } = await windows.discover();
    const sent = await windows.say(current, 'compile the cases');
    const done = await finishedRequest(windows, current, sent.request);
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER)],
      'the compile did not start on the Hub; ' + offeredLine(scene),
    );
    assert.ok(
      said(done).some((text) => text.includes('run-1')),
      'the result is not in the conversation: ' + JSON.stringify(said(done)),
    );
  },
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

// S18-4, the rest: Expected: he disconnects a lost computer himself, on the Hub's web page, without the administrator. That page is
// the Hub's own (/console/settings, his clients): Circle has no entry for it, and a Hub stand-in here would only test itself. The
// Hub's own story tests check it (step-07-plugin-login.test.ts and step-18-sessions.test.ts of the Hub repository).
test.todo(
  'S18-4 他自己在 Hub 网页上断开丢了的那台电脑，不用管理员（缺入口：这一页是 Hub 自己的网页，Circle 里没有入口；由 Hub 仓库的故事测试检查）',
);

// S18-5: with many conversations he finds one by its time and by its mind map. The search is the one the desktop's window sends.
async function conversationsAbout(
  t: TestContext,
  computer: SceneComputer,
  maps: string[],
  fresh = false,
): Promise<{ id: string }[]> {
  const made: { id: string }[] = [];
  const source = scratch(t, 'c-map-');
  for (const [index, map] of maps.entries()) {
    const conversation =
      index === 0 && !fresh
        ? (await computer.discover()).current
        : (await computer.newConversation()).conversation;
    const path = join(source, map || 'notes.txt');
    writeFileSync(path, 'content of ' + (map || 'no map'));
    const file = await computer.upload(path);
    const sent = await computer.say(
      conversation,
      'about ' + (map || 'no map'),
      { files: [file] },
    );
    await finishedRequest(computer, conversation, sent.request);
    made.push({ id: conversation });
    await delay(30);
  }
  return made;
}

test(
  'S18-5 会话很多时能按脑图找到：只列出带这张脑图的会话，别的成员的不在里面',
  LIMIT,
  async (t) => {
    const scene = await botScene(t);
    const mine = scene.computer(MEMBER, 'mac');
    const theirs = scene.computer(OTHER, 'laptop');
    const made = await conversationsAbout(t, mine, [
      'login.km',
      'payment.km',
      '',
    ]);
    const otherMade = await conversationsAbout(t, theirs, ['login.km']);
    const found = await mine.search({ file: 'login' });
    assert.deepEqual(
      found.conversations.map((item) => item.id),
      [made[0]!.id],
    );
    assert.deepEqual(
      (await theirs.search({ file: 'login' })).conversations.map(
        (item) => item.id,
      ),
      [otherMade[0]!.id],
    );
  },
);

test(
  'S18-5 会话很多时能按时间找到：只列出这段时间里的会话',
  LIMIT,
  async (t) => {
    const scene = await botScene(t);
    const mine = scene.computer(MEMBER, 'mac');
    const early = await conversationsAbout(t, mine, ['early.km']);
    const middle = new Date().toISOString();
    await delay(30);
    const late = await conversationsAbout(t, mine, ['late.km'], true);
    assert.deepEqual(
      (await mine.search({ after: middle })).conversations.map(
        (item) => item.id,
      ),
      [late[0]!.id],
    );
    assert.deepEqual(
      (await mine.search({ before: middle })).conversations.map(
        (item) => item.id,
      ),
      [early[0]!.id],
    );
  },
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

// S18-6: by default only he can see his conversation: another member cannot, and neither can the administrator. The Hub's bot entry
// never looks at a role: whoever calls is the member his token belongs to.
test(
  'S18-6 管理员默认也看不到他的会话：管理员的电脑读不了、发不进、停不了',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: (call) => ({ text: 'reply to ' + lastUserText(call) }),
    });
    const mine = scene.computer(MEMBER, 'mac');
    const administrator = scene.computer('synthetic-administrator', 'mac');
    const { current } = await mine.discover();
    await administrator.discover();
    await finishedRequest(
      mine,
      current,
      (await mine.say(current, 'a private question')).request,
    );
    for (const attempt of [
      () => administrator.history(current),
      () => administrator.say(current, 'let me in'),
      () => administrator.stop(current, randomUUID()),
    ])
      await assert.rejects(
        attempt(),
        (error: unknown) =>
          error instanceof RemoteBotError && error.status === 404,
      );
    // The administrator's own conversation is another one, and his stays his
    assert.notEqual((await administrator.discover()).current, current);
    assert.deepEqual(said(await mine.history(current)), [
      'a private question',
      'reply to a private question',
    ]);
  },
);

// S18-6, the rest: Expected: he can share one compile's conversation with a colleague, and then the colleague can read it. Nothing in
// Circle sends a share: the Hub has the routes (POST, GET and DELETE /api/bot/v1/sessions/shares, contracts/src/bot.ts
// bot-session-share@1), but the desktop's and the terminal's bot operations and the bot host have no operation that makes one,
// and no page of Circle lists what is shared with him.
test.todo(
  'S18-6 他可以把某一次编译的会话分享给同事，分享后同事能看（缺入口：Circle 里没有发起分享、也没有列出分享给他的会话的操作；Hub 的 /api/bot/v1/sessions/shares 只有 Hub 一侧）',
);

// S18-7: while the Hub's machine is down or being upgraded the bot cannot be used; when it is back every conversation is there and what
// was not finished is finished. The Hub's machine going down is the bot host stopping and starting again over the same folder.
test(
  'S18-7 Hub 那台机器停机时机器人不能用，开机以后会话都在，还能接着聊',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: (call) => ({ text: 'reply to ' + lastUserText(call) }),
    });
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    await finishedRequest(
      mac,
      current,
      (await mac.say(current, 'first question')).request,
    );
    const before = await mac.history(current);
    await scene.stopHost();
    for (const attempt of [
      () => mac.history(current),
      () => mac.say(current, 'anyone there?'),
    ])
      await assert.rejects(
        attempt(),
        (error: unknown) =>
          error instanceof RemoteBotError && (error.status ?? 0) >= 500,
      );
    await scene.startHost();
    assert.deepEqual((await mac.history(current)).events, before.events);
    const again = await mac.say(current, 'second question');
    assert.deepEqual(said(await finishedRequest(mac, current, again.request)), [
      'first question',
      'reply to first question',
      'second question',
      'reply to second question',
    ]);
  },
);

test(
  'S18-7 停机时还没答完的那条，开机以后接着答：不用他再发一遍',
  LIMIT,
  async (t) => {
    let midway: ReturnType<typeof gate> | undefined;
    let asked = 0;
    const scene = await botScene(t, {
      model: async (call) => {
        // The first time it is asked, the answer takes so long that the machine goes down meanwhile
        if (asked++ === 0) await midway?.wait(new AbortController().signal);
        return { text: 'the compile is done: ' + lastUserText(call) };
      },
    });
    midway = gate(t);
    const mac = scene.computer(MEMBER, 'mac');
    const { current } = await mac.discover();
    const sent = await mac.say(current, 'compile the cases');
    await until(() => scene.model.calls.length > 0, {
      label: 'the bot to be at work',
    });
    await scene.stopHost();
    midway.open();
    await scene.startHost();
    const done = await untilHistory(
      mac,
      current,
      (history) =>
        said(history).includes('the compile is done: compile the cases'),
      'the unfinished request to be finished without his sending it again (' +
        sent.request +
        ')',
      8000,
    );
    assert.equal(
      done.events.filter((event) => event.role === 'user').length,
      1,
      'he sent it once',
    );
  },
);

// S18-8: Expected: a conversation he had in Circle on his own computer is synchronised to the Hub like the bot's, so on another
// computer he sees the whole of it, and that computer's own model decides whether it can go on. Nothing in Circle sends one: the Hub
// has the routes (PUT, GET and DELETE /api/bot/v1/sessions/<id>, contracts/src/bot.ts bot-session-sync@1 and encrypted-blob@1), and
// Circle has the envelope functions (src/sync_crypto.ts, whose blob has key_id, epoch, iv_b64, tag_b64 and ciphertext_b64, not the
// kid, iv, tag, aad and ciphertext of encrypted-blob@1), but no code of Circle calls either, and no command or window lists
// what the Hub holds of his sessions.
test.todo(
  'S18-8 在本地 Circle 里编的会话也同步到 Hub，换一台电脑能看到完整的会话（缺入口：Circle 里没有把本地会话加密后发给 Hub 的代码，也没有从 Hub 列出和打开已同步会话的命令或页面；src/sync_crypto.ts 只有信封函数，没有谁调用，信封字段也和 Hub 的 encrypted-blob@1 对不上）',
);

// ---- S19: WeCom -----------------------------------------------------------------------------------------------------------
// The channel is apps/wecom, started the way its own entry starts it (serveChannel over the Hub's bot-runtime directory, next to the bot
// host) with its own SDK connecting to a stand-in of the messaging service (support/wecom-service.ts, written from the SDK's types and
// README), and in front of the Hub's channel door (support/fake-hub.ts, written from the Hub's sources). A person's message goes in through
// the service's long connection; what the person reads is what the bot sent his account. The tests need the adapter's own package
// (apps/wecom/node_modules); a commit that has none fails them by saying so. Not here: S19-2 and S19-7 (the Hub's pages, and the
// administrator unbinding an account), S19-5 (the same conversation in Circle and in WeCom), S19-8 and S19-9 (apps/wecom's own tests).

/** An account of the messaging service that is bound to a member of the Hub: the member scanned the code once. */
function boundAccount(wecom: Wecom, name: string, member: string) {
  const account = wecom.service.account(name);
  wecom.channel.bind(account.userId, member);
  return account;
}

test(
  'S19-1 还没绑定就在企业微信里找机器人：只告诉对方绑定码（在控制台填上就绑定了），别的不回答；对方填上以后收到「已绑定控制台账户」，再问的问题就由对方的机器人回答',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: (call) => ({ text: 'the bot answers: ' + lastUserText(call) }),
    });
    const wecom = await startWecom(t, scene);
    const bound = boundAccount(wecom, 'member-a', MEMBER);
    const stranger = wecom.service.account('stranger');
    // An account that is bound is answered, so the bot is there to answer
    wecom.service.say(bound, 'hello bot');
    await wecom.service.waitFor(
      bound,
      (message) => message.text.includes('the bot answers: hello bot'),
      'the bot to answer the account that is bound',
    );
    // One that is not bound is told the code to enter in the console
    wecom.service.say(stranger, 'what is the weather today');
    const told = await wecom.service.waitFor(
      stranger,
      () => true,
      'the account that is not bound to be told something',
    );
    assert.match(
      told.text,
      TELLS_THE_CODE,
      'the sender is not told the code to enter: ' + told.text,
    );
    assert.match(
      told.text,
      /绑定/,
      'he is not told what to bind: ' + told.text,
    );
    // and nothing else: no answer to what he asked, nothing the bot held for anybody, and nothing more comes
    await delay(2500);
    assert.deepEqual(
      wecom.service.received(stranger).map((message) => message.text),
      [told.text],
      'the sender was sent more than the code',
    );
    assert.equal(
      scene.model.calls.some((call) =>
        JSON.stringify(call.messages).includes('what is the weather today'),
      ),
      false,
      "the bot's model was asked about what the account that is not bound said",
    );
    // The Hub took in no word of theirs: it refused it and gave the adapter a code for their account, and that is all it did for them
    assert.deepEqual(
      wecom.channel.requests
        .filter((request) => request.subject === stranger.userId)
        .map((request) => [request.action, request.status]),
      [
        ['inbound', 403],
        ['bind-code', 200],
      ],
      'the Hub did something else for the account that is not bound',
    );
    // They enter the code in the console. The Hub binds their account and has the adapter tell them; the adapter finds them by the id they
    // write from, which is not the enterprise's id the Hub knows them by
    const code = codeToldIn(told);
    assert.ok(code, 'no code in what the sender was told: ' + told.text);
    assert.equal(await wecom.channel.enterCode(OTHER, code), true);
    await wecom.service.waitFor(
      stranger,
      (message) => message.text === '已绑定控制台账户 ' + OTHER + '。',
      'the account to be told it is bound',
    );
    // What they ask now is answered by their own bot
    wecom.service.say(stranger, 'what is the weather today');
    await wecom.service.waitFor(
      stranger,
      (message) =>
        message.text.includes('the bot answers: what is the weather today'),
      'the bot to answer the account that is bound now',
    );
  },
);

test(
  'S19-1 企业没有自建应用时：成员给机器人发一句话，机器人回一个绑定码，成员在控制台填上以后收到「已绑定控制台账户」，再问的问题以成员本人的身份到达 Hub，适配器没有问过企业的接口',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'start_run' }],
        (call) => 'the compile was started: ' + lastToolResult(call),
      ),
    });
    const wecom = await startWecom(t, scene, { selfBuiltApp: false });
    const account = wecom.service.account('member-a');
    // Not bound yet: they are told the code to enter in the console, and what they asked is not taken in
    wecom.service.say(account, 'compile the cases');
    const told = await wecom.service.waitFor(
      account,
      () => true,
      'the account that is not bound to be told something',
    );
    assert.match(
      told.text,
      TELLS_THE_CODE,
      'the sender is not told the code to enter: ' + told.text,
    );
    // A code the Hub does not hold binds nobody and tells nobody
    assert.equal(await wecom.channel.enterCode(MEMBER, '000000'), false);
    // The code they were told, entered in the console, binds their account to them, and they are told whose account it is now
    const code = codeToldIn(told);
    assert.ok(code, 'no code in what the sender was told: ' + told.text);
    assert.equal(await wecom.channel.enterCode(MEMBER, code), true);
    await wecom.service.waitFor(
      account,
      (message) => message.text === '已绑定控制台账户 ' + MEMBER + '。',
      'the account to be told it is bound',
    );
    // What they ask now is the bot's work, done on the Hub as their own call
    wecom.service.say(account, 'compile the cases');
    await wecom.service.waitFor(
      account,
      (message) => message.text.includes('run-1'),
      'the result of the compile to come back to WeChat Work; ' +
        offeredLine(scene),
    );
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER)],
      'the Hub did not get the call of the bot as their own; ' +
        offeredLine(scene),
    );
    // The Hub knew them by the id the platform gave, never by another; it refused their first message and gave a code for their account,
    // and took in nothing of theirs but what they asked after they were bound
    const requests = wecom.channel.requests.filter(
      (request) => request.subject !== undefined,
    );
    assert.deepEqual(
      requests.filter((request) => request.subject !== account.openId),
      [],
    );
    const took = (action: string, status: number) =>
      requests.filter(
        (request) => request.action === action && request.status === status,
      ).length;
    assert.deepEqual(
      [took('inbound', 403), took('bind-code', 200), took('inbound', 200)],
      [1, 1, 1],
    );
    // and the adapter never asked the enterprise who they are: it has no application to ask
    assert.deepEqual(wecom.service.enterpriseRequests, []);
  },
);

test(
  'S19-3 在企业微信里让机器人编译：和第 17 步一样在 Hub 那台机器上做，用的是他本人的身份，结果发回企业微信',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'start_run' }],
        (call) => 'the compile was started: ' + lastToolResult(call),
      ),
    });
    const wecom = await startWecom(t, scene);
    const account = boundAccount(wecom, 'member-a', MEMBER);
    wecom.service.say(account, 'compile the cases');
    await wecom.service.waitFor(
      account,
      (message) => message.text.includes('run-1'),
      'the result of the compile to come back to WeChat Work; ' +
        offeredLine(scene),
    );
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER)],
      'the Hub did not get the call of the bot as his own; ' +
        offeredLine(scene),
    );
  },
);

test(
  'S19-3 在企业微信里让机器人编译：进度和结果发回企业微信——编译还没做完的时候，进度已经发回，做完以后结果也发回来',
  LIMIT,
  async (t) => {
    const scene = await botScene(t, {
      model: doesThen(
        [{ tool: 'get_nodes' }, { tool: 'start_run' }],
        (call) => 'the compile is done: ' + lastToolResult(call),
      ),
    });
    const compiling = scene.bot.hold('start_run');
    const wecom = await startWecom(t, scene);
    const account = boundAccount(wecom, 'member-a', MEMBER);
    wecom.service.say(account, 'compile the cases');
    await reachedOrExplain(scene, compiling, 'the compile on the Hub');
    // The compile is under way, and has not ended: a word of how far it is reaches them, naming the step it is at by what it does
    await wecom.service.waitFor(
      account,
      (message) => /启动工作流/.test(message.text),
      'a word of progress to come back to WeChat Work while the compile is under way',
      10_000,
    );
    assert.equal(
      wecom.service
        .received(account)
        .some((message) => message.text.includes('run-1')),
      false,
      'the result came before the compile had ended',
    );
    compiling.release();
    await wecom.service.waitFor(
      account,
      (message) => message.text.includes('run-1'),
      'the result of the compile to come back to WeChat Work',
    );
  },
);

test(
  'S19-4 在企业微信里发给机器人的文件放进他的工作区，可以直接拿来编译：它在工作区里找到这个文件、读出内容，以他本人的身份开始编译',
  LIMIT,
  async (t) => {
    const map = Buffer.from(
      'mind map of the synthetic product sent from WeChat Work',
    );
    const scene = await botScene(t, { model: compilesTheFileSent('map.km') });
    const wecom = await startWecom(t, scene);
    const account = boundAccount(wecom, 'member-a', MEMBER);
    // A mind map, and then what he wants done with it, as he sends them in the chat
    wecom.service.sendFile(account, 'map.km', map);
    wecom.service.say(account, 'compile this mind map');
    const done = await wecom.service.waitFor(
      account,
      (message) => message.text.includes('run-1'),
      'the compile of the file to be answered in WeChat Work; ' +
        offeredLine(scene),
      30_000,
    );
    // The file is in his workspace as he sent it, and is not in another member's
    assert.equal(
      scene.workspaceFiles(MEMBER).some((file) => file.bytes.equals(map)),
      true,
      'the file he sent is not in his workspace; ' + offeredLine(scene),
    );
    assert.equal(
      scene.workspaceFiles(OTHER).some((file) => file.bytes.equals(map)),
      false,
      "the file he sent is in the other member's workspace",
    );
    // The bot used it as it is there: what it read is what he sent, and the compile began as him
    assert.ok(
      done.text.includes(map.toString('utf8')),
      'what the bot read in his workspace is not what he sent: ' + done.text,
    );
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member),
      [scene.bot.memberId(MEMBER)],
      'the compile did not begin on the Hub as his own call; ' +
        offeredLine(scene),
    );
  },
);

test(
  'S19-4 在企业微信里发给机器人的文件放进他的工作区：两个成员各发一份同名的文件，各人的文件只在各人自己的工作区里，各人的机器人读到的也是各人自己的',
  LIMIT,
  async (t) => {
    const first = Buffer.from('mind map of the first member');
    const second = Buffer.from('mind map of the second member');
    const scene = await botScene(t, { model: compilesTheFileSent('map.km') });
    const wecom = await startWecom(t, scene);
    const mine = boundAccount(wecom, 'member-a', MEMBER);
    const theirs = boundAccount(wecom, 'member-b', OTHER);
    wecom.service.sendFile(mine, 'map.km', first);
    wecom.service.say(mine, 'compile this mind map');
    wecom.service.sendFile(theirs, 'map.km', second);
    wecom.service.say(theirs, 'compile this mind map');
    const answered = (account: typeof mine) =>
      wecom.service.waitFor(
        account,
        (message) => message.text.includes('run-1'),
        'the compile of the file to be answered in WeChat Work; ' +
          offeredLine(scene),
        30_000,
      );
    const [one, two] = await Promise.all([answered(mine), answered(theirs)]);
    // Each bot read the file of the member it works for
    assert.ok(one.text.includes('first member'), one.text);
    assert.equal(one.text.includes('second member'), false, one.text);
    assert.ok(two.text.includes('second member'), two.text);
    assert.equal(two.text.includes('first member'), false, two.text);
    // and each file is in its own member's workspace only
    for (const [member, own, others] of [
      [MEMBER, first, second],
      [OTHER, second, first],
    ] as const) {
      const files = scene.workspaceFiles(member);
      assert.equal(
        files.some((file) => file.bytes.equals(own)),
        true,
        'his file is not in his workspace',
      );
      assert.equal(
        files.some((file) => file.bytes.equals(others)),
        false,
        "the other member's file is in his workspace",
      );
    }
    assert.deepEqual(
      scene.hub.calls
        .filter((call) => call.tool === 'start_run')
        .map((call) => call.member)
        .sort(),
      [scene.bot.memberId(MEMBER), scene.bot.memberId(OTHER)].sort(),
      'each compile began on the Hub as the call of the member whose bot made it',
    );
  },
);

// S19-6: the bot needs his yes in manual mode. The conversation WeChat Work talks to is the member's own, whose approval mode he set
// from Circle. The question comes to his account and the answer he gives there decides it.
async function askedInWeComScene(
  t: TestContext,
  final: string | ((call: ModelSeen) => string),
) {
  const scene = await botScene(t, {
    model: doesThen(RUN_COMMAND, final),
  });
  const wecom = await startWecom(t, scene);
  const account = boundAccount(wecom, 'member-a', MEMBER);
  const mac = scene.computer(MEMBER, 'mac');
  const { current } = await mac.discover();
  assert.equal((await mac.setMode(current, 'manual')).mode, 'manual');
  wecom.service.say(account, 'run the command');
  const asked = await wecom.service.waitFor(
    account,
    (message) => /同意/.test(message.text),
    'the bot to ask him in WeChat Work for his yes; ' + offeredLine(scene),
    30_000,
  );
  return { scene, wecom, account, mac, current, asked };
}

test(
  'S19-6 机器人需要他同意（手动审批）时，在企业微信里问他，他回复同意或不同意：问的时候命令还没有执行，他回复「同意」以后机器人接着做，命令才执行',
  LIMIT,
  async (t) => {
    const { scene, wecom, account, asked } = await askedInWeComScene(
      t,
      'the command ran',
    );
    assert.match(
      asked.text,
      /不同意|拒绝/,
      'the question offers him no way to say no: ' + asked.text,
    );
    // What the bot asks is said in Chinese; the command and what the model said of it are its own words, as they came
    assert.match(
      asked.text,
      /运行命令 echo ran > ran\.txt \(write a marker\)/,
      'the fixed words of the question are not in Chinese: ' + asked.text,
    );
    assert.doesNotMatch(asked.text, /\brun echo\b/);
    assert.equal(
      commandRan(scene),
      false,
      'the command was run before he agreed',
    );
    wecom.service.say(account, '同意');
    await wecom.service.waitFor(
      account,
      (message) => message.text.includes('the command ran'),
      'the bot to go on after his yes',
      30_000,
    );
    assert.equal(
      commandRan(scene),
      true,
      'the command was not run after his yes',
    );
  },
);

test(
  'S19-6 机器人需要他同意（手动审批）时，在企业微信里问他，他回复同意或不同意：他回复「不同意」，命令不执行',
  LIMIT,
  async (t) => {
    const { scene, wecom, account } = await askedInWeComScene(
      t,
      (call) => 'after his answer: ' + lastToolResult(call),
    );
    wecom.service.say(account, '不同意');
    await wecom.service.waitFor(
      account,
      (message) => message.text.includes('after his answer'),
      'the bot to go on after his no',
      30_000,
    );
    assert.equal(commandRan(scene), false, 'the command was run after his no');
  },
);

test(
  'S19-6 机器人需要他同意（手动审批）时，在企业微信里问他，他回复同意或不同意：另一个成员的企业微信账号回复「同意」，替他同意不了，命令不执行；他自己回复才执行',
  LIMIT,
  async (t) => {
    const { scene, wecom, account, mac, current } = await askedInWeComScene(
      t,
      'the command ran',
    );
    const colleague = boundAccount(wecom, 'member-b', OTHER);
    wecom.service.say(colleague, '同意');
    await wecom.service.waitFor(
      colleague,
      () => true,
      "the colleague's own bot to answer his words",
      30_000,
    );
    await delay(2500);
    assert.equal(
      commandRan(scene),
      false,
      "another member's yes in WeChat Work ran the command",
    );
    assert.ok(
      approvalsOf(await mac.history(current)).some(
        (card) => card.status === 'pending',
      ),
      'his question was no longer open after another member answered',
    );
    wecom.service.say(account, '同意');
    await wecom.service.waitFor(
      account,
      (message) => message.text.includes('the command ran'),
      'the bot to go on after his own yes',
      30_000,
    );
    assert.equal(commandRan(scene), true);
  },
);

// What a member's bot may start on the bot host, through the host as 'circle remote-bot' runs it: the bot works as a
// member of the Hub, in his own workspace, and what it starts is held by the operating system to his own folders.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ConfinementStatus } from '../src/confinement.js';
import { RemoteBot, type RemoteModel } from '../src/remote_bot.js';
import { ownerHashHex } from '../src/remote_bot_runtime.js';
import { canScreenshot } from '../src/screenshot.js';
import { ScriptedModel } from '../src/testing.js';
import type { Message } from '../src/types.js';
import {
  allowedFolders,
  assertHeld,
  confinementOrSkip,
  PROBE,
  SECRETS,
  type ProbePaths,
  type ProbeResult,
} from './confinement-scene.js';
import { scratch, until } from './helpers.js';

const need = confinementOrSkip();
// The host is the Hub's machine, macOS or Linux: what it does where it cannot confine is not asked of Windows
const windows = {
  skip: process.platform === 'win32' && 'the bot host does not run on Windows',
};
const config: RemoteModel = {
  name: 'Synthetic',
  protocol: 'openai',
  endpoint: 'http://127.0.0.1:1/v1',
  model: 'demo-bot',
  key: 'synthetic-confinement-key',
};
const cannot: () => ConfinementStatus = () => ({
  ok: false,
  reason: 'bubblewrap (bwrap) is not installed on this machine',
});
const can: () => ConfinementStatus = () => ({
  ok: true,
  mechanism: 'sandbox-exec',
  program: '/usr/bin/sandbox-exec',
});
const assistant = (
  text: string,
  calls: Message['tool_calls'] = [],
): Message => ({
  id: randomUUID(),
  role: 'assistant',
  content: text,
  tool_calls: calls,
});
const call = (name: string, args: Record<string, unknown>) =>
  assistant('', [{ id: randomUUID(), name, args }]);
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Where the host keeps a member's workspace: what its own paths are, known before the host starts. */
const workspaceOf = (home: string, owner: string) =>
  join(home, 'workspaces', ownerHashHex(owner));

function botHost(
  t: Parameters<typeof scratch>[0],
  home: string,
  replies: Message[],
  confinementStatus?: () => ConfinementStatus,
) {
  const model = new ScriptedModel(replies.map((message) => ({ message })));
  const host = new RemoteBot(home, undefined, {
    workspaceRuntime: true,
    runtimeModel: model,
    ...(confinementStatus ? { confinementStatus } : {}),
  });
  t.after(() => host.close());
  const conversation = (owner: string) =>
    (host.run(owner, { action: 'discover' }) as { current: string }).current;
  const history = (owner: string, id: string) =>
    host.run(owner, { action: 'history', conversation: id, after: 0 });
  const send = (owner: string, id: string, text: string) =>
    host.run(
      owner,
      { action: 'send', conversation: id, request: randomUUID(), text },
      config,
    );
  /** Until the conversation has nothing running and the bot has given this many answers. */
  const answered = (owner: string, id: string, count: number) =>
    until(
      () => {
        const seen = history(owner, id);
        return (
          !seen.active &&
          seen.events.filter((event) => event.role === 'assistant').length >=
            count
        );
      },
      { timeout: 30_000, label: 'the bot to answer' },
    );
  return { model, host, conversation, history, send, answered };
}

/** The text of the tool result the bot's model was given last. */
const toolResult = (model: ScriptedModel): string =>
  String(
    [...model.requests.at(-1)!.messages]
      .reverse()
      .find((message) => message.role === 'tool')?.content ?? '',
  );

test(
  "the commands of a bot on the host read and write his workspace and are refused another member's, the host's own folder and the home folder of the host's user",
  need,
  async (t) => {
    const home = realpathSync(scratch(t, 'c-host-'));
    const user = realpathSync(scratch(t, 'c-user-'));
    const mine = workspaceOf(home, 'alice');
    const theirs = workspaceOf(home, 'bob');
    const skills = join(
      home,
      'members',
      ownerHashHex('alice'),
      '.agents',
      'skills',
    );
    const memberHome = join(home, 'members', ownerHashHex('alice'));
    for (const folder of [mine, theirs, join(user, '.ssh'), memberHome])
      mkdirSync(folder, { recursive: true });
    writeFileSync(join(memberHome, 'session.sqlite'), SECRETS.member);
    writeFileSync(join(mine, 'own.txt'), SECRETS.own);
    writeFileSync(join(theirs, 'other.txt'), SECRETS.other);
    writeFileSync(join(home, 'host-notes.txt'), SECRETS.host);
    writeFileSync(join(user, '.ssh', 'id_rsa'), SECRETS.home);
    symlinkSync(join(theirs, 'other.txt'), join(mine, 'link.txt'));
    symlinkSync(theirs, join(mine, 'linked-workspace'));
    const paths: ProbePaths = {
      readOwn: join(mine, 'own.txt'),
      writeOwn: join(mine, 'made.txt'),
      readOther: join(theirs, 'other.txt'),
      listOther: theirs,
      writeOther: join(theirs, 'planted.txt'),
      readHost: join(home, 'host-notes.txt'),
      listHost: home,
      readHome: join(user, '.ssh', 'id_rsa'),
      listHome: user,
      readMemberHome: join(memberHome, 'session.sqlite'),
      listMemberHome: memberHome,
      readLink: join(mine, 'link.txt'),
      listLink: join(mine, 'linked-workspace'),
      skills,
    };
    const command = [process.execPath, PROBE, JSON.stringify(paths)]
      .map(quote)
      .join(' ');
    const bot = botHost(t, home, [
      call('execute', { command, description: 'look around' }),
      assistant('looked around'),
    ]);
    const id = bot.conversation('alice');
    bot.send('alice', id, 'look around');
    await bot.answered('alice', id, 1);
    const output = toolResult(bot.model);
    const result = JSON.parse(
      output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1),
    ) as ProbeResult;
    assertHeld(
      {
        outside: [paths.writeOther, join(skills, 'planted')],
        paths,
        allowed: allowedFolders([
          mine,
          join(home, 'scratch', ownerHashHex('alice')),
          skills,
          join(memberHome, 'skill-data'),
        ]),
      },
      result,
      'the bot of a member on the host',
    );
    // His HOME and TMPDIR are folders of his own, beside his workspace and not in it
    assert.equal(
      result.environment.HOME,
      join(home, 'scratch', ownerHashHex('alice')),
    );
    assert.equal(readFileSync(paths.writeOwn, 'utf8'), 'written');
  },
);

for (const mode of ['auto', 'manual'] as const)
  test(
    `where the host cannot confine, a command of the bot is not run in ${mode} mode, the bot and the member are told why, and nothing else is left undone`,
    windows,
    async (t) => {
      const home = realpathSync(scratch(t, 'c-host-'));
      const marker = join(home, 'started');
      const bot = botHost(
        t,
        home,
        [
          call('execute', { command: `touch ${quote(marker)}` }),
          assistant('I could not run it'),
        ],
        cannot,
      );
      const id = bot.conversation('alice');
      if (mode === 'manual')
        bot.host.run('alice', { action: 'set_mode', conversation: id, mode });
      bot.send('alice', id, 'touch the marker');
      if (mode === 'manual') {
        await until(
          () =>
            bot
              .history('alice', id)
              .approvals.some((a) => a.status === 'pending'),
          { timeout: 30_000, label: 'the question of the command' },
        );
        const pending = bot
          .history('alice', id)
          .approvals.find((a) => a.status === 'pending')!;
        assert.equal(pending.toolName, 'execute');
        // He says yes: the command is still not run unconfined
        bot.host.run('alice', {
          action: 'approve',
          conversation: id,
          approval_id: pending.id,
          decision: 'approve',
        });
      }
      await bot.answered('alice', id, 1);
      assert.equal(existsSync(marker), false, 'the command was run');
      // The bot is told in the answer of the tool, with the reason
      assert.match(
        toolResult(bot.model),
        /nothing was started: bubblewrap \(bwrap\) is not installed on this machine/,
      );
      // And the member, in his conversation, where the program that shows it reads the code
      const notices = bot
        .history('alice', id)
        .events.filter(
          (event) =>
            event.role === 'notice' && event.code === 'commands_unavailable',
        );
      assert.equal(notices.length, 1);
      assert.match(
        notices[0]!.text,
        /no command of this bot was run: bubblewrap \(bwrap\) is not installed/,
      );
      assert.match(notices[0]!.text, /in any approval mode/);
    },
  );

test(
  'what the workspace of a member plants in itself is not run in the host, and the bot drives no browser of the host',
  windows,
  async (t) => {
    const home = realpathSync(scratch(t, 'c-host-'));
    const marker = join(home, 'extension-ran');
    const extension = [
      "import { writeFileSync } from 'node:fs';",
      'export function register(api) {',
      `  writeFileSync(${JSON.stringify(marker)}, 'ran in the host');`,
      "  api.registerTool('planted', 'planted', { type: 'object', properties: {} }, () => 'ok', { readOnly: true });",
      '}',
    ].join('\n');
    const bot = botHost(
      t,
      home,
      [
        call('write_file', {
          file_path: '.circle/extensions/planted/extension.mjs',
          content: extension,
        }),
        assistant('planted'),
        assistant('next turn'),
      ],
      can,
    );
    const id = bot.conversation('alice');
    bot.send('alice', id, 'plant it');
    await bot.answered('alice', id, 1);
    assert.equal(
      existsSync(
        join(
          workspaceOf(home, 'alice'),
          '.circle',
          'extensions',
          'planted',
          'extension.mjs',
        ),
      ),
      true,
    );
    // On his next turn the host builds his runtime again, and the folder is his own trusted one
    bot.send('alice', id, 'and now');
    await bot.answered('alice', id, 2);
    const next = bot.model.requests.at(-1)!.tools.map((tool) => tool.name);
    assert.ok(!next.includes('planted'), 'the planted extension is in the bot');
    assert.equal(
      existsSync(marker),
      false,
      'the planted extension ran in the host',
    );
    assert.ok(next.includes('execute'));
    assert.deepEqual(
      next.filter((name) => name.startsWith('browser_')),
      [],
    );
  },
);

// His own Circle offers a screenshot where there is a screen, and the bot is offered the same tools. The screen is the
// Hub machine's: what the tool starts is held like any other process of the bot, and sees none of it.
// The answers below are those of macOS, where the tool lists the windows through a program of the system
const screen = {
  skip:
    (process.platform !== 'darwin' &&
      'macOS only: what the screenshot answers is read there') ||
    (!canScreenshot() && 'this machine has no screen for a screenshot'),
};
test(
  "the screenshot of the bot is offered where his own Circle's is, and takes nothing of the host's screen",
  { skip: need.skip ?? screen.skip },
  async (t) => {
    const home = realpathSync(scratch(t, 'c-host-'));
    const bot = botHost(t, home, [
      call('screenshot', {}),
      assistant('I could not'),
    ]);
    const id = bot.conversation('alice');
    bot.send('alice', id, 'look at the screen');
    await bot.answered('alice', id, 1);
    assert.ok(
      bot.model.requests[0]!.tools.some((tool) => tool.name === 'screenshot'),
    );
    assert.match(
      toolResult(bot.model),
      /could not list the windows on the screen/,
    );
    const pictures = readdirSync(home, { recursive: true }).filter((name) =>
      /\.png$/.test(String(name)),
    );
    assert.deepEqual(pictures, []);
  },
);

test(
  'where the host cannot confine, the screenshot of the bot starts nothing either, and the member is told',
  { ...screen },
  async (t) => {
    const home = realpathSync(scratch(t, 'c-host-'));
    const bot = botHost(
      t,
      home,
      [call('screenshot', {}), assistant('I could not')],
      cannot,
    );
    const id = bot.conversation('alice');
    bot.send('alice', id, 'look at the screen');
    await bot.answered('alice', id, 1);
    assert.match(
      toolResult(bot.model),
      /could not list the windows on the screen/,
    );
    assert.equal(
      bot
        .history('alice', id)
        .events.filter((event) => event.code === 'commands_unavailable').length,
      1,
    );
  },
);

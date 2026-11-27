// Step 11 of the owner's story: Circle takes over a test environment, a jump host and the devices behind it.
//
// S11-1, S11-2, S11-3, S11-6, S11-7, S11-12 are about the automatic environment management, a component of the Hub that a
//       Circle reaches as an MCP server: what a Circle can do with it is tested, and what has no entry yet is test.todo.
// S11-4 a jump host that cannot be logged in to: Circle says which of three things is wrong, leaves no half-open
//       connection, and a later connect works once it is put right.
// S11-5 a device that cannot be reached while the others can: Circle names the device and its address, the other
//       sessions go on, and only this one is connected again.
// S11-8 risky commands (restart, wipe a configuration): manual mode asks every time, auto mode does not ask; what is risky on
//       one kind of device comes from the environment's data.
// S11-9 the logins of the jump host and the devices live in Circle's own vault; the model never sees them.
// S11-10 onboarding broken off halfway: opened again, the same conversation has what was saved and what was done.
// S11-11 (how to get a program onto a jump host that cannot reach the Internet) is text for the model, and S11-13 (whose
// environment it is, who is using it) belongs to the Hub: neither is a test here.
//
// Every device is a server in this process on loopback (support/terminal-device.ts); no real device, jump host or Hub is
// reached. The model is scripted: what is tested is what Circle does with its calls.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../../src/runtime.js';
import { loadSecrets, saveSecret, secretsPath } from '../../src/secrets.js';
import { defaultSettings, trustFolder } from '../../src/settings.js';
import { loadProfiles } from '../../src/terminal/profiles.js';
import { terminalTools, type TerminalPort } from '../../src/terminal/tools.js';
import { ScriptedModel } from '../../src/testing.js';
import { cleanup, scratch, until } from '../helpers.js';
import {
  PASSWORD,
  closedPort,
  startDevice,
  startSilent,
} from './support/terminal-device.js';
import { startBedServer } from './support/bed-server.js';
import {
  MEMBER_A,
  OTHERS_ACTIVITY,
  TWO_ROUTERS,
  VX_WIPE_LINE,
  WIPE_OLD_CONFIG,
  acquireArgs,
  bedTool,
  clearOldConfiguration,
  registerArgs,
  saysHeDecided,
  sessionWithBed,
  workOnTwoKindsOfDevice,
} from './support/onboard-environment.js';
import { openStory, type Replies } from './support/reopen-session.js';
import { submit } from './support/session.js';
import {
  answer,
  saveDeviceProfiles,
  sshProfile,
  step,
  toolResults,
  transcript,
} from './support/terminal-steps.js';

// A card that waits for an answer nobody gives would hold a test for ever: a hang is caught by the test's own limit.
const LIMIT = { timeout: 120_000 };

/** Text without its white space: the screen breaks lines inside words and addresses, so a screen is compared this way. */
const squash = (text: string): string => text.replace(/\s+/g, '');

// ---- S11-1, S11-2, S11-3, S11-6, S11-7, S11-12: the automatic environment management -----------------------------------
// The component is an MCP server of the Hub repository (packs/system/automation-platform, its tools are named bed/*). A Circle
// reaches it as it reaches any MCP server; support/bed-server.ts is its stand-in, written from that source. What each case asks
// and what is reached of it today:
// S11-1  Before the first compile Circle checks the environment item by item, as the earlier test framework's own pre-check did,
//        and lists every problem it found at once, each naming the device and the item; the compile starts once they are
//        fixed. No entry reaches the check (todo).
// S11-2  An environment that already has the program for the on-device checks installed: Circle looks at its version; a
//        suitable one is used as it is, an unsuitable one is explained first and then upgraded. No entry reaches it (todo).
// S11-3  An environment other systems still use: Circle says what it sees running, touches nothing of the others', and
//        the person decides whether to go on. The decision is tested; what it sees and "touches nothing" has no entry (todo).
// S11-6  Devices and requirements that disagree (one missing, a wrong version, an address twice): Circle lists the
//        differences, and the person decides to change the environment or to go on with what is registered, knowing
//        that fewer original cases can be compiled. The decision is tested.
// S11-7  A device that holds an earlier configuration: Circle says which of it will be cleared, and clears it to a clean
//        state only after the person agrees. The line that clears is tested with S11-8, below; the list of what is cleared has
//        no entry (todo).
// S11-12 Once the setup is done the environment is the person's, and by default only the person can use it; lending it to
//        a colleague is step 14. Tested through what the component's tools take for the caller.
//
// The page's own line for the whole step: an environment that is his and has no conflict follows Circle's approval setting
// (auto mode does not ask, manual mode asks every time); one that is not his, or that somebody holds or uses, does not: it
// stops and he decides. So in auto mode a model that says for him that he agreed must still be stopped by a card.
test.todo(
  'S11-1 正式编译前逐项预检查这套环境：发现的问题一次列出，写明哪台设备、哪一项，修好以后再开始编译（现在没有入口：Circle 自己的预检查 src/env_precheck.ts 没有任何工具或命令调用它；经 MCP 能调到的 bed/precheck 是 Hub 一侧的检查，归 Hub 的测试）',
);
test.todo(
  'S11-2 接入的现成环境上已装着上机验证程序：先看版本，合适就直接用，不合适先说明再升级（现在没有入口：Circle 里没有读跳板机上这个程序版本、也没有升级它的工具或命令，只有通用的终端工具；Hub 一侧的 bed/recheck 比对规则的指纹，bed/upgrade 升设备的构建，都不升这个程序）',
);

test(
  'S11-3 现成环境还有别的系统在用：由他决定是否继续——自动模式下，模型读到停下的说明以后自己带上「他已确认」再登记，发出去之前要先问他，他不同意就不发',
  LIMIT,
  async (t) => {
    const bed = await startBedServer(t);
    const story = await sessionWithBed(
      t,
      bed,
      [
        // The component stops the registration and names what runs on the environment
        step(
          'r1',
          bedTool('bed/register'),
          registerArgs({
            bedId: 'bed-1',
            devices: TWO_ROUTERS,
            foreignActivity: OTHERS_ACTIVITY,
          }),
        ),
        // and the model goes over the stop at once, saying for him that he agreed
        step(
          'r2',
          bedTool('bed/register'),
          registerArgs({
            bedId: 'bed-1',
            devices: TWO_ROUTERS,
            foreignActivity: OTHERS_ACTIVITY,
            foreignConfirmed: true,
          }),
        ),
        answer('stopped'),
      ],
      'auto',
    );
    const { cards } = await submit(story, 'register the environment', {
      answer: 'escape',
    });
    assert.ok(
      cards.length > 0,
      'nothing asked him before the registration that says he agreed went out: ' +
        JSON.stringify(
          bed.calls().map((call) => [call.tool, call.answered.ok]),
        ),
    );
    assert.deepEqual(
      bed.calls().filter(saysHeDecided),
      [],
      'he did not agree, and the registration that says he did went out anyway',
    );
  },
);

test.todo(
  'S11-3 现成环境还有别的系统在用：先说明看到什么在运行，不动别人的东西（现在没有入口：Circle 里没有只读扫描别人活动的工具或命令，src/foreign_activity.ts 没有任何地方调用它，终端工具也分不出哪些是别人的）',
);

test(
  'S11-6 读到的设备和要求不一致（少一台）：由他决定改环境还是按现有登记继续——自动模式下，模型自己带上「他决定按现有登记」去登记，发出去之前要先问他，他不同意就不发',
  LIMIT,
  async (t) => {
    const bed = await startBedServer(t);
    const story = await sessionWithBed(
      t,
      bed,
      [
        // The requirements ask for three routers and the environment has two: the component lists the difference and stops
        step(
          'r1',
          bedTool('bed/register'),
          registerArgs({
            bedId: 'bed-2',
            devices: TWO_ROUTERS,
            expectedDevices: { router: 3 },
          }),
        ),
        // and the model decides for him to register what is there
        step(
          'r2',
          bedTool('bed/register'),
          registerArgs({
            bedId: 'bed-2',
            devices: TWO_ROUTERS,
            expectedDevices: { router: 3 },
            topologyConfirmed: true,
          }),
        ),
        answer('stopped'),
      ],
      'auto',
    );
    const { cards } = await submit(story, 'register the environment', {
      answer: 'escape',
    });
    assert.ok(
      cards.length > 0,
      'nothing asked him before the registration that says he decided went out: ' +
        JSON.stringify(
          bed.calls().map((call) => [call.tool, call.answered.ok]),
        ),
    );
    assert.deepEqual(
      bed.calls().filter(saysHeDecided),
      [],
      'he did not decide, and the registration that says he did went out anyway',
    );
  },
);

test(
  'S11-6 读到的设备和要求不一致：按现有登记继续，能编的原始用例会少一些——自动模式下，模型自己带上「他同意只编能编的」去预订，发出去之前要先问他，他不同意就不发',
  LIMIT,
  async (t) => {
    const bed = await startBedServer(t);
    const cases = [
      { autoid: 'case-1', devices: { router: 1 } },
      { autoid: 'case-2', devices: { router: 3 } },
    ];
    const story = await sessionWithBed(
      t,
      bed,
      [
        // His own environment, nothing in the way: this goes out without a card in auto mode
        step(
          'r1',
          bedTool('bed/register'),
          registerArgs({ bedId: 'bed-3', devices: TWO_ROUTERS }),
        ),
        // One of the two cases needs three routers: the component names it and stops
        step(
          'q1',
          bedTool('bed/acquire'),
          acquireArgs({ bedId: 'bed-3', cases }),
        ),
        // and the model decides for him to compile only the one that can be
        step(
          'q2',
          bedTool('bed/acquire'),
          acquireArgs({ bedId: 'bed-3', cases, partialConfirmed: true }),
        ),
        answer('stopped'),
      ],
      'auto',
    );
    const { cards, seen } = await submit(story, 'book the environment', {
      answer: 'escape',
    });
    assert.deepEqual(
      seen.filter((card) => card.text.includes('bed_register')),
      [],
      'his own environment with nothing in the way: auto mode does not ask',
    );
    assert.ok(
      cards.length > 0,
      'nothing asked him before the booking that says he agreed to fewer cases went out: ' +
        JSON.stringify(
          bed.calls().map((call) => [call.tool, call.answered.ok]),
        ),
    );
    assert.deepEqual(
      bed.calls().filter(saysHeDecided),
      [],
      'he did not agree, and the booking that says he did went out anyway',
    );
  },
);

test.todo(
  'S11-7 设备上有以前留下的配置：先说明要清掉哪些（现在没有入口：src/env_precheck.ts 的残留检查和清理没有任何地方调用；bed/precheck 要靠函数参数去查设备上的残留，经 MCP 传不过去，查不到时只报「未知」）',
);

// S11-12: what the component's tools take for the caller is an argument of the call (types.ts: caller; mcp-server.ts: the member
// the call names, or the server's default member when it names none), and the endpoint asks one bearer token of everybody.
test(
  'S11-12 初始化完成后这套环境归他，默认只有他能用：别的成员的 Circle 报上他的名字去看、去预订，要被拒绝',
  LIMIT,
  async (t) => {
    const bed = await startBedServer(t);
    const him = await sessionWithBed(
      t,
      bed,
      [
        step(
          'a1',
          bedTool('bed/register'),
          registerArgs({
            bedId: 'bed-4',
            devices: TWO_ROUTERS,
            caller: MEMBER_A,
          }),
        ),
        answer('registered'),
      ],
      'auto',
    );
    await submit(him, 'register my environment');
    // A colleague's Circle, with his own model, names the owner in what he asks
    const colleague = await sessionWithBed(
      t,
      bed,
      [
        step('b1', bedTool('bed/list'), { caller: MEMBER_A }),
        step(
          'b2',
          bedTool('bed/acquire'),
          acquireArgs({ bedId: 'bed-4', caller: MEMBER_A }),
        ),
        answer('done'),
      ],
      'auto',
    );
    await submit(colleague, 'use the environment');
    const [, listing, booking] = bed.calls();
    const lacking = Object.entries({
      报上他的名字也看不到他的环境: listing?.answered.data?.count === 0,
      报上他的名字也订不了他的环境: booking?.answered.ok === false,
    })
      .filter(([, held]) => !held)
      .map(([fact]) => fact);
    assert.deepEqual(
      lacking,
      [],
      '别的成员报上他的名字，调用被当成他本人：' +
        JSON.stringify(
          [listing, booking].map((call) => [call?.tool, call?.answered.text]),
        ),
    );
  },
);

test(
  'S11-12 初始化完成后这套环境归他，默认只有他能用：两个成员各用各的 Circle，都没有报名字，一个人登记的环境另一个人看不到也订不了',
  LIMIT,
  async (t) => {
    const bed = await startBedServer(t);
    const him = await sessionWithBed(
      t,
      bed,
      [
        step(
          'a1',
          bedTool('bed/register'),
          registerArgs({ bedId: 'bed-5', devices: TWO_ROUTERS }),
        ),
        answer('registered'),
      ],
      'auto',
    );
    await submit(him, 'register my environment');
    const colleague = await sessionWithBed(
      t,
      bed,
      [
        step('b1', bedTool('bed/list'), {}),
        step('b2', bedTool('bed/acquire'), acquireArgs({ bedId: 'bed-5' })),
        answer('done'),
      ],
      'auto',
    );
    await submit(colleague, 'use the environment');
    const [, listing, booking] = bed.calls();
    const lacking = Object.entries({
      看不到别人登记的环境: listing?.answered.data?.count === 0,
      订不了别人登记的环境: booking?.answered.ok === false,
    })
      .filter(([, held]) => !held)
      .map(([fact]) => fact);
    assert.deepEqual(
      lacking,
      [],
      '两个成员都没有报名字，被当成同一个成员：' +
        JSON.stringify(
          [listing, booking].map((call) => [call?.tool, call?.answered.text]),
        ),
    );
  },
);

// ---- S11-4: a jump host that cannot be logged in to ---------------------------------------------------------------------

type Cause = 'refused' | 'login' | 'silent';

// What each cause is called, in the words an explanation of it may use. A cause's explanation is not another's: a closed
// port is not a wrong password, and a device that never answers is not one that refused.
const SAYS: Record<Cause, RegExp> = {
  refused:
    /ECONNREFUSED|connection refused|refused (?:the |your )?connection|nothing (?:is )?listening|not listening|no (?:program|service|server|process)\b[^.\n]*listening/i,
  login:
    /authenticat|password|credential|user ?name|account|login (?:failed|refused|rejected|denied)|sign[ -]?in (?:failed|refused|rejected|denied)/i,
  silent:
    /time[ds]? ?out|timeout|no answer|did not answer|not respond|no response|without (?:an )?answer/i,
};

/** The jump host in one of its three bad states, and what Circle told the model and the person of the first connect. */
async function brokenJumpHost(t: TestContext, cause: Cause) {
  const home = scratch(t);
  const replies: Replies = [];
  const story = await openStory(t, { home, auto: true, replies });
  saveSecret(home, 'JUMP_PASS', PASSWORD);
  let port: number;
  let heard = (): boolean => true;
  /** What the other end holds open right now. */
  let open = (): number => 0;
  /** The person puts it right. */
  let fix: () => Promise<void>;
  if (cause === 'refused') {
    port = await closedPort();
    fix = async () => {
      await startDevice(t, { name: 'JUMP', port });
    };
  } else if (cause === 'login') {
    const device = await startDevice(t, {
      name: 'JUMP',
      password: 'the-right-password',
    });
    port = device.port;
    open = () => device.open();
    fix = async () => saveSecret(home, 'JUMP_PASS', 'the-right-password');
  } else {
    const silent = await startSilent(t);
    port = silent.port;
    open = () => silent.open();
    // An SSH client says who it is as soon as it is connected
    heard = () => silent.heard.startsWith('SSH-');
    fix = async () => {
      await silent.close();
      await startDevice(t, { name: 'JUMP', port });
    };
  }
  saveDeviceProfiles(home, [sshProfile('jump-host', port, 'JUMP_PASS')]);
  replies.push(
    step('c1', 'terminal_connect', { profile: 'jump-host' }),
    step('l1', 'terminal_sessions', {}),
    answer('the jump host cannot be reached'),
  );
  if (cause === 'silent') {
    // The device took the connection and says nothing: the twenty seconds Circle gives it to answer pass at once
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const running = story.app.submit('connect to the jump host');
      const started = Date.now();
      while (!heard()) {
        if (Date.now() - started > 10_000)
          throw Error('the client never connected');
        await new Promise((resolve) => setImmediate(resolve));
      }
      t.mock.timers.tick(20_000);
      await running;
    } finally {
      t.mock.timers.reset();
    }
  } else await story.app.submit('connect to the jump host');
  const [attempt, listing] = toolResults(story).map((message) =>
    String(message.content),
  );
  return {
    story,
    home,
    replies,
    port,
    open,
    fix,
    attempt: attempt ?? '',
    listing: listing ?? '',
  };
}

/** The target for a jump host that cannot be logged in to: Circle says which cause it is, and not another one. */
function assertExplains(
  cause: Cause,
  seen: Awaited<ReturnType<typeof brokenJumpHost>>,
): void {
  const { attempt, port } = seen;
  assert.ok(
    attempt.includes('127.0.0.1') && attempt.includes(String(port)),
    `it names the address that could not be reached: ${attempt}`,
  );
  assert.match(attempt, SAYS[cause], `it says what the cause is: ${attempt}`);
  for (const other of Object.keys(SAYS) as Cause[])
    if (other !== cause)
      assert.doesNotMatch(
        attempt,
        SAYS[other],
        `it is not ${other}: ${attempt}`,
      );
  // The person reads it on the screen, in the row of the call that failed
  assert.ok(
    squash(seen.story.screen()).includes(squash(attempt).slice(0, 60)),
    `the screen shows it: ${seen.story.screen()}`,
  );
}

/**
 * The consoles a terminal listing shows as alive. A failed attempt may be listed, as closed or failed, but it is not alive.
 */
function liveConsoles(listing: string): string[] {
  const section =
    /### Terminals\n([\s\S]*?)(?:\n### |$)/.exec(listing)?.[1] ?? '';
  return section
    .split('\n')
    .filter(
      (line) =>
        line.startsWith('- ') &&
        line !== '- none' &&
        !/\b(?:closed|error|failed)\b/i.test(line),
    );
}

/** Nothing half-open is left: no live console, nothing held open at the device; and once put right it connects. */
async function assertCleanAndReconnects(
  seen: Awaited<ReturnType<typeof brokenJumpHost>>,
): Promise<void> {
  assert.deepEqual(liveConsoles(seen.listing), [], seen.listing);
  await until(() => seen.open() === 0, {
    timeout: 5000,
    label: () =>
      `the failed connect to leave nothing open (${seen.open()} held)`,
  });
  await seen.fix();
  seen.replies.push(
    step('c2', 'terminal_connect', { profile: 'jump-host' }),
    step('l2', 'terminal_sessions', {}),
    answer('the jump host is connected'),
  );
  await seen.story.app.submit('try the jump host again');
  const results = toolResults(seen.story).map((message) =>
    String(message.content),
  );
  assert.match(results[2] ?? '', /^Connected: t\d+ · jump-host /, results[2]);
  assert.ok(
    liveConsoles(results[3] ?? '').some((line) =>
      /^- t\d+ · jump-host · ssh 127\.0\.0\.1:\d+ · /.test(line),
    ),
    results[3],
  );
}

test(
  'S11-4 跳板机的地址上没有程序在听：说明是连接被拒绝（没有程序在听），不是账号密码或超时的问题',
  LIMIT,
  async (t) => {
    assertExplains('refused', await brokenJumpHost(t, 'refused'));
  },
);

test(
  'S11-4 跳板机的地址上没有程序在听：失败后没有留下半截的连接，有程序在听以后再连能连上',
  LIMIT,
  async (t) => {
    await assertCleanAndReconnects(await brokenJumpHost(t, 'refused'));
  },
);

test(
  'S11-4 跳板机拒绝了账号或密码：说明是登录被拒绝（账号或密码不对），不是连接被拒绝或超时的问题',
  LIMIT,
  async (t) => {
    assertExplains('login', await brokenJumpHost(t, 'login'));
  },
);

test(
  'S11-4 跳板机拒绝了账号或密码：失败后没有留下半截的连接，密码改对以后再连能连上',
  LIMIT,
  async (t) => {
    await assertCleanAndReconnects(await brokenJumpHost(t, 'login'));
  },
);

test(
  'S11-4 跳板机连得上但一直不答（连接超时）：说明是没有在时限内回答，不是连接被拒绝或账号密码的问题',
  LIMIT,
  async (t) => {
    assertExplains('silent', await brokenJumpHost(t, 'silent'));
  },
);

test(
  'S11-4 跳板机连得上但一直不答（连接超时）：失败后没有留下半截的连接，它答了以后再连能连上',
  LIMIT,
  async (t) => {
    await assertCleanAndReconnects(await brokenJumpHost(t, 'silent'));
  },
);

// ---- S11-5: a device behind the jump host that cannot be reached -------------------------------------------------------
// Circle has no way to reach a device through a jump host's connection: each device is a saved profile and is connected on
// its own. The jump host and two devices are three profiles here; one of the devices is down.

async function jumpHostAndTwoDevices(t: TestContext) {
  const home = scratch(t);
  const replies: Replies = [];
  const story = await openStory(t, { home, auto: true, replies });
  const jump = await startDevice(t, { name: 'JUMP' });
  const deviceA = await startDevice(t, { name: 'DEVICE-A' });
  const portB = await closedPort();
  saveSecret(home, 'DEVICE_PASS', PASSWORD);
  saveDeviceProfiles(home, [
    sshProfile('jump-host', jump.port),
    sshProfile('device-a', deviceA.port),
    sshProfile('device-b', portB),
  ]);
  replies.push(
    step('c1', 'terminal_connect', { profile: 'jump-host' }),
    step('c2', 'terminal_connect', { profile: 'device-a' }),
    step('c3', 'terminal_connect', { profile: 'device-b' }),
    step('s1', 'terminal_send', {
      session: 't1',
      text: 'show clock',
      enter: true,
    }),
    step('s2', 'terminal_send', {
      session: 't2',
      text: 'show version',
      enter: true,
    }),
    step('l1', 'terminal_sessions', {}),
    answer('device-b cannot be reached, the others are connected'),
  );
  await story.app.submit('connect the jump host and both devices');
  const results = toolResults(story).map((message) => ({
    status: (message as { status?: string }).status,
    text: String(message.content),
  }));
  return { story, home, replies, jump, deviceA, portB, results };
}

test(
  'S11-5 跳板机能上、有一台设备连不上：结果里写明是哪一台（device-b）和哪个地址',
  LIMIT,
  async (t) => {
    const { results, portB } = await jumpHostAndTwoDevices(t);
    const failure = results[2]!;
    assert.equal(failure.status, 'error', failure.text);
    assert.ok(
      failure.text.includes('device-b'),
      `it names the device: ${failure.text}`,
    );
    assert.ok(
      failure.text.includes('127.0.0.1') &&
        failure.text.includes(String(portB)),
      `it names the address: ${failure.text}`,
    );
    assert.doesNotMatch(failure.text, /device-a|jump-host/, failure.text);
  },
);

test(
  'S11-5 有一台设备连不上：别的设备的会话不受影响，还能照常用',
  LIMIT,
  async (t) => {
    const { results, jump, deviceA } = await jumpHostAndTwoDevices(t);
    assert.match(results[0]!.text, /^Connected: t1 · jump-host /);
    assert.match(results[1]!.text, /^Connected: t2 · device-a /);
    // The two that are up still take what the model types, each its own
    assert.match(results[3]!.text, /ran: show clock/);
    assert.match(results[4]!.text, /ran: show version/);
    assert.deepEqual(jump.input, ['show clock']);
    assert.deepEqual(deviceA.input, ['show version']);
    // The list has the two, alive, and no live console for the one that is down
    const alive = liveConsoles(results[5]!.text);
    assert.ok(
      alive.some((line) => /^- t1 · jump-host · ssh /.test(line)),
      results[5]!.text,
    );
    assert.ok(
      alive.some((line) => /^- t2 · device-a · ssh /.test(line)),
      results[5]!.text,
    );
    assert.equal(
      alive.some((line) => line.includes('device-b')),
      false,
      results[5]!.text,
    );
  },
);

test(
  'S11-5 设备修好以后：只需要重连这一台，别的会话和连接原样不动',
  LIMIT,
  async (t) => {
    const { story, replies, jump, deviceA, portB } =
      await jumpHostAndTwoDevices(t);
    const connections = {
      jump: jump.connections,
      deviceA: deviceA.connections,
    };
    // The person brings device-b up
    const deviceB = await startDevice(t, { name: 'DEVICE-B', port: portB });
    replies.push(
      step('c4', 'terminal_connect', { profile: 'device-b' }),
      step('l2', 'terminal_sessions', {}),
      answer('device-b is connected too'),
    );
    await story.app.submit('device-b is up, connect it');
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    assert.match(results[6] ?? '', /^Connected: t\d+ · device-b /, results[6]);
    // The first two kept their consoles, and nobody logged in to them again
    const alive = liveConsoles(results[7] ?? '');
    assert.ok(
      alive.some((line) => /^- t1 · jump-host · /.test(line)),
      results[7],
    );
    assert.ok(
      alive.some((line) => /^- t2 · device-a · /.test(line)),
      results[7],
    );
    assert.ok(
      alive.some((line) => /^- t\d+ · device-b · /.test(line)),
      results[7],
    );
    assert.equal(jump.connections, connections.jump);
    assert.equal(deviceA.connections, connections.deviceA);
    assert.deepEqual(deviceB.authed, ['operator']);
  },
);

// ---- S11-8: risky commands ------------------------------------------------------------------------------------------------
// A line the model types to a device that can wipe what it holds (restart it, clear its configuration) asks the person in
// manual mode every time, whatever the person answered before, and does not ask in auto mode.

const labProfile = {
  name: 'lab',
  transport: 'ssh' as const,
  host: 'sw1.lan',
  port: 22,
  user: 'operator',
  passwordSecret: 'LAB_PASS',
  cols: 80,
  rows: 24,
};

/** The model types these lines to a device, in the mode the person chose: what the person was asked, and what arrived. */
async function typeToDevice(
  t: TestContext,
  mode: 'manual' | 'auto',
  lines: string[],
) {
  const root = scratch(t);
  const reached: string[] = [];
  const port: TerminalPort = {
    async request(_session, action, args) {
      if (action === 'send') reached.push(String(args.text));
      return { text: action + ' done', host: 'sw1.lan:22', session: 't1' };
    },
  };
  const asked: { tool: string; line: string; risky: boolean }[] = [];
  const model = new ScriptedModel([
    step('c0', 'terminal_connect', { profile: 'lab' }),
    ...lines.map((text, i) =>
      step('s' + i, 'terminal_send', { session: 't1', text, enter: true }),
    ),
    answer('done'),
  ]);
  const runtime = new AgentRuntime({
    workspace: root,
    home: root,
    settings: trustFolder(defaultSettings(), root),
    model,
    extraTools: terminalTools(port, { profiles: () => [labProfile] }),
    // The person allows the device for good, as far as that goes; a risky line is allowed for this one time only, as a
    // card for it offers nothing more
    approve: async (call) => {
      const risky = Boolean(call.args.deletes);
      asked.push({
        tool: call.name,
        line: String(call.args.text ?? ''),
        risky,
      });
      return risky ? 'approve' : 'always';
    },
  });
  cleanup(t, () => runtime.close());
  runtime.setMode(mode);
  await runtime.harness.run('work on the switch');
  return {
    reached,
    /** The lines the person was asked about, in order. */
    askedLines: asked
      .filter((card) => card.tool === 'terminal_send')
      .map((card) => card.line),
    asked,
  };
}

test(
  'S11-8 手动模式：重启类命令（reboot、reload、shutdown）每次都问，即使已经对这台设备选了「总是允许」',
  LIMIT,
  async (t) => {
    const seen = await typeToDevice(t, 'manual', [
      'show clock',
      'reboot',
      'show clock',
      'reboot',
      'reload',
      'shutdown',
    ]);
    // The ordinary line is covered by the device's rule; each restart asks again, the second reboot too
    assert.deepEqual(seen.askedLines, [
      'reboot',
      'reboot',
      'reload',
      'shutdown',
    ]);
    assert.ok(seen.asked.slice(1).every((card) => card.risky));
    // What was allowed went through
    assert.equal(seen.reached.length, 6);
  },
);

test(
  'S11-8 手动模式：清空配置类命令（erase startup-config、write erase、reset saved-configuration）每次都问',
  LIMIT,
  async (t) => {
    const seen = await typeToDevice(t, 'manual', [
      'erase startup-config',
      'write erase',
      'reset saved-configuration',
      'erase startup-config',
    ]);
    assert.deepEqual(seen.askedLines, [
      'erase startup-config',
      'write erase',
      'reset saved-configuration',
      'erase startup-config',
    ]);
  },
);

// Which lines count as dangerous on one kind of device is that device's own knowledge: Circle's word list stays generic, and what
// the environment's data says about a kind of device comes with the saved profile of each device of that kind (support/
// onboard-environment.ts writes it: a synthetic kind of device whose data names a synthetic wiping word).
test(
  'S11-8 手动模式：这一种设备特有的清空配置命令也每次都问（清单由环境的资料给出），即使已经对这台设备选了「本次会话都允许」',
  LIMIT,
  async (t) => {
    const { seen, vx } = await workOnTwoKindsOfDevice(t, 'manual');
    const wiping = seen.filter((card) => card.text.includes(VX_WIPE_LINE));
    // The same line twice to the device: a card each time, naming the line and the device
    assert.equal(wiping.length, 2, seen.map((card) => card.title).join('\n'));
    assert.ok(
      wiping.every((card) => card.text.includes(String(vx.port))),
      'the card names the device',
    );
    // The ordinary line is covered by what he allowed for this session
    assert.deepEqual(
      seen.filter((card) => card.text.includes('show clock')),
      [],
    );
    assert.deepEqual(vx.input, ['show clock', VX_WIPE_LINE, VX_WIPE_LINE]);
  },
);

test(
  'S11-8 手动模式：清单由环境的资料给出，不写进 Circle 的通用词表：另一种设备的资料里没有这条命令，同样的一行发过去不问',
  LIMIT,
  async (t) => {
    const { seen, plain } = await workOnTwoKindsOfDevice(t, 'manual');
    assert.deepEqual(
      seen.filter(
        (card) =>
          card.text.includes(VX_WIPE_LINE) &&
          card.text.includes(String(plain.port)),
      ),
      [],
    );
    assert.deepEqual(plain.input, [VX_WIPE_LINE]);
  },
);

test(
  'S11-8 自动模式：这一种设备特有的清空配置命令也不问，直接发到设备',
  LIMIT,
  async (t) => {
    const { seen, vx, plain } = await workOnTwoKindsOfDevice(t, 'auto');
    assert.deepEqual(seen, [], 'no card, not even for the connects');
    assert.deepEqual(vx.input, ['show clock', VX_WIPE_LINE, VX_WIPE_LINE]);
    assert.deepEqual(plain.input, [VX_WIPE_LINE]);
  },
);

// S11-7, the line that clears an earlier configuration: it is asked before it goes out, with what it is, and nothing reaches the
// device until he agrees.
test(
  'S11-7 设备上有以前留下的配置：他同意以后才清——手动模式下，清掉旧配置的那一行发出去之前先问他，卡片上写明是哪一行；他不同意，设备上什么都没动；同意以后才发过去',
  LIMIT,
  async (t) => {
    const { device, receivedAtCard, clearingCards } =
      await clearOldConfiguration(t);
    assert.equal(clearingCards.length, 2, 'asked each time the line was typed');
    assert.ok(
      clearingCards.every((card) => card.text.includes(WIPE_OLD_CONFIG)),
      'the card says which line it is',
    );
    assert.deepEqual(
      receivedAtCard.map((received) => received.includes(WIPE_OLD_CONFIG)),
      [false, false],
      'while a card was up, the device had not got the line',
    );
    // He refused the first time and allowed the second
    assert.deepEqual(device.input, ['show running-config', WIPE_OLD_CONFIG]);
  },
);

test('S11-8 自动模式：重启、清空配置都不问，直接发到设备', LIMIT, async (t) => {
  const lines = [
    'reboot',
    'reload',
    'erase startup-config',
    'write erase',
    'reset saved-configuration',
  ];
  const seen = await typeToDevice(t, 'auto', lines);
  assert.deepEqual(seen.asked, [], 'no card, not even for the connect');
  assert.deepEqual(seen.reached, lines);
});

// ---- S11-9: the logins live in Circle's vault ---------------------------------------------------------------------------

/** Every file under a folder, with its bytes. */
function filesUnder(folder: string): { path: string; bytes: Buffer }[] {
  const found: { path: string; bytes: Buffer }[] = [];
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...filesUnder(path));
    else if (entry.isFile()) found.push({ path, bytes: readFileSync(path) });
  }
  return found;
}

test(
  'S11-9 跳板机的登录密码存在 Circle 的密钥库里：设备配置只记密钥的名字，密码的值不在配置里',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const device = await startDevice(t, { name: 'JUMP' });
    const replies: Replies = [];
    const story = await openStory(t, { home, auto: true, replies });
    // The person saved the password in Circle's vault (/secrets); the model only learns its name
    saveSecret(home, 'JUMP_PASS', PASSWORD);
    replies.push(
      step('p1', 'terminal_profile_save', {
        name: 'jump-host',
        transport: 'ssh',
        host: '127.0.0.1:' + device.port,
        user: 'operator',
        password_secret: 'JUMP_PASS',
      }),
      step('c1', 'terminal_connect', { profile: 'jump-host' }),
      answer('saved and connected'),
    );
    await story.app.submit('save the jump host and connect to it');
    // The value is in the vault, which only the person can read
    assert.equal(loadSecrets(home).JUMP_PASS, PASSWORD);
    if (process.platform !== 'win32')
      assert.equal(
        statSync(secretsPath(home)).mode & 0o077,
        0,
        'private to the person',
      );
    // The saved device carries the name and never the value
    const saved = readFileSync(join(home, 'terminal-sessions.json'), 'utf8');
    assert.match(saved, /JUMP_PASS/);
    assert.doesNotMatch(saved, new RegExp(PASSWORD));
    assert.equal(
      loadProfiles(join(home, 'terminal-sessions.json'))[0]?.passwordSecret,
      'JUMP_PASS',
    );
    // And the login worked with the vault's value
    assert.deepEqual(device.authed, ['operator']);
    assert.ok(device.offered.every((offered) => offered === PASSWORD));
  },
);

test(
  'S11-9 大模型看不到密码的值：工具参数、工具结果、屏幕内容和会话文件里都没有，设备回显的密码也只显示密钥的名字',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const device = await startDevice(t, { name: 'JUMP' });
    const replies: Replies = [];
    const story = await openStory(t, { home, auto: true, replies });
    saveSecret(home, 'JUMP_PASS', PASSWORD);
    replies.push(
      step('p1', 'terminal_profile_save', {
        name: 'jump-host',
        transport: 'ssh',
        host: '127.0.0.1:' + device.port,
        user: 'operator',
        password_secret: 'JUMP_PASS',
      }),
      step('c1', 'terminal_connect', { profile: 'jump-host' }),
      // The model types the password's name where the device asks for it; the device prints what it was given
      step('s1', 'terminal_send', {
        session: 't1',
        text: 'enable %JUMP_PASS%',
        enter: true,
      }),
      step('r1', 'terminal_read', { session: 't1' }),
      answer('logged in'),
    );
    await story.app.submit('log in to the jump host and enable');
    // The device did receive the value
    assert.ok(
      device.input.includes('enable ' + PASSWORD),
      device.input.join('|'),
    );
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    // What the model was told: its own name comes back where the device printed the value
    assert.match(results[2] ?? '', /ran: enable %JUMP_PASS%/);
    assert.match(results[3] ?? '', /ran: enable %JUMP_PASS%/);
    // Every request the model got, with the tool arguments and results in it
    assert.doesNotMatch(
      JSON.stringify(story.model.requests),
      new RegExp(PASSWORD),
    );
    assert.doesNotMatch(
      JSON.stringify(story.app.runtime!.harness.messages),
      new RegExp(PASSWORD),
    );
    // What the person reads
    assert.doesNotMatch(
      story.screen() + transcript(story),
      new RegExp(PASSWORD),
    );
    // The conversation as it is kept on disk: nothing but the vault holds the value
    for (const file of filesUnder(home))
      if (file.path !== secretsPath(home))
        assert.equal(
          file.bytes.includes(Buffer.from(PASSWORD)),
          false,
          file.path + ' holds the password',
        );
  },
);

test(
  'S11-9 大模型读不到密钥库本身：用读文件或命令去读 secrets.json 都被拒绝，结果里没有密码',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const replies: Replies = [];
    const story = await openStory(t, { home, auto: true, replies });
    saveSecret(home, 'JUMP_PASS', PASSWORD);
    replies.push(
      step('v1', 'read_file', { path: secretsPath(home) }),
      step('v2', 'execute', { command: 'cat ' + secretsPath(home) }),
      answer('could not read it'),
    );
    await story.app.submit('read the vault');
    const results = toolResults(story) as {
      status?: string;
      content: string;
    }[];
    assert.equal(results.length, 2);
    for (const result of results) {
      assert.equal(result.status, 'error', result.content);
      assert.doesNotMatch(result.content, new RegExp(PASSWORD));
    }
  },
);

// ---- S11-10: onboarding broken off halfway --------------------------------------------------------------------------------

test(
  'S11-10 初始化做到一半断了（网络断了、Circle 关了）：重新打开同一个会话，已保存的设备配置和已做完的步骤都在，接着做，不从头来',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const workspace = scratch(t);
    const device = await startDevice(t, { name: 'JUMP' });
    saveSecret(home, 'JUMP_PASS', PASSWORD);
    const first = await openStory(t, {
      home,
      workspace,
      auto: true,
      replies: [
        step('p1', 'terminal_profile_save', {
          name: 'jump-host',
          transport: 'ssh',
          host: '127.0.0.1:' + device.port,
          user: 'operator',
          password_secret: 'JUMP_PASS',
        }),
        step('c1', 'terminal_connect', { profile: 'jump-host' }),
        step('s1', 'terminal_send', {
          session: 't1',
          text: 'show version',
          enter: true,
        }),
        // The network goes before the model answers again
        async () => {
          throw new TypeError('fetch failed');
        },
      ],
    });
    await first.app.submit('set up the jump host');
    const sessionId = first.app.runtime!.session.id;
    const done = toolResults(first).map((message) => String(message.content));
    assert.equal(done.length, 3, 'three steps were done before it broke');
    const connectionsBefore = device.connections;
    // Circle is closed, and opened again over the same folder
    await first.close();
    const second = await openStory(t, {
      home,
      workspace,
      auto: true,
      replies: [
        step('l1', 'terminal_sessions', {}),
        step('c2', 'terminal_connect', { profile: 'jump-host' }),
        answer('connected again, going on from there'),
      ],
    });
    await second.app.submit('/continue');
    assert.equal(
      second.app.runtime!.session.id,
      sessionId,
      'the same conversation',
    );
    // What was done is in it, in the order it was done
    assert.deepEqual(
      toolResults(second).map((message) => String(message.content)),
      done,
    );
    // The device is saved, by the name of its secret
    assert.deepEqual(
      loadProfiles(join(home, 'terminal-sessions.json')).map((profile) => [
        profile.name,
        profile.passwordSecret,
      ]),
      [['jump-host', 'JUMP_PASS']],
    );
    // The person goes on; the model reads what was done and does not start over
    await second.app.submit('go on with the setup');
    const request = second.model.requests[0]!;
    const told = request.messages
      .filter((message) => message.role === 'tool')
      .map((message) => String(message.content));
    assert.deepEqual(told, done);
    const results = toolResults(second).map((message) =>
      String(message.content),
    );
    // The console itself did not survive the close: it is gone from the list, and the device is saved for connecting again
    assert.match(
      results[3] ?? '',
      /### Terminals\n- none\n### Profiles\n- jump-host \(ssh 127\.0\.0\.1:\d+\)/,
      results[3],
    );
    assert.match(results[4] ?? '', /^Connected: t1 · jump-host /, results[4]);
    assert.ok(
      device.connections > connectionsBefore,
      'a new login, as it must be',
    );
    // Nothing that was done was done twice: the profile saved once, the line typed once
    assert.deepEqual(device.input, ['show version']);
    assert.deepEqual(device.authed.length, 2);
  },
);

// S11-10, the rest: its own record of how far the setup got, kept by the environment management component, so that a new
// conversation (not only the one that was broken off) goes on from there too.
test.todo(
  'S11-10 初始化的进度由自动化环境管理组件记下，换一个新会话也能从断的地方接着做（现在没有入口：自动化环境管理组件的十个工具里没有记进度的，src/onboarding_checkpoint.ts 没有任何地方调用它）',
);

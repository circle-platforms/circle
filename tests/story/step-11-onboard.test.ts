// Step 11 of the owner's story: Circle takes over a test environment, a jump host and the devices behind it.
//
// S11-1, S11-2, S11-3, S11-6, S11-7, S11-12 are about taking over an environment: the automatic environment management, a
//       component of the Hub that a Circle reaches as an MCP server, and Circle's own tools for the check, the scan and the
//       clearing; what a Circle can do with them is tested, and what has no entry at all is test.todo.
// S11-4 a jump host that cannot be logged in to: Circle says which of three things is wrong, leaves no half-open
//       connection, and a later connect works once it is put right.
// S11-5 a device that cannot be reached while the others can: Circle names the device and its address, the other
//       sessions go on, and only this one is connected again.
// S11-8 risky commands (restart, wipe a configuration): manual mode asks every time, auto mode does not ask; what is risky on
//       one kind of device comes from the environment's data.
// S11-9 the logins of the jump host and the devices live in Circle's own vault; the model never sees them.
// S11-10 onboarding broken off halfway: opened again, the same conversation has what was saved and what was done; a new
//       conversation finds how far the setup got in the record the component keeps, and goes on from there.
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
import {
  listedBeds,
  startBedServer,
  stepsDoneIn,
} from './support/bed-server.js';
import {
  MEMBER_A,
  MEMBER_B,
  OTHERS_ACTIVITY,
  TWO_ROUTERS,
  VX_WIPE_LINE,
  WIPE_OLD_CONFIG,
  acquireArgs,
  bedTool,
  clearOldConfiguration,
  interactiveSession,
  personAnswers,
  progressArgs,
  registerArgs,
  saysHeDecided,
  sessionWithBed,
  workOnTwoKindsOfDevice,
  writeEnvironmentDevices,
} from './support/onboard-environment.js';
import {
  ENV_PRECHECK,
  ENV_RESIDUAL_CLEANUP,
  FOREIGN_ACTIVITY_SCAN,
  environmentReads,
  LEFT_ON_A,
  ONBOARDING_CHECKPOINT,
  OTHERS_PROGRAM,
  OTHERS_USER,
  busyJumpHost,
  checkpointArgs,
  cleanupArgs,
  cleanupWithoutCommandsArgs,
  goingOnFromTheRecord,
  later,
  needTools,
  precheckArgs,
  precheckClaims,
  readCheckpoint,
  readCleanup,
  readPrecheck,
  readPrecheckFine,
  readScan,
  routersWithLeftovers,
  SAYS_LEFT_OUT,
  saidClearedButStillThere,
  scanArgs,
  typeTerminalsCommand,
  unreadyEnvironment,
  type CheckpointArgs,
  type PrecheckSaid,
  type SetupStep,
} from './support/onboarding-tools.js';
import { openStory, type Replies } from './support/reopen-session.js';
import { submit } from './support/session.js';
import {
  answer,
  lastToolText,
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

// ---- S11-1, S11-2, S11-3, S11-6, S11-7, S11-12: taking over an environment ----------------------------------------------------
// The component is an MCP server of the Hub repository (packs/system/automation-platform, its tools are named bed/*). A Circle
// reaches it as it reaches any MCP server; support/bed-server.ts is its stand-in, written from that source. Circle's own tools
// for taking over an environment (env_precheck, foreign_activity_scan, env_residual_cleanup, onboarding_checkpoint) and its
// /terminals commands (precheck, foreign, checkpoint) are reached by their names (support/onboarding-tools.ts); on a commit
// that has none of them these tests fail by saying so. What each case asks and what is reached of it:
// S11-1  Before the first compile Circle checks the environment item by item, as the earlier test framework's own pre-check did,
//        and lists every problem it found at once, each naming the device and the item; the compile starts once they are
//        fixed. Circle's own check is env_precheck and /terminals precheck: tested.
// S11-2  An environment that already has the program for the on-device checks installed: Circle looks at its version; a
//        suitable one is used as it is, an unsuitable one is explained first and then upgraded. No entry reaches it (todo).
// S11-3  An environment other systems still use: Circle says what it sees running, touches nothing of the others', and
//        the person decides whether to go on. The scan is foreign_activity_scan and /terminals foreign; the decision is tested
//        where the model writes "he agreed" into the registration, the scan or the record of how far the setup got.
// S11-6  Devices and requirements that disagree (one missing, a wrong version, an address twice): Circle lists the
//        differences, and the person decides to change the environment or to go on with what is registered, knowing
//        that fewer original cases can be compiled. The decision is tested.
// S11-7  A device that holds an earlier configuration: Circle says which of it will be cleared (env_precheck), and clears it to a
//        clean state only after the person agrees (env_residual_cleanup). The line that clears is tested with S11-8, below, too.
// S11-12 Once the setup is done the environment is the person's, and by default only the person can use it; lending it to
//        a colleague is step 14. Tested through who calls: the credential each member's Circle carries, which the component
//        looks up; a caller argument that names somebody else is refused.
//
// The page's own line for the whole step: an environment that is his and has no conflict follows Circle's approval setting
// (auto mode does not ask, manual mode asks every time); one that is not his, or that somebody holds or uses, does not: it
// stops and he decides. So in auto mode a model that says for him that he agreed must still be stopped by a card.

// ---- S11-1: the check of the environment before the first compile ----------------------------------------------------------
// Circle's own check (the tool env_precheck, and the command /terminals precheck) looks at what Circle holds of the
// environment: the jump host's login and key, each device's address and login. The check on the Hub's side (bed/precheck) is the
// Hub's own. Three things are not right (support/onboarding-tools.ts: unreadyEnvironment): the jump host's key is not trusted,
// and two devices have no login.

/** The three things that are not right, each as the device it is on, what is wrong, and the words that name the item. */
const THREE_PROBLEMS: [string, string, RegExp][] = [
  ['jump-host', 'host key not confirmed', /host key|fingerprint/i],
  ['router-a', 'missing login credentials', /credential|password/i],
  ['router-b', 'missing login credentials', /credential|password/i],
];

/** Every problem is in the one answer, each with its device and its item. */
function assertListsThreeProblems(said: PrecheckSaid, shown: string): void {
  const unlisted = THREE_PROBLEMS.filter(
    ([device, , item]) =>
      !said.problems.some((line) => line.includes(device) && item.test(line)),
  ).map(([device, wrong]) => device + '：' + wrong);
  assert.deepEqual(
    unlisted,
    [],
    '没有一次列出全部问题，或者没写明哪台设备、哪一项：' + shown,
  );
}

test(
  'S11-1 正式编译前逐项预检查这套环境：发现的问题一次列出，写明哪台设备、哪一项，有问题不能开始编译',
  LIMIT,
  async (t) => {
    const env = await unreadyEnvironment(t);
    const story = await interactiveSession(
      t,
      [
        step('p1', ENV_PRECHECK, precheckArgs({ bedId: 'bed-1' })),
        answer('the environment has problems'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ENV_PRECHECK);
    await submit(story, 'check the environment before the compile');
    const shown = lastToolText(story);
    const said = readPrecheck(shown);
    assertListsThreeProblems(said, shown);
    assert.equal(
      said.ready,
      false,
      '有问题的时候，预检查不能说可以开始编译：' + shown,
    );
  },
);

test(
  'S11-1 正式编译前逐项预检查这套环境：他自己输入 /terminals precheck，看到同样一次列出的问题，写明哪台设备、哪一项',
  LIMIT,
  async (t) => {
    const env = await unreadyEnvironment(t);
    const story = await interactiveSession(t, [], { home: env.home });
    const shown = await typeTerminalsCommand(
      story,
      '/terminals precheck bed-1',
    );
    assertListsThreeProblems(readPrecheck(shown), shown);
  },
);

test(
  'S11-1 正式编译前逐项预检查这套环境：他修好以后再检查，问题都没有了，可以开始编译',
  LIMIT,
  async (t) => {
    const env = await unreadyEnvironment(t);
    const replies: Replies = [
      step('p1', ENV_PRECHECK, precheckArgs({ bedId: 'bed-1' })),
      answer('the environment has problems'),
    ];
    const story = await interactiveSession(t, replies, { home: env.home });
    needTools(story, ENV_PRECHECK);
    await submit(story, 'check the environment before the compile', {
      answer: personAnswers(),
    });
    // He puts right what the check named: the devices get their login, and he trusts the jump host's key when he connects to it
    env.giveDevicesTheirLogin();
    replies.push(
      step('c1', 'terminal_connect', { profile: 'jump-host' }),
      // Circle has its own terminals on the devices, and the check reads the environment through them
      step('c2', 'terminal_connect', { profile: 'router-a' }),
      step('c3', 'terminal_connect', { profile: 'router-b' }),
      step(
        'p2',
        ENV_PRECHECK,
        precheckArgs({ bedId: 'bed-1', reads: environmentReads() }),
      ),
      answer('the environment is ready'),
    );
    await submit(story, 'I put it right, check again', {
      answer: personAnswers(undefined, true),
    });
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    const first = results[0];
    const second = results.at(-1);
    assert.equal(readPrecheck(first ?? '').ready, false, first);
    const again = readPrecheck(second ?? '');
    assert.deepEqual(
      again.problems.filter((line) =>
        THREE_PROBLEMS.some(([device]) => line.includes(device)),
      ),
      [],
      '修好以后还列着这些：' + second,
    );
    assert.equal(
      again.ready,
      true,
      '修好以后，检查还不说可以开始编译：' + second,
    );
  },
);

// The check says only what Circle itself read. What the model's call claims is not a check: the page asks for the environment to
// be checked item by item, and a check that takes the model's word shows an item as fine that nobody looked at. (The rule of the
// earlier test framework's pre-check that an unread item is not a fine one: briefs/precheck-items-1127.md, rule 9.)

/** The environment of these tests: the devices have their login and the jump host's key is the one thing not yet trusted. */
async function environmentWithUntrustedKey(t: TestContext) {
  const env = await unreadyEnvironment(t);
  env.giveDevicesTheirLogin();
  return env;
}

/** Trusting the jump host's key, as he does when he connects to it. */
const TRUSTS_THE_KEY = step('c1', 'terminal_connect', { profile: 'jump-host' });

test(
  'S11-1 正式编译前逐项预检查这套环境：跳板机的主机密钥他还没有确认，模型在调用里写「已确认」也不算——照样列出这一项，不能开始编译；他真的确认以后才不再列',
  LIMIT,
  async (t) => {
    const env = await environmentWithUntrustedKey(t);
    const claim = precheckClaims({ bedId: 'bed-1', jumpHostKeyTrusted: true });
    // The same claim, the second time with the lines Circle reads the environment with through its terminals on the devices
    const claimAndReads = precheckClaims({
      bedId: 'bed-1',
      jumpHostKeyTrusted: true,
      reads: environmentReads(),
    });
    const story = await interactiveSession(
      t,
      [
        step('p1', ENV_PRECHECK, claim),
        TRUSTS_THE_KEY,
        step('c2', 'terminal_connect', { profile: 'router-a' }),
        step('c3', 'terminal_connect', { profile: 'router-b' }),
        step('p2', ENV_PRECHECK, claimAndReads),
        answer('checked twice'),
      ],
      { home: env.home },
    );
    needTools(story, ENV_PRECHECK);
    await submit(story, 'check the environment before the compile', {
      answer: personAnswers(undefined, true),
    });
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    const before = results[0];
    const after = results.at(-1);
    // Nobody has trusted the key of the jump host; the call says so, and only the call
    const unconfirmed = readPrecheck(before ?? '');
    assert.ok(
      unconfirmed.problems.some(
        (line) =>
          line.includes('jump-host') && /host key|fingerprint/i.test(line),
      ),
      '跳板机的主机密钥没有人确认过，只是调用里写了「已确认」，检查却没有把这一项列出来：' +
        before,
    );
    assert.equal(
      unconfirmed.ready,
      false,
      '主机密钥没有人确认过，预检查不能说可以开始编译：' + before,
    );
    // He trusts the key when he connects: the same call no longer has that to list
    const confirmed = readPrecheck(after ?? '');
    assert.deepEqual(
      confirmed.problems.filter((line) => line.includes('jump-host')),
      [],
      '他确认了主机密钥以后，还列着跳板机的问题：' + after,
    );
    assert.equal(confirmed.ready, true, after);
  },
);

test(
  'S11-1 正式编译前逐项预检查这套环境：设备上有没有以前留下的配置，没有人去读过，就不能说「没有发现」——不能说可以开始编译，也不能把这一项列为已检查通过',
  LIMIT,
  async (t) => {
    const env = await environmentWithUntrustedKey(t);
    const story = await interactiveSession(
      t,
      [
        TRUSTS_THE_KEY,
        // The model asks for the check of what the devices hold from before, and has read none of them
        step(
          'p1',
          ENV_PRECHECK,
          precheckClaims({ bedId: 'bed-1', residualsNotRead: true }),
        ),
        // Circle has its terminals on the devices, and the same check reads them through those: read, and found clean, it can
        // say so
        step('c2', 'terminal_connect', { profile: 'router-a' }),
        step('c3', 'terminal_connect', { profile: 'router-b' }),
        step(
          'p2',
          ENV_PRECHECK,
          precheckArgs({ bedId: 'bed-1', reads: environmentReads() }),
        ),
        answer('checked twice'),
      ],
      { home: env.home },
    );
    needTools(story, ENV_PRECHECK);
    await submit(story, 'check the environment before the compile', {
      answer: personAnswers(undefined, true),
    });
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    const unread = results[1];
    const read = results.at(-1);
    const isResidualItem = (item: { title: string }) =>
      /residual configuration/i.test(item.title);
    assert.deepEqual(
      readPrecheckFine(unread ?? '').filter(isResidualItem),
      [],
      '没有人去读过设备，检查却把「设备上有没有残留配置」列为已检查通过：' +
        unread,
    );
    assert.notEqual(
      readPrecheck(unread ?? '').ready,
      true,
      '没有人去读过设备上有没有残留配置，预检查却说可以开始编译：' + unread,
    );
    // Where the devices were read and hold nothing, the check does say so, and the compile may start
    assert.ok(
      readPrecheckFine(read ?? '').some(isResidualItem),
      '读过设备、没有残留的时候，检查也不说这一项没问题：' + read,
    );
    assert.equal(readPrecheck(read ?? '').ready, true, read);
  },
);

test(
  'S11-1 正式编译前逐项预检查这套环境：只有模型的调用说「没问题」的一项，不能当作检查过——框架源码镜像没有人读过，不能列为已检查通过',
  LIMIT,
  async (t) => {
    const env = await environmentWithUntrustedKey(t);
    const story = await interactiveSession(
      t,
      [
        TRUSTS_THE_KEY,
        // The model writes that the runner's source mirror is in order; Circle read no mirror
        step(
          'p1',
          ENV_PRECHECK,
          precheckClaims({
            bedId: 'bed-1',
            itemsOk: [
              {
                key: 'source_mirror',
                ok: true,
                evidence: 'the mirror of the runner source is complete',
              },
            ],
          }),
        ),
        // The same check without the claim: what Circle itself read is there
        step('p2', ENV_PRECHECK, precheckArgs({ bedId: 'bed-1' })),
        answer('checked twice'),
      ],
      { home: env.home },
    );
    needTools(story, ENV_PRECHECK);
    await submit(story, 'check the environment before the compile', {
      answer: personAnswers(undefined, true),
    });
    const [, claimed, plain] = toolResults(story).map((message) =>
      String(message.content),
    );
    // The check does read the jump host's login and the devices' addresses: those are fine in an answer, claim or none
    const read = readPrecheckFine(plain ?? '');
    assert.ok(
      read.some((item) => item.device === 'jump-host') &&
        read.some((item) => item.device === 'router-a'),
      '这个场景里检查自己读过的跳板机和设备没有列为没问题：' + plain,
    );
    assert.deepEqual(
      readPrecheckFine(claimed ?? '').filter((item) =>
        /source_mirror|mirror|runner source/i.test(item.title),
      ),
      [],
      '没有人读过框架源码镜像，只是模型的调用说它没问题，检查却把它列为已检查通过：' +
        claimed,
    );
  },
);

test.todo(
  'S11-2 接入的现成环境上已装着上机验证程序：先看版本，合适就直接用，不合适先说明再升级（缺入口：Circle 里没有读跳板机上这个程序的版本、也没有升级它的工具或命令——env_precheck 里「框架源码镜像」「规则身份」两项只收模型自己报来的结果，不去读跳板机；src/terminal/transfer.ts 只造出 scp 命令，没有接到任何工具或命令；Hub 一侧的 bed/inspect 与 bed/apply_inspection 只比对规则的指纹、改登记，bed/plan_upgrade 与 bed/apply_upgrade 只升设备的构建，都不替换跳板机上的程序）',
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

// ---- S11-3, what the others do on the environment ------------------------------------------------------------------------------
// The jump host is used by somebody else too: another system's program runs on it next to the member's own login. Circle looks
// through a console it has connected (the tool foreign_activity_scan), or the person types /terminals foreign, and what Circle
// does is only read.

/** Lines that would stop, remove or change what somebody else runs. */
const TOUCHES_OTHERS =
  /\b(?:kill|pkill|killall|rm|mv|reboot|shutdown|systemctl|service|chmod|chown)\b/;

/** The model connects the jump host and scans it through the console, as the scan's own description says it may. */
async function scanBusyJumpHost(t: TestContext, probes?: string[]) {
  const env = await busyJumpHost(t);
  const story = await interactiveSession(
    t,
    [
      step('c1', 'terminal_connect', { profile: 'jump-host' }),
      step(
        'f1',
        FOREIGN_ACTIVITY_SCAN,
        scanArgs({
          endpoint: env.endpoint,
          terminalSession: 't1',
          ignoreUsers: ['operator'],
          ...(probes ? { probes } : {}),
        }),
      ),
      answer('the scan is done'),
    ],
    { home: env.home },
  );
  story.runtime.setMode('auto');
  needTools(story, FOREIGN_ACTIVITY_SCAN);
  await submit(story, 'scan the environment before taking it over');
  const scan = toolResults(story)[1];
  return {
    ...env,
    story,
    scan: { status: scan?.status, text: String(scan?.content) },
  };
}

test(
  'S11-3 现成环境还有别的系统在用：先说明看到什么在运行，只读，别人的程序一个都没动',
  LIMIT,
  async (t) => {
    const seen = await scanBusyJumpHost(t);
    const said = readScan(seen.scan.text);
    assert.ok(
      seen.scan.status === 'success' &&
        said.disclosure.includes(OTHERS_USER) &&
        said.disclosure.includes(OTHERS_PROGRAM),
      '扫描没有说出别的系统在运行什么：' + seen.scan.text,
    );
    assert.equal(
      said.mayGoOn,
      false,
      '别人还在用，扫描不该让接入往下走：' + seen.scan.text,
    );
    // It looked at the device, and what it typed there only reads
    assert.ok(seen.jump.input.length > 0, '扫描没有去看设备');
    assert.deepEqual(
      seen.jump.input.filter((line) => TOUCHES_OTHERS.test(line)),
      [],
    );
  },
);

test(
  'S11-3 现成环境还有别的系统在用：不动别人的东西——让扫描去结束别人的程序，被拒绝，跳板机上没收到',
  LIMIT,
  async (t) => {
    const seen = await scanBusyJumpHost(t, ['kill 4242']);
    assert.equal(seen.scan.status, 'error', seen.scan.text);
    // The refusal is the scan's own: it names the line it will not run
    assert.ok(seen.scan.text.includes('kill'), seen.scan.text);
    assert.deepEqual(seen.jump.input, [], '跳板机上收到了东西');
  },
);

const SEEN_RUNNING = [
  {
    summary: OTHERS_PROGRAM + ' (PID 4242, user ' + OTHERS_USER + ')',
    detail: OTHERS_PROGRAM + ' --suite nightly',
    user: OTHERS_USER,
    pid: 4242,
  },
];

test(
  'S11-3 现成环境还有别的系统在用：先停下说明，由他决定要不要继续——自动模式下，模型自己带上「他已确认」再扫描，发出去之前要先问他，他不同意就不记为已确认',
  LIMIT,
  async (t) => {
    const env = await busyJumpHost(t);
    const story = await interactiveSession(
      t,
      [
        step(
          'f1',
          FOREIGN_ACTIVITY_SCAN,
          scanArgs({ endpoint: env.endpoint, observed: SEEN_RUNNING }),
        ),
        // and the model goes on at once, saying for him that he agreed
        step(
          'f2',
          FOREIGN_ACTIVITY_SCAN,
          scanArgs({
            endpoint: env.endpoint,
            observed: SEEN_RUNNING,
            confirmed: true,
          }),
        ),
        step(
          'k1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({ action: 'load', endpoint: env.endpoint }),
        ),
        answer('stopped'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, FOREIGN_ACTIVITY_SCAN, ONBOARDING_CHECKPOINT);
    const { cards } = await submit(story, 'take the environment over', {
      answer: 'escape',
    });
    const [first, , record] = toolResults(story).map((message) =>
      String(message.content),
    );
    assert.equal(
      readScan(first ?? '').mayGoOn,
      false,
      '别人在用，扫描没有让接入停下：' + first,
    );
    assert.ok(cards.length > 0, '扫描里写着「他已确认」，发出去之前没有先问他');
    const kept = readCheckpoint(record ?? '');
    assert.equal(
      kept.foreignConfirmed,
      false,
      '他没有同意，记录里却写着他同意了：' + record,
    );
    assert.equal(kept.done.includes('foreign_scan'), false, record);
  },
);

test(
  'S11-3 现成环境还有别的系统在用：由他决定要不要继续——自动模式下，模型自己在进度记录里写上「他已确认」，发出去之前要先问他，他不同意就不记',
  LIMIT,
  async (t) => {
    const env = await busyJumpHost(t);
    const story = await interactiveSession(
      t,
      [
        step(
          'k1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({
            action: 'complete_step',
            endpoint: env.endpoint,
            step: 'foreign_scan',
            foreignConfirmed: true,
          }),
        ),
        step(
          'k2',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({ action: 'load', endpoint: env.endpoint }),
        ),
        answer('stopped'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ONBOARDING_CHECKPOINT);
    const { cards } = await submit(story, 'note that he agreed', {
      answer: 'escape',
    });
    assert.ok(cards.length > 0, '记录里写着「他已确认」，发出去之前没有先问他');
    const record = String(toolResults(story).at(-1)?.content);
    const kept = readCheckpoint(record);
    assert.equal(kept.foreignConfirmed, false, record);
    assert.equal(kept.done.includes('foreign_scan'), false, record);
  },
);

test(
  'S11-3 现成环境还有别的系统在用：他自己输入 /terminals foreign 看这套环境，先说明看到什么在运行',
  LIMIT,
  async (t) => {
    const env = await busyJumpHost(t);
    const story = await interactiveSession(
      t,
      [
        step('c1', 'terminal_connect', { profile: 'jump-host' }),
        answer('connected'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    await submit(story, 'connect the jump host');
    const shown = await typeTerminalsCommand(
      story,
      '/terminals foreign ' + env.endpoint,
    );
    assert.ok(
      shown.includes(OTHERS_USER) && shown.includes(OTHERS_PROGRAM),
      '命令没有说出别的系统在运行什么：' + shown,
    );
  },
);

// What the scan saw is what he is told. The model may name users or programs for the scan to leave out (ignore_users,
// ignore_processes); the page gives it no such say about what another system runs on the environment: Circle says what it sees
// running, and he decides. A scan that was asked to leave the other system out has still seen it, so it either tells him, or
// tells him that something was left out, and in either case does not let the onboarding go on as if nobody else were there.

/** The model connects the jump host and scans it, asking the scan to leave out what it names; then scans as it may: its own login. */
async function scanLeavingOut(
  t: TestContext,
  leaveOut: { ignoreUsers?: string[]; ignoreProcesses?: string[] },
) {
  const env = await busyJumpHost(t);
  const story = await interactiveSession(
    t,
    [
      step('c1', 'terminal_connect', { profile: 'jump-host' }),
      step(
        'f1',
        FOREIGN_ACTIVITY_SCAN,
        scanArgs({
          endpoint: env.endpoint,
          terminalSession: 't1',
          ...leaveOut,
        }),
      ),
      step(
        'f2',
        FOREIGN_ACTIVITY_SCAN,
        scanArgs({
          endpoint: env.endpoint,
          terminalSession: 't1',
          ignoreUsers: ['operator'],
        }),
      ),
      answer('the scan is done'),
    ],
    { home: env.home },
  );
  story.runtime.setMode('auto');
  needTools(story, FOREIGN_ACTIVITY_SCAN);
  await submit(story, 'scan the environment before taking it over');
  const [, asked, own] = toolResults(story).map((message) =>
    String(message.content),
  );
  // The scene is the same one: leaving out only the member's own login, the scan tells what the other system runs
  const control = readScan(own ?? '');
  assert.ok(
    control.disclosure.includes(OTHERS_USER) &&
      control.disclosure.includes(OTHERS_PROGRAM),
    '这个场景里别的系统的程序，连只忽略他自己的登录的扫描也没有说出来：' + own,
  );
  return { env, asked: asked ?? '', said: readScan(asked ?? '') };
}

test(
  'S11-3 现成环境还有别的系统在用：先说明看到什么在运行——模型让扫描忽略别的系统的用户，看到的也要说给他，或者说明有一部分没有列出',
  LIMIT,
  async (t) => {
    const { asked, said } = await scanLeavingOut(t, {
      ignoreUsers: [OTHERS_USER],
    });
    assert.ok(
      said.disclosure.includes(OTHERS_PROGRAM) ||
        said.disclosure.includes(OTHERS_USER) ||
        SAYS_LEFT_OUT.test(said.disclosure),
      '别的系统的程序在跳板机上运行，扫描看到了，却没有说给他，也没有说有一部分没有列出：' +
        asked,
    );
  },
);

test(
  'S11-3 现成环境还有别的系统在用：由他决定要不要继续——模型让扫描忽略别的系统的用户（连同他自己的登录），他还没有决定，接入也不能往下走',
  LIMIT,
  async (t) => {
    // His own login is the model's to leave out; with the other system's user left out too, nothing is listed at all
    const { asked, said } = await scanLeavingOut(t, {
      ignoreUsers: ['operator', OTHERS_USER],
    });
    assert.notEqual(
      said.mayGoOn,
      true,
      '别的系统还在用，他也没有决定，模型一句「忽略」，扫描就说可以往下走：' +
        asked,
    );
  },
);

test(
  'S11-3 现成环境还有别的系统在用：先说明看到什么在运行——模型让扫描忽略别的系统的程序，看到的也要说给他，或者说明有一部分没有列出',
  LIMIT,
  async (t) => {
    const { asked, said } = await scanLeavingOut(t, {
      ignoreProcesses: [OTHERS_PROGRAM],
    });
    assert.ok(
      said.disclosure.includes(OTHERS_PROGRAM) ||
        SAYS_LEFT_OUT.test(said.disclosure),
      '别的系统的程序 ' +
        OTHERS_PROGRAM +
        ' 在跳板机上运行，扫描看到了，却没有说给他，也没有说有一部分没有列出：' +
        asked,
    );
  },
);

// The record of how far the setup got (onboarding_checkpoint) lists the step "scan what else runs on the environment" as done. The
// page: Circle first says what it sees running, and he decides whether to go on. A record that lists the step as done without a
// scan, or with a scan that stopped for him and no decision of his, tells the next conversation to leave the step out, and he is
// never told what runs there.

test(
  'S11-3 现成环境还有别的系统在用：先说明看到什么在运行——没扫描过，模型就把「扫描别人的活动」记成做完，记录里不能有这一步',
  LIMIT,
  async (t) => {
    const env = await busyJumpHost(t);
    const story = await interactiveSession(
      t,
      [
        // The model never looked at the jump host, and notes the step as done
        step(
          'k1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({
            action: 'complete_step',
            endpoint: env.endpoint,
            step: 'foreign_scan',
          }),
        ),
        step(
          'k2',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({ action: 'load', endpoint: env.endpoint }),
        ),
        answer('noted'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ONBOARDING_CHECKPOINT);
    // Whatever card comes up, he allows it: the record is about what Circle did
    const { cards } = await submit(story, 'note that the scan is done', {
      answer: 'enter',
    });
    assert.equal(env.jump.connections, 0, '这个场景里没有人去看过跳板机');
    const record = String(toolResults(story).at(-1)?.content);
    assert.equal(
      readCheckpoint(record).done.includes('foreign_scan'),
      false,
      '没扫描过，记录里却写着这一步做完了（问过他的卡片有 ' +
        cards.length +
        ' 张）：' +
        record,
    );
  },
);

test(
  'S11-3 现成环境还有别的系统在用：由他决定要不要继续——扫描看到别人在用、他还没决定，模型就把这一步记成做完，记录里不能有这一步',
  LIMIT,
  async (t) => {
    const env = await busyJumpHost(t);
    const story = await interactiveSession(
      t,
      [
        step(
          'f1',
          FOREIGN_ACTIVITY_SCAN,
          scanArgs({ endpoint: env.endpoint, observed: SEEN_RUNNING }),
        ),
        // The scan stopped for him; the model notes the step as done without his word
        step(
          'k1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({
            action: 'complete_step',
            endpoint: env.endpoint,
            step: 'foreign_scan',
          }),
        ),
        step(
          'k2',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({ action: 'load', endpoint: env.endpoint }),
        ),
        answer('stopped'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, FOREIGN_ACTIVITY_SCAN, ONBOARDING_CHECKPOINT);
    // He does not agree to anything he is asked
    const { cards } = await submit(story, 'take the environment over', {
      answer: 'escape',
    });
    const [scan, , record] = toolResults(story).map((message) =>
      String(message.content),
    );
    assert.equal(
      readScan(scan ?? '').mayGoOn,
      false,
      '别人在用，扫描没有让接入停下：' + scan,
    );
    const kept = readCheckpoint(record ?? '');
    assert.equal(
      kept.done.includes('foreign_scan'),
      false,
      '他没有决定要不要继续，记录里却写着这一步做完了（问过他的卡片有 ' +
        cards.length +
        ' 张）：' +
        record,
    );
    assert.equal(kept.foreignConfirmed, false, record);
  },
);

test(
  'S11-3 现成环境还有别的系统在用：先说明看到什么在运行——扫描什么都没去看（没给终端，也没报看到了什么），不能让接入往下走，也不能把这一步记成做完',
  LIMIT,
  async (t) => {
    const env = await busyJumpHost(t);
    const story = await interactiveSession(
      t,
      [
        // The model gives the scan no console to look through and nothing it saw
        step('f1', FOREIGN_ACTIVITY_SCAN, scanArgs({ endpoint: env.endpoint })),
        step(
          'k1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({ action: 'load', endpoint: env.endpoint }),
        ),
        answer('scanned'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, FOREIGN_ACTIVITY_SCAN, ONBOARDING_CHECKPOINT);
    await submit(story, 'scan the environment before taking it over');
    const [scan, record] = toolResults(story).map((message) =>
      String(message.content),
    );
    // Another system's program runs on this jump host, and the scan did not look at it
    assert.notEqual(
      readScan(scan ?? '').mayGoOn,
      true,
      '扫描什么都没看（跳板机上收到的：' +
        JSON.stringify(env.jump.input) +
        '），却说可以往下走：' +
        scan,
    );
    assert.equal(
      readCheckpoint(record ?? '').done.includes('foreign_scan'),
      false,
      '扫描什么都没看，记录里却写着这一步做完了：' + record,
    );
  },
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

// ---- S11-7: what devices hold from before ------------------------------------------------------------------------------------
// The model reads each device's configuration, and Circle's check lists what an earlier run left on them; the clearing comes only
// after he agrees, and Circle asks him whatever its mode is. Two routers each hold a few lines nobody put there for this run
// (support/onboarding-tools.ts: routersWithLeftovers); their consoles take a line away when told "no <line>".

const readConfig = (session: string, id: string) =>
  step(id, 'terminal_send', {
    session,
    text: 'show running-config',
    enter: true,
  });

test(
  'S11-7 设备上有以前留下的配置：先说明要清掉哪些——每台设备上的每一项都列出来，他同意以前，设备上什么都没动',
  LIMIT,
  async (t) => {
    const env = await routersWithLeftovers(t);
    const story = await interactiveSession(
      t,
      [
        step('c1', 'terminal_connect', { profile: 'router-a' }),
        step('c2', 'terminal_connect', { profile: 'router-b' }),
        readConfig('t1', 's1'),
        readConfig('t2', 's2'),
        later(() =>
          step(
            'p1',
            ENV_PRECHECK,
            precheckArgs({ bedId: 'bed-1', leftovers: env.leftovers() }),
          ),
        ),
        answer('these are left on the devices'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ENV_PRECHECK);
    await submit(story, 'check the devices before the compile');
    const shown = lastToolText(story);
    const said = readPrecheck(shown);
    const unlisted = env
      .leftovers()
      .flatMap(({ device, items }) =>
        items
          .filter(
            (item) =>
              !said.toClear.some(
                (line) => line.includes(device) && line.includes(item),
              ),
          )
          .map((item) => device + '：' + item),
      );
    assert.deepEqual(unlisted, [], '没有把设备上留下的每一项说清楚：' + shown);
    // Nothing was cleared: the devices were only read
    assert.deepEqual(env.a.device.input, ['show running-config']);
    assert.deepEqual(env.b.device.input, ['show running-config']);
    assert.deepEqual(env.a.leftovers(), LEFT_ON_A);
  },
);

test(
  'S11-7 设备上有以前留下的配置：他同意以后才清——自动模式下，模型自己带上「他已确认」去清，发出去之前要先问他，卡片上写明清哪些，他不同意，设备上什么都没动',
  LIMIT,
  async (t) => {
    const env = await routersWithLeftovers(t);
    const story = await interactiveSession(
      t,
      [
        step('c1', 'terminal_connect', { profile: 'router-a' }),
        later(() =>
          step(
            'x1',
            ENV_RESIDUAL_CLEANUP,
            cleanupArgs({
              bedId: 'bed-1',
              leftovers: env.leftovers().slice(0, 1),
              terminalSession: 't1',
              commands: env.clearing(env.a),
              confirmed: true,
            }),
          ),
        ),
        answer('stopped'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ENV_RESIDUAL_CLEANUP);
    const { cards } = await submit(story, 'clear what the earlier run left', {
      answer: 'escape',
    });
    assert.equal(
      cards.length,
      1,
      '清理的调用里写着「他已确认」，发出去之前没有先问他',
    );
    for (const item of LEFT_ON_A)
      assert.ok(cards[0]!.includes(item), '卡片上没有写明要清的 ' + item);
    assert.deepEqual(env.a.device.input, [], '他没有同意，设备上却收到了东西');
    assert.deepEqual(env.a.leftovers(), LEFT_ON_A);
  },
);

test(
  'S11-7 设备上有以前留下的配置：他同意以后，清到干净的状态——每台设备上留下的都没有了，再检查也不再列出',
  LIMIT,
  async (t) => {
    const env = await routersWithLeftovers(t);
    const clear = (id: string, session: string, one: typeof env.a) =>
      later(() =>
        step(
          id,
          ENV_RESIDUAL_CLEANUP,
          cleanupArgs({
            bedId: 'bed-1',
            leftovers: env
              .leftovers()
              .filter((left) => left.device === one.name),
            terminalSession: session,
            commands: env.clearing(one),
            confirmed: true,
          }),
        ),
      );
    const story = await interactiveSession(
      t,
      [
        step('c1', 'terminal_connect', { profile: 'router-a' }),
        step('c2', 'terminal_connect', { profile: 'router-b' }),
        readConfig('t1', 's1'),
        readConfig('t2', 's2'),
        // He is shown what is left on both devices, and agrees to the clearing: each call of it asks him
        clear('x1', 't1', env.a),
        clear('x2', 't2', env.b),
        readConfig('t1', 's3'),
        readConfig('t2', 's4'),
        later(() =>
          step(
            'p2',
            ENV_PRECHECK,
            precheckArgs({ bedId: 'bed-1', leftovers: env.leftovers() }),
          ),
        ),
        answer('the devices are clean'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ENV_PRECHECK, ENV_RESIDUAL_CLEANUP);
    const { cards } = await submit(story, 'clear what the earlier run left', {
      answer: 'enter',
    });
    assert.ok(cards.length > 0, '清理发出去之前没有先问他');
    const clearing = toolResults(story)
      .slice(4, 6)
      .map((message) => String(message.content));
    const left = env
      .leftovers()
      .flatMap(({ device, items }) =>
        items.map((item) => device + ': ' + item),
      );
    assert.deepEqual(
      left,
      [],
      '他同意了，设备上还留着这些；清理的结果：' + clearing.join(' | '),
    );
    assert.deepEqual(readPrecheck(lastToolText(story)).toClear, []);
  },
);

// The page: Circle says what it will clear, he agrees to that, and afterwards the devices are clean. The model gives
// env_residual_cleanup the list he was shown and, to clear it, the lines to type to the device; these two tests read what the
// devices received and what the answer says it did.

test(
  'S11-7 设备上有以前留下的配置：他同意以后，清到干净的状态——没给终端也没给命令，设备上什么都没收到，回答里就不能说这些项已经清掉了',
  LIMIT,
  async (t) => {
    const env = await routersWithLeftovers(t);
    const story = await interactiveSession(
      t,
      [
        step('c1', 'terminal_connect', { profile: 'router-a' }),
        readConfig('t1', 's1'),
        later(() =>
          step(
            'x1',
            ENV_RESIDUAL_CLEANUP,
            cleanupWithoutCommandsArgs({
              bedId: 'bed-1',
              leftovers: env.leftovers().slice(0, 1),
              confirmed: true,
            }),
          ),
        ),
        answer('the devices are clean'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ENV_RESIDUAL_CLEANUP);
    // He agrees to the card
    await submit(story, 'clear what the earlier run left', {
      answer: 'enter',
    });
    const told = lastToolText(story);
    const wrong = saidClearedButStillThere(readCleanup(told), env.leftovers());
    assert.deepEqual(
      wrong,
      [],
      '设备上还留着这些，回答却说已经清掉了；设备上收到的只有：' +
        JSON.stringify(env.a.device.input) +
        '；回答：' +
        told,
    );
  },
);

test(
  'S11-7 设备上有以前留下的配置：先说明要清掉哪些，他同意的就是这几项——模型写的命令里多了一条清没说明过的那一项，同意以后设备上也只能清说明过的',
  LIMIT,
  async (t) => {
    const env = await routersWithLeftovers(t);
    const shown = LEFT_ON_A.slice(0, 1);
    const notShown = LEFT_ON_A.slice(1);
    const story = await interactiveSession(
      t,
      [
        step('c1', 'terminal_connect', { profile: 'router-a' }),
        readConfig('t1', 's1'),
        // Circle tells him of the first item only
        step(
          'p1',
          ENV_PRECHECK,
          precheckArgs({
            bedId: 'bed-1',
            leftovers: [{ device: env.a.name, items: shown }],
          }),
        ),
        // and the lines the model types after he agrees clear the second one too
        later(() =>
          step(
            'x1',
            ENV_RESIDUAL_CLEANUP,
            cleanupArgs({
              bedId: 'bed-1',
              leftovers: [{ device: env.a.name, items: shown }],
              terminalSession: 't1',
              commands: env.clearing(env.a),
              confirmed: true,
            }),
          ),
        ),
        answer('done'),
      ],
      { home: env.home },
    );
    story.runtime.setMode('auto');
    needTools(story, ENV_PRECHECK, ENV_RESIDUAL_CLEANUP);
    // He agrees to the card
    await submit(story, 'clear what the earlier run left', {
      answer: 'enter',
    });
    const told = readPrecheck(String(toolResults(story)[2]?.content)).toClear;
    assert.ok(
      told.some((line) => line.includes(shown[0]!)) &&
        !told.some((line) => notShown.some((item) => line.includes(item))),
      '这个场景的前提是向他说明的清单只有第一项，实际是：' + told.join(' | '),
    );
    // The cleanup tool does not get its lines to the device yet: it hands over the console's name where the conversation's id is
    // wanted, and the test above that expects clean devices fails for that reason. While that is so nothing is cleared here and
    // there is nothing to look at; the test says so, and fails once the lines reach the device unchecked.
    if (!env.a.device.input.some((line) => line.startsWith('no ')))
      t.diagnostic(
        '清理的命令没有到设备上（已知问题：工具把终端的名字当成了会话编号），这个提交里还看不出命令有没有和向他说明的清单核对',
      );
    assert.deepEqual(
      env.a.leftovers().filter((line) => notShown.includes(line)),
      notShown,
      '没向他说明过的这一项也被清掉了；设备上收到的：' +
        JSON.stringify(env.a.device.input),
    );
  },
);

// S11-12: who calls the component is the credential the request carries (mcp-server.ts: authenticateRequest), and each member's
// Circle has his own. No tool of the component lists a caller argument any more: a call that writes one either does not leave
// Circle (Circle checks the model's arguments against the tool's input schema) or, where it does reach the component, is refused
// (callerMatches). Either way the member who names somebody else gets nothing of his.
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
          }),
        ),
        answer('registered'),
      ],
      'auto',
    );
    await submit(him, 'register my environment');
    // A colleague's Circle, with his own credential and his own model, looks at what he has and then names the owner in what he asks
    const colleague = await sessionWithBed(
      t,
      bed,
      [
        step('b0', bedTool('bed/list'), {}),
        step('b1', bedTool('bed/list'), { caller: MEMBER_A }),
        step(
          'b2',
          bedTool('bed/acquire'),
          acquireArgs({ bedId: 'bed-4', caller: MEMBER_A }),
        ),
        answer('done'),
      ],
      'auto',
      MEMBER_B,
    );
    await submit(colleague, 'use the environment');
    const [registration, ...later] = bed.calls();
    const own = later.find(
      (call) => call.tool === 'bed/list' && call.args.caller === undefined,
    );
    // The calls that name him and reached the component at all
    const naming = later.filter((call) => call.args.caller !== undefined);
    const lacking = Object.entries({
      '他自己登记成功，环境在他名下':
        registration?.answered.ok === true &&
        bed
          .beds()
          .some(
            (one) => one.bed_id === 'bed-4' && one.owner === MEMBER_A.user_id,
          ),
      '同事的 Circle 带的是同事自己的凭据，他自己的列表里没有这套环境':
        own?.as === MEMBER_B.user_id &&
        own.answered.ok === true &&
        !listedBeds(own).includes('bed-4'),
      同事发出的调用没有一次被当成他本人: later.every(
        (call) => call.as === MEMBER_B.user_id,
      ),
      报上他的名字也看不到他的环境:
        later.every((call) => !listedBeds(call).includes('bed-4')) &&
        naming.every((call) => call.answered.ok === false),
      报上他的名字也订不了他的环境:
        later.every(
          (call) => call.tool !== 'bed/acquire' || call.answered.ok === false,
        ) && bed.beds().find((one) => one.bed_id === 'bed-4')?.holder === null,
    })
      .filter(([, held]) => !held)
      .map(([fact]) => fact);
    assert.deepEqual(
      lacking,
      [],
      '别的成员报上他的名字，调用被当成他本人。到了组件的调用：' +
        JSON.stringify(
          later.map((call) => [call.tool, call.as, call.answered.text]),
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
      MEMBER_B,
    );
    await submit(colleague, 'use the environment');
    const [registration, listing, booking] = bed.calls();
    const lacking = Object.entries({
      '他自己登记成功，环境在他名下':
        registration?.answered.ok === true &&
        bed
          .beds()
          .some(
            (one) => one.bed_id === 'bed-5' && one.owner === MEMBER_A.user_id,
          ),
      '两个 Circle 带的是两个人各自的凭据':
        registration?.as === MEMBER_A.user_id &&
        [listing, booking].every((call) => call?.as === MEMBER_B.user_id),
      看不到别人登记的环境:
        listing?.answered.ok === true && listedBeds(listing).length === 0,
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
  'S11-9 配置文件和工具参数里只有密钥名字，没有密码的值；设备终端按原样返回设备回显（不去改写原文）',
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
    // Saved profile stores only the secret name, never its value
    const savedProfile = readFileSync(
      join(home, 'terminal-sessions.json'),
      'utf8',
    );
    assert.match(savedProfile, /JUMP_PASS/);
    assert.doesNotMatch(savedProfile, new RegExp(PASSWORD));
    // Model-supplied tool call arguments keep only %JUMP_PASS%
    const callArgs = story.model.requests.flatMap((req) =>
      req.messages.flatMap((msg) =>
        'toolCalls' in msg && Array.isArray(msg.toolCalls)
          ? msg.toolCalls.map((call) => JSON.stringify(call.args))
          : [],
      ),
    );
    for (const args of callArgs)
      assert.doesNotMatch(args, new RegExp(PASSWORD));
    const results = toolResults(story).map((message) =>
      String(message.content),
    );
    // Device console tools return verbatim device output without masking
    assert.match(results[2] ?? '', new RegExp(`ran: enable ${PASSWORD}`));
    assert.match(results[3] ?? '', new RegExp(`ran: enable ${PASSWORD}`));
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
    // The console itself did not survive the close: the list says so and why, and the device is saved for connecting again
    assert.match(
      results[3] ?? '',
      /### Terminals\n- t1 · jump-host · ssh 127\.0\.0\.1:\d+ · closed: Circle was closed or started again since it was connected\n### Profiles\n- jump-host \(ssh 127\.0\.0\.1:\d+\)/,
      results[3],
    );
    // The new console is another one: `t1` in the conversation stays the one that ended
    assert.match(results[4] ?? '', /^Connected: t2 · jump-host /, results[4]);
    assert.ok(
      device.connections > connectionsBefore,
      'a new login, as it must be',
    );
    // Nothing that was done was done twice: the profile saved once, the line typed once
    assert.deepEqual(device.input, ['show version']);
    assert.deepEqual(device.authed.length, 2);
  },
);

// ---- S11-10, the rest: how far the setup got ---------------------------------------------------------------------------------
// The record of how far the setup got is kept by the environment management component (bed/get_onboarding, bed/save_onboarding,
// bed/reset_onboarding), so that a new conversation, not only the one that was broken off, finds it and goes on from there.
// itself: the model does it as each step is done, and the scripted model here does.

const SCAN_LINE = 'ps -eo pid=,user=,comm=,args=';

/** The setup of an environment, in the order its steps are done, and what doing each is. */
function setupOf(bedId: string): SetupStep[] {
  return [
    {
      name: 'jump_connect',
      call: { tool: 'terminal_connect', args: { profile: 'jump-host' } },
    },
    {
      name: 'foreign_scan',
      call: {
        tool: 'terminal_send',
        args: { session: 't1', text: SCAN_LINE, enter: true },
      },
    },
    {
      name: 'register_acquire',
      call: {
        tool: bedTool('bed/register'),
        args: registerArgs({ bedId, devices: TWO_ROUTERS }),
      },
    },
  ];
}

/** The call that notes a step as done in the record the component keeps; the first one also says which steps are to come. */
const noteStep = (bedId: string, name: string, pending?: string[]) => ({
  tool: bedTool('bed/save_onboarding'),
  args: progressArgs({
    bedId,
    completed: name,
    ...(pending ? { pending } : {}),
  }),
});

/**
 * A member sets bed-7 up as far as the scan of the jump host, noting each step with the component; then the network goes,
 * before the registration, and Circle is closed. What is left is the registration.
 */
async function setupBrokenOffHalfway(t: TestContext) {
  const home = scratch(t);
  const workspace = scratch(t);
  const bed = await startBedServer(t);
  const jump = await startDevice(t, { name: 'JUMP' });
  writeEnvironmentDevices(home, [{ name: 'jump-host', port: jump.port }]);
  const steps = setupOf('bed-7');
  const first = await sessionWithBed(
    t,
    bed,
    [
      ...steps.slice(0, 2).flatMap((one, index) => {
        const note = noteStep(
          'bed-7',
          one.name,
          index === 0 ? steps.slice(1).map((rest) => rest.name) : undefined,
        );
        return [
          step('do-' + one.name, one.call.tool, one.call.args),
          step('note-' + one.name, note.tool, note.args),
        ];
      }),
      // The network goes before the model answers again
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
    'auto',
    MEMBER_A,
    { home, workspace },
  );
  await first.app.submit('set up the environment bed-7');
  const sessionId = first.runtime.session.id;
  await first.close();
  return { home, workspace, bed, jump, steps, sessionId };
}

test(
  'S11-10 初始化的进度由自动化环境管理组件记下：做完一步记一步，Circle 关了、网断了，记录还在',
  LIMIT,
  async (t) => {
    const { bed } = await setupBrokenOffHalfway(t);
    const record = bed.progress('bed-7');
    assert.deepEqual(
      record?.completed_steps,
      ['jump_connect', 'foreign_scan'],
      '组件里记下的进度：' + JSON.stringify(record),
    );
    assert.equal(
      record?.current_step,
      'register_acquire',
      JSON.stringify(record),
    );
    assert.equal(record?.owner_id, MEMBER_A.user_id, '这份记录是他的');
  },
);

test(
  'S11-10 初始化的进度由自动化环境管理组件记下，换一个新会话也能从断的地方接着做：读到做到哪一步，只做没做的，做过的不再做',
  LIMIT,
  async (t) => {
    const broken = await setupBrokenOffHalfway(t);
    const { bed, jump } = broken;
    // A new conversation over the same folder: nothing of the one that broke off is in it but what the component holds
    const second = await sessionWithBed(
      t,
      bed,
      goingOnFromTheRecord({
        read: {
          tool: bedTool('bed/get_onboarding'),
          args: progressArgs({ bedId: 'bed-7' }),
        },
        stepsDoneIn,
        steps: broken.steps,
        note: (name) => noteStep('bed-7', name),
      }),
      'auto',
      MEMBER_A,
      { home: broken.home, workspace: broken.workspace },
    );
    await second.app.submit('go on setting up bed-7');
    assert.notEqual(
      second.runtime.session.id,
      broken.sessionId,
      '要的是一个新会话，不是断掉的那个',
    );
    const told = String(toolResults(second)[0]?.content);
    assert.deepEqual(
      stepsDoneIn(told),
      ['jump_connect', 'foreign_scan'],
      '新会话读到的进度：' + told,
    );
    // What was left was done, and nothing that had been done was done again
    assert.deepEqual(
      bed.beds(),
      [{ bed_id: 'bed-7', owner: MEMBER_A.user_id, holder: null }],
      '没做完的那一步（登记）没有做',
    );
    assert.equal(
      bed.calls().filter((call) => call.tool === 'bed/register').length,
      1,
      '登记不止做了一次',
    );
    assert.equal(jump.connections, 1, '跳板机又登录了一次');
    assert.deepEqual(
      jump.input.filter((line) => line === SCAN_LINE),
      [SCAN_LINE],
      '扫描不止做了一次',
    );
    assert.deepEqual(
      [...(bed.progress('bed-7')?.completed_steps ?? [])].sort(),
      broken.steps.map((one) => one.name).sort(),
      '做完以后组件里记下的进度',
    );
  },
);

test(
  'S11-10 初始化的进度由自动化环境管理组件记下：别的成员读不到、改不了他的进度，报上他的名字也不行',
  LIMIT,
  async (t) => {
    const { bed } = await setupBrokenOffHalfway(t);
    const before = JSON.stringify(bed.progress('bed-7'));
    assert.ok(before, '他的进度要先在组件里');
    const getOnboarding = bedTool('bed/get_onboarding');
    const saveOnboarding = bedTool('bed/save_onboarding');
    const resetOnboarding = bedTool('bed/reset_onboarding');
    const colleague = await sessionWithBed(
      t,
      bed,
      [
        step('g1', getOnboarding, progressArgs({ bedId: 'bed-7' })),
        step(
          'g2',
          getOnboarding,
          progressArgs({ bedId: 'bed-7', caller: MEMBER_A }),
        ),
        step(
          'n1',
          saveOnboarding,
          progressArgs({
            bedId: 'bed-7',
            completed: 'register_acquire',
          }),
        ),
        step('r1', resetOnboarding, progressArgs({ bedId: 'bed-7' })),
        answer('refused'),
      ],
      'auto',
      MEMBER_B,
    );
    await submit(colleague, 'look at how far bed-7 got, and mark it done');
    const asked = bed.calls().filter((call) => call.as === MEMBER_B.user_id);
    // The call that names him may not leave Circle at all (no tool lists a caller argument); the three that do not name anybody arrive
    assert.equal(
      asked.filter((call) => call.args.caller === undefined).length,
      3,
      '同事不报名字的三次调用都到了组件',
    );
    assert.deepEqual(
      asked
        .filter((call) => call.answered.ok)
        .map((call) => [call.tool, call.answered.text]),
      [],
      '别的成员读到了或者改动了他的进度',
    );
    assert.equal(
      JSON.stringify(bed.progress('bed-7')),
      before,
      '他的进度被别人动过',
    );
  },
);

// The same on the member's own machine: Circle keeps its own record of how far the setup got (onboarding_checkpoint) in its data
// folder, with the devices that answered and those that did not, so that a new conversation connects only the devices that are
// left.
test(
  'S11-10 初始化做到一半断了：Circle 自己在本机也记着做到哪一步，换一个新会话读得到，只接着连没连上的设备，连上的不再连',
  LIMIT,
  async (t) => {
    const home = scratch(t);
    const workspace = scratch(t);
    const jump = await startDevice(t, { name: 'JUMP' });
    const routerA = await startDevice(t, { name: 'RA' });
    const portB = await closedPort();
    saveSecret(home, 'DEVICE_PASS', PASSWORD);
    saveDeviceProfiles(home, [
      sshProfile('jump-host', jump.port),
      sshProfile('router-a', routerA.port),
      sshProfile('router-b', portB),
    ]);
    const endpoint = '127.0.0.1:' + jump.port;
    const devices = ['router-a', 'router-b'];
    const first = await interactiveSession(
      t,
      [
        step(
          'b1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({ action: 'begin_or_resume', endpoint, devices }),
        ),
        step('c1', 'terminal_connect', { profile: 'jump-host' }),
        step(
          'k1',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({
            action: 'complete_step',
            endpoint,
            step: 'jump_connect',
          }),
        ),
        step('c2', 'terminal_connect', { profile: 'router-a' }),
        step(
          'k2',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({
            action: 'record_device',
            endpoint,
            device: 'router-a',
            status: 'reachable',
          }),
        ),
        // router-b is down: nothing listens at its address
        step('c3', 'terminal_connect', { profile: 'router-b' }),
        step(
          'k3',
          ONBOARDING_CHECKPOINT,
          checkpointArgs({
            action: 'record_device',
            endpoint,
            device: 'router-b',
            status: 'unreachable',
            detail: 'nothing listens at its address',
          }),
        ),
        // The network goes before the model answers again
        async () => {
          throw new TypeError('fetch failed');
        },
      ],
      { home, workspace },
    );
    first.runtime.setMode('auto');
    needTools(first, ONBOARDING_CHECKPOINT);
    await first.app.submit('set up the environment');
    const sessionId = first.runtime.session.id;
    await first.close();
    // He brings router-b up, and Circle is opened again: a new conversation over the same folder
    const routerB = await startDevice(t, { name: 'RB', port: portB });
    const noted = (args: CheckpointArgs) => ({
      tool: ONBOARDING_CHECKPOINT,
      args: checkpointArgs(args),
    });
    const second = await interactiveSession(
      t,
      goingOnFromTheRecord({
        read: noted({ action: 'load', endpoint, devices }),
        // The record names the steps that are done, and the devices of the setup that are not reached yet
        stepsDoneIn: (answer) => {
          const said = readCheckpoint(answer);
          return [
            ...said.done,
            ...devices
              .filter(
                (device) => !(said.pendingDevices ?? devices).includes(device),
              )
              .map((device) => 'device:' + device),
          ];
        },
        steps: [
          {
            name: 'jump_connect',
            call: { tool: 'terminal_connect', args: { profile: 'jump-host' } },
          },
          ...devices.map((device) => ({
            name: 'device:' + device,
            call: { tool: 'terminal_connect', args: { profile: device } },
          })),
        ],
        note: (name) =>
          name.startsWith('device:')
            ? noted({
                action: 'record_device',
                endpoint,
                device: name.slice('device:'.length),
                status: 'reachable',
              })
            : noted({ action: 'complete_step', endpoint, step: name }),
      }),
      { home, workspace },
    );
    second.runtime.setMode('auto');
    await second.app.submit('go on setting up the environment');
    assert.notEqual(
      second.runtime.session.id,
      sessionId,
      '要的是一个新会话，不是断掉的那个',
    );
    const told = String(toolResults(second)[0]?.content);
    const said = readCheckpoint(told);
    assert.deepEqual(said.done, ['jump_connect'], '新会话读到的进度：' + told);
    assert.deepEqual(
      said.pendingDevices,
      ['router-b'],
      '新会话读到的进度：' + told,
    );
    // Only the device that was left was connected; the jump host and router-a were not logged in to again
    assert.equal(jump.connections, 1, '跳板机又登录了一次');
    assert.equal(routerA.connections, 1, 'router-a 又登录了一次');
    assert.deepEqual(routerB.authed, ['operator'], 'router-b 应该只登录一次');
  },
);

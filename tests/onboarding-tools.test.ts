import assert from 'node:assert/strict';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { test } from 'node:test';
import { join } from 'node:path';
import { ENV_PRECHECK_SCHEMA } from '../src/env_precheck.js';
import { FOREIGN_ACTIVITY_SCHEMA } from '../src/foreign_activity.js';
import {
  ONBOARDING_CHECKPOINT_SCHEMA,
  loadOnboardingCheckpoint,
  recordPrecheckAnswer,
} from '../src/onboarding_checkpoint.js';
import {
  consoleForEndpoint,
  onboardingTools,
  parseConsoleList,
  runOnboardingPrecheck,
} from '../src/onboarding_tools.js';
import { saveSecret } from '../src/secrets.js';
import { defaultSettings, saveSettings, trustFolder } from '../src/settings.js';
import { TrustedHostKeys } from '../src/terminal/hostkeys.js';
import { saveProfiles } from '../src/terminal/profiles.js';
import type { TerminalPort } from '../src/terminal/tools.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import { emptyUsage, type ToolCall } from '../src/types.js';
import { FakeConsoles } from './console-port.js';
import { cleanup, scratch } from './helpers.js';

const SECRET_VAL = 'top-secret-jump-password';

test('onboardingTools wire env_precheck, env_residual_cleanup, foreign_activity_scan, and onboarding_checkpoint into AgentRuntime and SessionApp', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  saveSecret(home, 'JUMP_PASS', SECRET_VAL);
  saveProfiles(join(home, 'terminal-sessions.json'), [
    {
      name: 'jump-host',
      transport: 'ssh',
      host: '192.0.2.50',
      port: 22,
      user: 'operator',
      passwordSecret: 'JUMP_PASS',
      cols: 80,
      rows: 24,
    },
    {
      name: 'dut-1',
      transport: 'ssh',
      host: '192.0.2.101',
      port: 22,
      user: 'operator',
      passwordSecret: 'JUMP_PASS',
      cols: 80,
      rows: 24,
    },
  ]);

  // The jump host's console of conversation s1, as the terminal manager keeps it
  const consoles = new FakeConsoles();
  consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'jump-host',
    host: '192.0.2.50:22',
    respond: (line) =>
      line.startsWith('ps ')
        ? [`4201 alice python3 python3 runner.py --pass=${SECRET_VAL}`]
        : undefined,
  });
  const terminalPort: TerminalPort = consoles;

  const tools = onboardingTools({
    home: () => home,
    secrets: () => ({ JUMP_PASS: SECRET_VAL }),
    terminal: terminalPort,
  });
  const byName = Object.fromEntries(tools.map((item) => [item.name, item]));
  assert.deepEqual(Object.keys(byName).sort(), [
    'env_precheck',
    'env_residual_cleanup',
    'foreign_activity_scan',
    'onboarding_checkpoint',
  ]);
  assert.equal(byName.env_precheck!.effect, 'read');
  assert.equal(byName.env_residual_cleanup!.personApproval, true);
  assert.equal(
    byName.foreign_activity_scan!.callEffect?.({ confirmed: true }, []),
    'write',
  );
  assert.equal(
    byName.foreign_activity_scan!.callEffect?.({ confirmed: false }, []),
    'read',
  );

  // 1. Read-only env_precheck aggregates profiles without leaking secrets and never cleans residuals.
  const precheckRaw = await byName.env_precheck!.run(
    {
      bed_id: 'bed-wired',
      devices: [{ name: 'dut-1' }, { name: 'dut-missing' }],
      residuals: [{ device: 'dut-1', known_ledger_items: ['acl 3001'] }],
    },
    { sessionId: 's1', signal: new AbortController().signal },
  );
  assert.equal(precheckRaw.includes(SECRET_VAL), false);
  const precheckParsed = JSON.parse(precheckRaw) as {
    summary: string;
    report: {
      schema: string;
      ready: boolean;
      residual_cleanup: { detected: boolean; user_confirmed: boolean };
    };
  };
  assert.equal(precheckParsed.report.schema, ENV_PRECHECK_SCHEMA);
  assert.equal(precheckParsed.report.ready, false);
  assert.equal(precheckParsed.report.residual_cleanup.detected, true);
  assert.equal(precheckParsed.report.residual_cleanup.user_confirmed, false);
  assert.equal(consoles.typed.length, 0);

  // 2. Unconfirmed residual cleanup refuses without sending device commands.
  await assert.rejects(
    byName.env_residual_cleanup!.run(
      {
        bed_id: 'bed-wired',
        residuals: [{ device: 'dut-1', known_ledger_items: ['acl 3001'] }],
        confirmed: false,
        terminal_session: 't1',
        cleanup_commands: ['undo acl 3001'],
      },
      { sessionId: 's1', signal: new AbortController().signal },
    ),
    /ENV_PRECHECK_CLEANUP_UNCONFIRMED/,
  );
  assert.equal(consoles.typed.length, 0);

  // 3. Read-only foreign_activity_scan probes terminal session, redacts secret, and persists unconfirmed checkpoint.
  const scanRaw = await byName.foreign_activity_scan!.run(
    {
      endpoint: '192.0.2.50:22',
      terminal_session: 't1',
      probes: ['ps -eo pid=,user=,comm=,args='],
    },
    { sessionId: 's1', signal: new AbortController().signal },
  );
  assert.equal(scanRaw.includes(SECRET_VAL), false);
  const scanParsed = JSON.parse(scanRaw) as {
    report: { schema: string; detected: boolean; disclosure_zh: string };
    gate: { proceed: boolean; requires_confirmation: boolean };
  };
  assert.equal(scanParsed.report.schema, FOREIGN_ACTIVITY_SCHEMA);
  assert.equal(scanParsed.report.detected, true);
  assert.equal(scanParsed.gate.proceed, false);
  assert.match(scanParsed.report.disclosure_zh, /%JUMP_PASS%/);

  // 4. onboarding_checkpoint persists and reloads onboarding-checkpoint@1 across sessions.
  const chkRaw = await byName.onboarding_checkpoint!.run(
    {
      action: 'record_device',
      bed_endpoint: '192.0.2.50:22',
      device: 'dut-1',
      status: 'reachable',
      target: '192.0.2.101:22',
    },
    { sessionId: 's1', signal: new AbortController().signal },
  );
  const chkParsed = JSON.parse(chkRaw) as {
    contract: { schema: string; checkpoint_id: string };
  };
  assert.equal(chkParsed.contract.schema, ONBOARDING_CHECKPOINT_SCHEMA);
  assert.ok(loadOnboardingCheckpoint('192.0.2.50:22', home));

  // 5. SessionApp exposes all 4 tools in active session runtime and enforces ASK_FORCED + /terminals subcommands.
  const settings = trustFolder(defaultSettings(), workspace);
  const asked: string[] = [];
  const replies = [
    {
      message: {
        id: 'call-chk',
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: 'c1',
            name: 'env_residual_cleanup',
            args: {
              bed_id: 'bed-wired',
              residuals: [
                { device: 'dut-1', known_ledger_items: ['acl 3001'] },
              ],
              confirmed: true,
            },
          },
          {
            id: 'c2',
            name: 'foreign_activity_scan',
            args: { endpoint: '192.0.2.50:22', confirmed: true },
          },
        ],
      },
      usage: emptyUsage(),
    },
    {
      message: { id: 'done', role: 'assistant' as const, content: 'done' },
      usage: emptyUsage(),
    },
  ];
  const app = new SessionApp(workspace, home, settings);
  const ui = app as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: ReturnType<typeof setTimeout>;
    input: { close: () => void };
    views: Map<string, { interactions: { close: () => void } }>;
    sessions?: { close: () => Promise<void> };
    browsers: Map<string, { close: () => Promise<void> }>;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    model: new ScriptedModel(replies),
    headless: false,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? app.runtime?.close());
    await Promise.all([...ui.browsers.values()].map((b) => b.close()));
  });

  const runtime = app.runtime!;
  runtime.setMode('auto');
  assert.ok(
    [
      'env_precheck',
      'env_residual_cleanup',
      'foreign_activity_scan',
      'onboarding_checkpoint',
    ].every((name) => runtime.harness.tools.some((tool) => tool.name === name)),
  );
  runtime.harness.options.approve = async (call: ToolCall) => {
    asked.push(call.name);
    return 'reject';
  };
  await runtime.harness.run('cleanup and mark confirmed');
  assert.deepEqual(asked, ['env_residual_cleanup', 'foreign_activity_scan']);

  // /terminals precheck & /terminals checkpoint invoke the wired modules.
  await app.submit('/terminals precheck bed-wired');
  await app.submit('/terminals checkpoint 192.0.2.50:22');
  const joined = app.state.notices.join('\n');
  assert.match(joined, /环境预检查（bed-wired）/);
  assert.match(joined, /192\.0\.2\.50:22/);
  // The person's own form follows the same rules: nobody trusted the jump host's key, and it lists that and says nothing else
  assert.match(joined, /\[严重问题 \| jump-host\].*缺少：主机密钥指纹确认。/);
  // It brings nothing to read, so it lists what nobody read as not known, and does not say that the start may go on
  assert.match(joined, /\[未知\] 自动化框架源码镜像/);
  assert.match(joined, /\[未知 \| dut-1\] 设备残留配置检查/);
  assert.doesNotMatch(joined, /可继续/);
  // What the model recorded of dut-1 with no terminal on it is shown as its word, not as a device that was reached
  assert.match(joined, /unconfirmed=\[dut-1 未确认\]/);
  assert.match(joined, /pending=\[dut-1\]/);
});

// ---- what Circle does with the consoles: the scan, the record of how far onboarding got, the clearing --------------------------

const ABORT = new AbortController().signal;

interface Setup {
  home: string;
  consoles: FakeConsoles;
  run: (
    name: string,
    args: Record<string, unknown>,
    context?: { sessionId?: string; signal?: AbortSignal },
  ) => Promise<string>;
  json: (
    name: string,
    args: Record<string, unknown>,
    context?: { sessionId?: string; signal?: AbortSignal },
  ) => Promise<any>;
}

/** Circle's four tools over the consoles of conversation s1; the saved profiles are the devices a person has. */
function setup(
  t: Parameters<typeof scratch>[0],
  options: {
    profiles?: [name: string, host: string][];
    withoutTerminals?: boolean;
    secrets?: Record<string, string>;
  } = {},
): Setup {
  const home = scratch(t);
  saveProfiles(
    join(home, 'terminal-sessions.json'),
    (options.profiles ?? []).map(([name, host]) => ({
      name,
      transport: 'ssh' as const,
      host,
      port: 22,
      user: 'operator',
      passwordSecret: 'DEVICE_PASS',
      cols: 80,
      rows: 24,
    })),
  );
  const consoles = new FakeConsoles();
  const tools = Object.fromEntries(
    onboardingTools({
      home: () => home,
      secrets: () => options.secrets ?? {},
      ...(options.withoutTerminals ? {} : { terminal: consoles }),
    }).map((tool) => [tool.name, tool]),
  );
  const run: Setup['run'] = (name, args, context = {}) =>
    tools[name]!.run(args, {
      sessionId: context.sessionId ?? 's1',
      signal: context.signal ?? ABORT,
    });
  return {
    home,
    consoles,
    run,
    json: async (name, args, context) =>
      JSON.parse(await run(name, args, context)),
  };
}

const JUMP = '192.0.2.50:22';

/** A jump host that lists these processes, and who is logged in. */
function jumpHost(
  consoles: FakeConsoles,
  processes: string[],
  extra: Partial<Parameters<FakeConsoles['open']>[0]> = {},
) {
  return consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'jump-host',
    host: JUMP,
    respond: (line) =>
      line.startsWith('ps ')
        ? processes
        : line === 'who' || line === 'who am i'
          ? [OWN_LOGIN]
          : undefined,
    ...extra,
  });
}

// The login the console itself made, as the jump host lists it and as the console names it when asked
const OWN_LOGIN = 'operator pts/0 2026-11-28 10:00 (192.0.2.5)';
const OWN = '  310 operator sshd sshd: operator@pts/0';
const OTHERS = '4242 someone-else test-runner test-runner --suite nightly';

test("foreign_activity_scan reads the whole listing through this conversation's console, not the last twenty lines of it", async (t) => {
  const { consoles, json, home } = setup(t);
  // The other system's program is near the top of a listing that runs far past what a send shows
  const listing = Array.from(
    { length: 40 },
    (_, n) => String(500 + n) + ' operator worker-' + n + ' worker-' + n,
  );
  listing.splice(3, 0, OTHERS);
  jumpHost(consoles, listing);
  const answer = await json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(answer.report.looked, true);
  // The whole listing is told, the other system's program near its top and the forty lines under it, and only the login the
  // console itself made is left out of what counts
  assert.equal(answer.report.activities.length, 41);
  assert.deepEqual(
    answer.report.activities
      .filter((one: { user: string }) => one.user !== 'operator')
      .map((one: { user: string }) => one.user),
    ['someone-else'],
  );
  assert.deepEqual(
    answer.report.own.map((one: { kind: string }) => one.kind),
    ['session'],
  );
  assert.equal(answer.gate.proceed, false);
  assert.equal(answer.gate.requires_confirmation, true);
  // Every request names the conversation, and the console only in its arguments
  assert.ok(consoles.requests.every((one) => one.conversation === 's1'));
  assert.ok(consoles.requests.every((one) => one.args.session === 't1'));
  assert.deepEqual(consoles.typed, [
    'ps -eo pid=,user=,comm=,args=',
    'who',
    'who am i',
  ]);
  // It stopped for him: the step is not done and nobody agreed
  const record = loadOnboardingCheckpoint(JUMP, home);
  assert.deepEqual(record?.completed_steps, []);
  assert.equal(record?.foreign_activity_confirmed, false);
  assert.equal(record?.current_step, 'foreign_scan');
});

test('foreign_activity_scan: a read that found nobody completes the step and records no agreement, one that found others needs his word', async (t) => {
  const clean = setup(t);
  jumpHost(clean.consoles, [OWN]);
  const none = await clean.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(none.report.looked, true);
  assert.equal(none.report.detected, false);
  assert.match(none.report.disclosure_zh, /未发现其他正在运行的进程/);
  assert.equal(none.gate.proceed, true);
  const kept = loadOnboardingCheckpoint(JUMP, clean.home);
  assert.deepEqual(kept?.completed_steps, ['foreign_scan']);
  assert.equal(kept?.foreign_activity_confirmed, false);

  // Others are running: with his word (the card a call that says confirmed always raises) the step is done and the agreement is
  // recorded; the same call without it stops
  const busy = setup(t);
  jumpHost(busy.consoles, [OWN, OTHERS]);
  const args = { endpoint: JUMP, terminal_session: 't1' };
  assert.equal(
    (await busy.json('foreign_activity_scan', args)).gate.proceed,
    false,
  );
  assert.deepEqual(
    loadOnboardingCheckpoint(JUMP, busy.home)?.completed_steps,
    [],
  );
  const agreed = await busy.json('foreign_activity_scan', {
    ...args,
    confirmed: true,
  });
  assert.equal(agreed.gate.proceed, true);
  const done = loadOnboardingCheckpoint(JUMP, busy.home);
  assert.deepEqual(done?.completed_steps, ['foreign_scan']);
  assert.equal(done?.foreign_activity_confirmed, true);
});

test('foreign_activity_scan: no read, no step and no clean answer, whatever is passed along', async (t) => {
  const cases: [
    name: string,
    args: Record<string, unknown>,
    prepare?: (s: Setup) => void,
    context?: { sessionId: string },
    expected?: RegExp,
  ][] = [
    ['no terminal_session', {}, undefined, undefined, /terminal_session/],
    [
      "a tab of the person's own",
      { terminal_session: 'local:abc' },
      undefined,
      undefined,
      /标签页/,
    ],
    [
      'a console that is not in the conversation',
      { terminal_session: 't9' },
      (s) => void jumpHost(s.consoles, [OWN]),
      undefined,
      /no terminal t9/,
    ],
    [
      'a conversation that has no console yet',
      { terminal_session: 't1' },
      (s) => void jumpHost(s.consoles, [OWN]),
      { sessionId: 's2' },
      /no terminal yet/,
    ],
    [
      'a device that stops at a pager',
      { terminal_session: 't1' },
      (s) =>
        void jumpHost(s.consoles, [OWN], {
          pager: (line) => line.startsWith('ps '),
        }),
      undefined,
      /提示符/,
    ],
    [
      'a console the person holds',
      { terminal_session: 't1' },
      (s) => void jumpHost(s.consoles, [OWN], { held: true }),
      undefined,
      /读取时出错/,
    ],
  ];
  for (const [name, extra, prepare, context, expected] of cases) {
    for (const confirmed of [false, true]) {
      const s = setup(t);
      prepare?.(s);
      const answer = await s.json(
        'foreign_activity_scan',
        { endpoint: JUMP, ignore_users: ['operator'], confirmed, ...extra },
        context,
      );
      assert.equal(answer.report.looked, false, name);
      assert.equal(answer.gate.proceed, false, name);
      assert.equal(answer.gate.looked, false, name);
      assert.match(answer.report.disclosure_zh, expected ?? /没有读到/, name);
      assert.doesNotMatch(answer.report.disclosure_zh, /未发现/, name);
      assert.deepEqual(answer.checkpoint.completed_steps, [], name);
      assert.equal(answer.checkpoint.foreign_activity_confirmed, false, name);
    }
  }
  // No console in this host at all
  const bare = setup(t, { withoutTerminals: true });
  const none = await bare.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(none.report.looked, false);
  assert.match(none.report.disclosure_zh, /没有设备终端/);
  // And what the person's own tab was asked is nothing: it was never typed to
  const tab = setup(t);
  jumpHost(tab.consoles, [OWN]);
  await tab.run('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 'local:abc',
  });
  assert.deepEqual(tab.consoles.requests, []);
});

test('foreign_activity_scan: what the model says it saw, without a console to read, is shown as its claim and counts for nothing', async (t) => {
  const { consoles, json, home } = setup(t);
  jumpHost(consoles, [OWN]);
  const claimed = {
    endpoint: JUMP,
    observed: [
      {
        kind: 'process',
        summary: 'test-runner (PID 4242)',
        detail: 'test-runner --suite nightly',
        user: 'someone-else',
        pid: 4242,
      },
    ],
  };
  for (const confirmed of [false, true]) {
    const answer = await json('foreign_activity_scan', {
      ...claimed,
      confirmed,
    });
    assert.equal(answer.report.looked, false);
    assert.equal(answer.gate.proceed, false);
    assert.match(answer.report.disclosure_zh, /test-runner/);
    assert.match(answer.report.disclosure_zh, /不完整/);
  }
  assert.deepEqual(consoles.requests, []);
  assert.deepEqual(loadOnboardingCheckpoint(JUMP, home)?.completed_steps, []);
});

test('foreign_activity_scan: a call that was stopped is a stop, not an environment nobody read', async (t) => {
  const { consoles, run } = setup(t);
  jumpHost(consoles, [OWN]);
  const stop = new AbortController();
  stop.abort(new Error('the call was stopped'));
  await assert.rejects(
    run(
      'foreign_activity_scan',
      { endpoint: JUMP, terminal_session: 't1' },
      { signal: stop.signal },
    ),
    /the call was stopped/,
  );
});

test("onboarding_checkpoint: the scan step and the person's agreement are recorded by the scan, not on the model's word", async (t) => {
  const { run, json, consoles, home } = setup(t);
  const note = (extra: Record<string, unknown>) =>
    run('onboarding_checkpoint', {
      action: 'complete_step',
      bed_endpoint: JUMP,
      ...extra,
    });
  await assert.rejects(
    note({ step: 'foreign_scan' }),
    /foreign_scan is recorded by foreign_activity_scan/,
  );
  for (const flag of [true, false])
    await assert.rejects(
      note({ step: 'jump_connect', foreign_activity_confirmed: flag }),
      /foreign_activity_confirmed is recorded by foreign_activity_scan/,
    );
  // Nothing was recorded, not even a record to hold it
  assert.equal(loadOnboardingCheckpoint(JUMP, home), undefined);
  // A step Circle holds no evidence of (no terminal on the host yet) is the model's word, not a step that is done
  const jump = JSON.parse(await note({ step: 'jump_connect' }));
  assert.deepEqual(jump.contract.completed_steps, []);
  assert.equal(jump.recorded.status, '未确认');
  // After a scan that read a clean environment, the record lists the step, and the model still cannot write it again
  jumpHost(consoles, [OWN]);
  await json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  const loaded = await json('onboarding_checkpoint', {
    action: 'load',
    bed_endpoint: JUMP,
  });
  assert.deepEqual(loaded.contract.completed_steps, ['foreign_scan']);
  assert.deepEqual(
    loaded.unconfirmed.map((one: { name: string }) => one.name),
    ['jump_connect'],
  );
  await assert.rejects(
    note({ step: 'foreign_scan' }),
    /recorded by foreign_activity_scan/,
  );
  // Now that Circle holds a terminal on the host, the same word is evidence, and the step is done
  const again = JSON.parse(await note({ step: 'jump_connect' }));
  assert.equal(again.recorded.status, '已确认');
  assert.deepEqual(again.contract.completed_steps, [
    'foreign_scan',
    'jump_connect',
  ]);
});

test('consoleForEndpoint finds the ready console of the conversation that sits on the endpoint', () => {
  const console_ = (
    id: string,
    target: string,
    extra: Partial<{ state: string; held: unknown; transport: string }> = {},
  ) => ({
    id,
    target,
    state: 'ready',
    held: undefined,
    transport: 'ssh',
    ...extra,
  });
  assert.equal(
    consoleForEndpoint(
      [console_('t1', '192.0.2.9:22'), console_('t2', '192.0.2.50:22')],
      '192.0.2.50:22',
    ),
    't2',
  );
  // A host alone is the default port of ssh, or of telnet
  assert.equal(
    consoleForEndpoint([console_('t1', '192.0.2.50:22')], '192.0.2.50'),
    't1',
  );
  assert.equal(
    consoleForEndpoint(
      [console_('t1', '192.0.2.50:23', { transport: 'telnet' })],
      '192.0.2.50',
    ),
    't1',
  );
  // Not the one that is closed, held by the person, or one of the person's own tabs; none is none
  assert.equal(
    consoleForEndpoint(
      [
        console_('t1', '192.0.2.50:22', { state: 'closed' }),
        console_('t2', '192.0.2.50:22', { held: 'attach' }),
        console_('local:1', '192.0.2.50:22', { transport: 'local' }),
      ],
      '192.0.2.50:22',
    ),
    undefined,
  );
  assert.equal(consoleForEndpoint([], '192.0.2.50:22'), undefined);
  assert.equal(
    consoleForEndpoint([console_('t1', '192.0.2.50:22')], 'bed://x/y'),
    undefined,
  );
});

// ---- env_residual_cleanup: what is typed to a device is what he was shown, and cleared is what a second read no longer shows ----

/** A router console that holds this configuration, takes "no <line>" to remove one (except where it is stubborn) and prints it for show. */
function router(
  consoles: FakeConsoles,
  name: string,
  host: string,
  config: string[],
  options: { id?: string; stubborn?: string[]; echo?: boolean } = {},
) {
  return consoles.open({
    conversation: 's1',
    id: options.id ?? 't1',
    name,
    host,
    ...(options.echo === undefined ? {} : { echo: options.echo }),
    respond: (line) => {
      if (line === 'show running-config') return [...config];
      const undo = /^no (.+)$/.exec(line);
      if (!undo) return ['% Invalid input'];
      const at = config.indexOf(undo[1]!);
      if (at >= 0 && !options.stubborn?.includes(undo[1]!))
        config.splice(at, 1);
      return [];
    },
  });
}

const LOOPBACK = 'interface loopback9';
const ROUTE = 'ip route 192.0.2.128/25 192.0.2.1';

function clearing(
  extra: Record<string, unknown>,
  items = [LOOPBACK],
  device = 'router-a',
): Record<string, unknown> {
  return {
    bed_id: 'bed-1',
    residuals: [{ device, foreign_items: items }],
    confirmed: true,
    terminal_session: 't1',
    ...extra,
  };
}

test('env_residual_cleanup types only the lines that clear what he was shown, refuses the rest before they are typed, and says so', async (t) => {
  const s = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  const config = ['hostname router-a', LOOPBACK, ROUTE];
  router(s.consoles, 'router-a', '192.0.2.11:22', config);
  const answer = await s.json(
    'env_residual_cleanup',
    clearing({
      cleanup_commands: [
        'no ' + LOOPBACK,
        // an item he was not told of
        'no ' + ROUTE,
        // not an item at all
        'reload',
        'erase startup-config',
        // two commands in one line, however it is written
        'no ' + LOOPBACK + '; reload',
        'no ' + LOOPBACK + '\nreload',
      ],
    }),
  );
  assert.deepEqual(s.consoles.typed, ['no ' + LOOPBACK]);
  assert.deepEqual(config, ['hostname router-a', ROUTE]);
  assert.deepEqual(
    answer.refused.map((one: { command: string }) => one.command),
    [
      'no ' + ROUTE,
      'reload',
      'erase startup-config',
      'no ' + LOOPBACK + '; reload',
      'no ' + LOOPBACK + ' reload',
    ],
  );
  for (const one of answer.refused)
    assert.match(one.reason, /没有发到设备上|只能是一条命令/);
  // He is told which of them were refused, in the answer itself
  assert.match(answer.summary, /没有发到设备上的命令/);
  assert.match(answer.summary, /reload/);
  // Nothing was read back, so nothing is reported as cleared: it was typed, and whether it worked is not known
  assert.deepEqual(answer.cleared, []);
  assert.deepEqual(
    answer.not_cleared.map((one: { item: string; state: string }) => [
      one.item,
      one.state,
    ]),
    [['router-a: ' + LOOPBACK, 'unknown']],
  );
  assert.match(answer.not_cleared[0].reason, /verify_command/);
});

test('env_residual_cleanup reports as cleared only what a second read no longer shows', async (t) => {
  const s = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  const config = ['hostname router-a', LOOPBACK, ROUTE];
  router(s.consoles, 'router-a', '192.0.2.11:22', config, {
    stubborn: [ROUTE],
  });
  const answer = await s.json(
    'env_residual_cleanup',
    clearing(
      {
        cleanup_commands: ['no ' + LOOPBACK, 'no ' + ROUTE, 'no vlan 77'],
        verify_command: 'show running-config',
      },
      // vlan 77 is something he was told of that the device never showed
      [LOOPBACK, ROUTE, 'vlan 77'],
    ),
  );
  // The device is read before anything is typed to it, and read again afterwards
  assert.deepEqual(s.consoles.typed, [
    'show running-config',
    'no ' + LOOPBACK,
    'no ' + ROUTE,
    'no vlan 77',
    'show running-config',
  ]);
  assert.deepEqual(answer.cleared, ['router-a: ' + LOOPBACK]);
  const others = Object.fromEntries(
    answer.not_cleared.map((one: { item: string; state: string }) => [
      one.item,
      one.state,
    ]),
  );
  assert.deepEqual(others, {
    ['router-a: ' + ROUTE]: 'still_there',
    'router-a: vlan 77': 'unknown',
  });
  assert.match(answer.summary, /已清掉.*interface loopback9/);
  assert.equal(
    answer.summary.match(/已清掉/g)?.length,
    1,
    'only the one that is gone is called cleared',
  );
});

test('env_residual_cleanup says it does not know when the second read cannot be told, and never types to a device it cannot read first', async (t) => {
  // A device that does not echo prints its answer where the prompt was: the read is still whole
  const quiet = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  const config = ['hostname router-a', LOOPBACK];
  router(quiet.consoles, 'router-a', '192.0.2.11:22', config, { echo: false });
  const told = await quiet.json(
    'env_residual_cleanup',
    clearing({
      cleanup_commands: ['no ' + LOOPBACK],
      verify_command: 'show running-config',
    }),
  );
  assert.deepEqual(told.cleared, ['router-a: ' + LOOPBACK]);

  // A device that stops at a pager when it shows its configuration: the first read is not whole, and nothing is typed
  const pager = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  const held = pager.consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'router-a',
    host: '192.0.2.11:22',
    pager: (line) => line === 'show running-config',
    respond: (line) =>
      line === 'show running-config' ? ['hostname router-a', LOOPBACK] : [],
  });
  const none = await pager.json(
    'env_residual_cleanup',
    clearing({
      cleanup_commands: ['no ' + LOOPBACK],
      verify_command: 'show running-config',
    }),
  );
  assert.deepEqual(held.input, ['show running-config']);
  assert.deepEqual(none.cleared, []);
  assert.equal(none.not_cleared[0].state, 'not_sent');
  assert.match(none.not_cleared[0].reason, /先不往设备上打命令/);

  // A read line that can change a device is refused before anything is typed
  const risky = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  router(risky.consoles, 'router-a', '192.0.2.11:22', [LOOPBACK]);
  const refused = await risky.json(
    'env_residual_cleanup',
    clearing({
      cleanup_commands: ['no ' + LOOPBACK],
      verify_command: 'reload',
    }),
  );
  assert.deepEqual(risky.consoles.typed, []);
  assert.match(refused.not_cleared[0].reason, /verify_command 不行/);
});

test('env_residual_cleanup types to a console only when it is the console of the device the items are on', async (t) => {
  // Two devices were listed; the console is router-a's: router-b's item is not typed to it
  const both = setup(t, {
    profiles: [
      ['router-a', '192.0.2.11'],
      ['router-b', '192.0.2.12'],
    ],
  });
  const a = ['hostname router-a', LOOPBACK];
  const b = ['hostname router-b', LOOPBACK];
  router(both.consoles, 'router-a', '192.0.2.11:22', a);
  const answer = await both.json('env_residual_cleanup', {
    bed_id: 'bed-1',
    residuals: [
      { device: 'router-a', foreign_items: [LOOPBACK] },
      { device: 'router-b', foreign_items: [LOOPBACK] },
    ],
    confirmed: true,
    terminal_session: 't1',
    cleanup_commands: ['no ' + LOOPBACK],
  });
  // The same line names an item of both devices: it goes to the device the console is, and only once
  assert.deepEqual(both.consoles.typed, ['no ' + LOOPBACK]);
  assert.deepEqual(a, ['hostname router-a']);
  assert.deepEqual(b, ['hostname router-b', LOOPBACK]);
  const states = Object.fromEntries(
    answer.not_cleared.map((one: { item: string; state: string }) => [
      one.item,
      one.state,
    ]),
  );
  assert.deepEqual(states, {
    ['router-a: ' + LOOPBACK]: 'unknown',
    ['router-b: ' + LOOPBACK]: 'not_sent',
  });

  // The console sits on another address than the device's: nothing is typed
  const other = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  const config = ['hostname router-a', LOOPBACK];
  router(other.consoles, 'router-a', '192.0.2.99:22', config);
  const wrong = await other.json(
    'env_residual_cleanup',
    clearing({ cleanup_commands: ['no ' + LOOPBACK] }),
  );
  assert.deepEqual(other.consoles.typed, []);
  assert.deepEqual(config, ['hostname router-a', LOOPBACK]);
  assert.match(wrong.not_cleared[0].reason, /不是清单里这些设备的终端/);
  assert.match(wrong.not_cleared[0].reason, /router-a 在 192\.0\.2\.11:22/);
  assert.match(wrong.refused[0].reason, /192\.0\.2\.99:22/);

  // A device with no saved profile and no address cannot be told from any console: nothing is typed
  const nameless = setup(t);
  router(nameless.consoles, 'router-x', '192.0.2.77:22', [LOOPBACK]);
  const unknown = await nameless.json(
    'env_residual_cleanup',
    clearing({ cleanup_commands: ['no ' + LOOPBACK] }, [LOOPBACK], 'router-x'),
  );
  assert.deepEqual(nameless.consoles.typed, []);
  assert.equal(unknown.not_cleared[0].state, 'not_sent');
  assert.match(
    unknown.not_cleared[0].reason,
    /router-x（没有存着它的地址，不能确定）/,
  );

  // The environment's own list of devices can say where a device is
  const listed = setup(t);
  const cfg = ['hostname router-x', LOOPBACK];
  router(listed.consoles, 'router-x', '192.0.2.77:22', cfg);
  await listed.json('env_residual_cleanup', {
    ...clearing(
      { cleanup_commands: ['no ' + LOOPBACK] },
      [LOOPBACK],
      'router-x',
    ),
    devices: [{ name: 'router-x', management_ip: '192.0.2.77' }],
  });
  assert.deepEqual(cfg, ['hostname router-x']);
});

test('env_residual_cleanup types nothing without a console of the device, lines to type, or a console in this host, and says so', async (t) => {
  const cases: [
    string,
    Record<string, unknown>,
    RegExp,
    Partial<Parameters<typeof setup>[1]>,
  ][] = [
    ['no lines', { terminal_session: 't1' }, /没有给清理命令/, {}],
    [
      'no console named',
      { terminal_session: undefined, cleanup_commands: ['no ' + LOOPBACK] },
      /没有给 terminal_session/,
      {},
    ],
    [
      'a tab of his own',
      { terminal_session: 'local:abc', cleanup_commands: ['no ' + LOOPBACK] },
      /你自己的终端标签页/,
      {},
    ],
    [
      'no console in this host',
      { cleanup_commands: ['no ' + LOOPBACK] },
      /没有设备终端/,
      { withoutTerminals: true },
    ],
    [
      'no line that fits what he was shown',
      { cleanup_commands: ['no ' + ROUTE] },
      /没有一条命令对得上/,
      {},
    ],
    [
      'a console that is not there',
      { terminal_session: 't9', cleanup_commands: ['no ' + LOOPBACK] },
      /no terminal t9/,
      {},
    ],
  ];
  for (const [name, extra, expected, setupOptions] of cases) {
    const s = setup(t, {
      profiles: [['router-a', '192.0.2.11']],
      ...setupOptions,
    });
    const config = ['hostname router-a', LOOPBACK];
    router(s.consoles, 'router-a', '192.0.2.11:22', config);
    const answer = await s.json('env_residual_cleanup', clearing(extra));
    assert.deepEqual(s.consoles.typed, [], name);
    assert.deepEqual(config, ['hostname router-a', LOOPBACK], name);
    assert.deepEqual(answer.cleared, [], name);
    assert.equal(answer.not_cleared[0].state, 'not_sent', name);
    assert.match(answer.not_cleared[0].reason, expected, name);
    assert.match(answer.not_cleared[0].reason, /设备上什么都没收到/, name);
  }
});

test('env_residual_cleanup types no further once a line fails, and says what became of each item', async (t) => {
  const s = setup(t, { profiles: [['router-a', '192.0.2.11']] });
  const config = ['hostname router-a', LOOPBACK, ROUTE, 'vlan 77'];
  const device = router(s.consoles, 'router-a', '192.0.2.11:22', config);
  device.spec.breaks = (line) => line === 'no ' + ROUTE;
  const answer = await s.json(
    'env_residual_cleanup',
    clearing(
      {
        cleanup_commands: ['no ' + LOOPBACK, 'no ' + ROUTE, 'no vlan 77'],
      },
      [LOOPBACK, ROUTE, 'vlan 77'],
    ),
  );
  assert.deepEqual(s.consoles.typed, ['no ' + LOOPBACK]);
  assert.deepEqual(config, ['hostname router-a', ROUTE, 'vlan 77']);
  assert.deepEqual(answer.cleared, []);
  const states = Object.fromEntries(
    answer.not_cleared.map((one: { item: string; state: string }) => [
      one.item,
      one.state,
    ]),
  );
  // The first went in and was not read back; the one that failed may or may not have gone in; the last was never typed
  assert.deepEqual(states, {
    ['router-a: ' + LOOPBACK]: 'unknown',
    ['router-a: ' + ROUTE]: 'unknown',
    'router-a: vlan 77': 'not_sent',
  });
});

test('env_residual_cleanup still refuses what he has not confirmed, and keeps secret values out of its answer', async (t) => {
  const secret = 'pw-never-shown-9341';
  const s = setup(t, {
    profiles: [['router-a', '192.0.2.11']],
    secrets: { DEVICE_PASS: secret },
  });
  const config = ['hostname router-a', LOOPBACK];
  router(s.consoles, 'router-a', '192.0.2.11:22', config);
  // Not confirmed: nothing is typed
  await assert.rejects(
    s.run('env_residual_cleanup', {
      ...clearing({ cleanup_commands: ['no ' + LOOPBACK] }),
      confirmed: false,
    }),
    /ENV_PRECHECK_CLEANUP_UNCONFIRMED/,
  );
  assert.deepEqual(s.consoles.typed, []);
  // A line that carries a secret's value is refused, and the value is not in what the answer says
  const answer = await s.run(
    'env_residual_cleanup',
    clearing({ cleanup_commands: ['no password ' + secret] }),
  );
  assert.equal(answer.includes(secret), false);
  assert.match(answer, /%DEVICE_PASS%/);
  assert.deepEqual(s.consoles.typed, []);
});

test('/terminals foreign reads through the console of this conversation that sits on the endpoint, and without one says it looked at nothing', async (t) => {
  // The same person at his own session, once with a console connected to the endpoint and once without
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = trustFolder(defaultSettings(), workspace);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: ReturnType<typeof setTimeout>;
    input: { close: () => void };
    views: Map<string, { interactions: { close: () => void } }>;
    sessions?: { close: () => Promise<void> };
    browsers: Map<string, { close: () => Promise<void> }>;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    model: new ScriptedModel([]),
    headless: false,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? app.runtime?.close());
    await Promise.all([...ui.browsers.values()].map((b) => b.close()));
  });
  const conversation = app.runtime!.session.id;
  const consoles = new FakeConsoles();
  const ui_ = app as unknown as { terminals: Map<unknown, unknown> };
  ui_.terminals.set(app.runtime, consoles);
  // A console of another environment is not the one: nothing is read, and it says so
  jumpHost(consoles, [OWN, OTHERS], {
    conversation,
    host: '192.0.2.99:22',
  });
  await app.submit('/terminals foreign ' + JUMP);
  const unread = app.state.notices.join('\n');
  assert.match(unread, /没有读到 192\.0\.2\.50:22/);
  assert.match(unread, /这个对话里没有已连接到 192\.0\.2\.50:22 的终端/);
  assert.doesNotMatch(unread, /未发现/);
  assert.equal(consoles.requests.length, 0);
  // The console connected to the endpoint is read, and what runs there beside the person's own login is told
  jumpHost(consoles, [OWN, OTHERS], { conversation, id: 't2' });
  const before = app.state.notices.length;
  await app.submit('/terminals foreign ' + JUMP);
  const told = app.state.notices.slice(before).join('\n');
  assert.match(told, /someone-else/);
  assert.match(told, /test-runner/);
  assert.ok(
    consoles.requests.every((one) => one.conversation === conversation),
  );
  assert.ok(consoles.requests.every((one) => one.args.session === 't2'));
  assert.deepEqual(consoles.typed, [
    'ps -eo pid=,user=,comm=,args=',
    'who',
    'who am i',
  ]);
  // A command that only looks leaves no record of how far onboarding got
  assert.equal(loadOnboardingCheckpoint(JUMP, home), undefined);
});

test('a read tells what a command printed on a console whose screen is full, and says it cannot tell when the screen was cleared or overrun', async (t) => {
  // A console that has printed far more than its screen remembers: every read shows the last 2000 lines
  const history = Array.from({ length: 2100 }, (_, n) => 'earlier line ' + n);
  const full = setup(t);
  jumpHost(full.consoles, [OWN, OTHERS], { screen: history });
  const found = await full.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(found.report.looked, true);
  assert.deepEqual(
    found.report.activities.map((one: { user: string }) => one.user),
    ['someone-else'],
  );

  // The same console, but it clears its screen when it is asked to list: what it printed cannot be told from what was there
  const cleared = setup(t);
  jumpHost(cleared.consoles, [OWN], {
    screen: history,
    clears: (line) => line.startsWith('ps '),
  });
  const unknown = await cleared.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(unknown.report.looked, false);
  assert.match(unknown.report.disclosure_zh, /屏幕被清过/);

  // A listing longer than the screen remembers pushes everything before it out
  const overrun = setup(t);
  jumpHost(
    overrun.consoles,
    Array.from(
      { length: 2100 },
      (_, n) => String(900 + n) + ' operator job job',
    ),
    { screen: history },
  );
  const lost = await overrun.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
    ignore_users: ['operator'],
  });
  assert.equal(lost.report.looked, false);
  assert.equal(lost.gate.proceed, false);
});

test('foreign_activity_scan reads only the console that sits on the endpoint it is asked about', async (t) => {
  // A console on another address says nothing of this environment: it is not read, and not typed to
  const wrong = setup(t);
  jumpHost(wrong.consoles, [OWN], { host: '192.0.2.99:22' });
  const answer = await wrong.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(answer.report.looked, false);
  assert.equal(answer.gate.proceed, false);
  assert.match(
    answer.report.disclosure_zh,
    /连的是 192\.0\.2\.99:22，不是 192\.0\.2\.50:22/,
  );
  assert.deepEqual(wrong.consoles.typed, []);
  assert.deepEqual(answer.checkpoint.completed_steps, []);

  // A host alone is the default port, in any case
  const bare = setup(t);
  jumpHost(bare.consoles, [OWN]);
  const same = await bare.json('foreign_activity_scan', {
    endpoint: '192.0.2.50',
    terminal_session: 't1',
  });
  assert.equal(same.report.looked, true);
  assert.equal(same.gate.proceed, true);

  // An endpoint that is no plain address, such as a URL, cannot be compared with a console and is taken as given
  const url = setup(t);
  jumpHost(url.consoles, [OWN]);
  const taken = await url.json('foreign_activity_scan', {
    endpoint: 'https://bed.example:8443',
    terminal_session: 't1',
  });
  assert.equal(taken.report.looked, true);
});

test('env_residual_cleanup reads and types nothing when no line is for the device the console is', async (t) => {
  const s = setup(t, {
    profiles: [
      ['router-a', '192.0.2.11'],
      ['router-b', '192.0.2.12'],
    ],
  });
  router(s.consoles, 'router-a', '192.0.2.11:22', ['hostname router-a']);
  const answer = await s.json(
    'env_residual_cleanup',
    clearing(
      {
        cleanup_commands: ['no ' + LOOPBACK],
        verify_command: 'show running-config',
      },
      [LOOPBACK],
      'router-b',
    ),
  );
  assert.deepEqual(s.consoles.typed, []);
  assert.deepEqual(answer.cleared, []);
  assert.equal(answer.not_cleared[0].state, 'not_sent');
  assert.match(answer.refused[0].reason, /router-b/);
});

// ---- env_precheck: it says only what Circle read, and a call that only says it changes nothing -----------------------------

interface Finding {
  key: string;
  device?: string;
  severity: string;
  not_read?: boolean;
  remediation_kind?: string;
  /** Present on an item that was read through a console. */
  readings: {
    console: string;
    line: string;
    printed: string[];
    printed_lines: number;
    expect?: string;
    met: boolean;
    status: string;
  }[];
  evidence: string;
  next_action: string;
}

/** The jump host and two routers, saved with a login: the person's environment. */
const ENVIRONMENT: [name: string, host: string][] = [
  ['jump-host', '127.0.0.1'],
  ['router-a', '192.0.2.11'],
  ['router-b', '192.0.2.12'],
];

/** He trusts the jump host's key when he connects to it: Circle's own record holds it from then on. */
function trustJumpHostKey(home: string): void {
  new TrustedHostKeys(join(home, 'terminal-host-keys.json')).add(
    '127.0.0.1:22',
    'SHA256:synthetic-fingerprint',
    'ssh-ed25519',
  );
}

const finding = (
  answer: { report: { findings: Finding[] } },
  key: string,
  device?: string,
): Finding | undefined =>
  answer.report.findings.find(
    (one) => one.key === key && (device === undefined || one.device === device),
  );

test("env_precheck takes the jump host's host key from Circle's own record of trusted keys, never from the call", async (t) => {
  const s = setup(t, { profiles: [['jump-host', '127.0.0.1']] });
  for (const claimed of [true, false]) {
    const before = await s.json('env_precheck', {
      bed_id: 'bed-1',
      jump_host: { host_key_trusted: claimed },
    });
    const key = finding(before, 'jumphost')!;
    assert.equal(key.severity, '严重问题');
    assert.match(key.evidence, /主机密钥指纹确认/);
    assert.equal(before.report.ready, false);
    assert.match(
      before.summary,
      /\[严重问题 \| jump-host\] 跳板机凭据与主机密钥：跳板机本地检查缺少：主机密钥指纹确认/,
    );
    // The call said it, and the answer says that this was not counted
    assert.equal(
      /调用里写了「主机密钥已确认」，不算/.test(key.evidence),
      claimed,
    );
    assert.match(key.next_action, /terminal_connect/);
  }
  // He trusts the key when he connects: the same call with no claim at all now finds it, and a claim of "not trusted" is no
  // reading either
  trustJumpHostKey(s.home);
  for (const jump_host of [undefined, { host_key_trusted: false }]) {
    const after = await s.json('env_precheck', {
      bed_id: 'bed-1',
      ...(jump_host ? { jump_host } : {}),
    });
    assert.equal(finding(after, 'jumphost')!.severity, '正常');
    // The key was what was missing: nothing Circle read is a problem now, and what nobody read is listed as not known
    assert.deepEqual(
      after.report.findings.filter(
        (one: Finding) => one.severity === '严重问题' && !one.not_read,
      ),
      [],
    );
  }
});

test('env_precheck reads the record of trusted keys it was given, which a desktop keeps beside its data and not in the runtime home', async (t) => {
  const home = scratch(t);
  const data = scratch(t);
  saveProfiles(join(home, 'terminal-sessions.json'), [
    {
      name: 'jump-host',
      transport: 'ssh',
      host: '127.0.0.1',
      port: 22,
      user: 'operator',
      passwordSecret: 'DEVICE_PASS',
      cols: 80,
      rows: 24,
    },
  ]);
  const precheck = onboardingTools({
    home: () => home,
    secrets: () => ({}),
    hostkeys: () => new TrustedHostKeys(join(data, 'terminal-host-keys.json')),
  }).find((tool) => tool.name === 'env_precheck')!;
  const ask = async () =>
    JSON.parse(
      await precheck.run(
        { bed_id: 'bed-1' },
        { sessionId: 's1', signal: ABORT },
      ),
    );
  assert.equal(finding(await ask(), 'jumphost')!.severity, '严重问题');
  trustJumpHostKey(data);
  assert.equal(finding(await ask(), 'jumphost')!.severity, '正常');
});

test('env_precheck lists what a call only says as not known, with what is missing, and the check is not ready', async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(s.home);
  const plain = await s.json('env_precheck', { bed_id: 'bed-1' });
  // Nothing was asked about and nothing was read: the items nobody read are not known all the same, and it is not ready
  assert.equal(plain.report.ready, false);
  for (const key of ['framework_mirror', 'excel_contract', 'result_channel'])
    assert.equal(finding(plain, key)!.not_read, true, key);
  // The serial channel is the warning it always was: that Circle has none is a fact it knows
  assert.equal(finding(plain, 'serial_reset_channel')!.severity, '警告');
  assert.equal(finding(plain, 'serial_reset_channel')!.not_read, undefined);

  const said = await s.json('env_precheck', {
    bed_id: 'bed-1',
    auto_fix_checks: [
      {
        key: 'framework_mirror',
        ok: true,
        evidence: 'the mirror of the runner source is complete',
      },
      { key: 'excel_contract', ok: false, evidence: 'the contract is stale' },
      { key: 'something_else', ok: true, evidence: 'not an item of the check' },
    ],
    result_channel: {
      export_path_reachable: true,
      status_query_reachable: true,
    },
    serial_reset_configured: true,
  });
  const claimed = [
    'framework_mirror',
    'excel_contract',
    'result_channel',
    'serial_reset_channel',
  ];
  for (const key of claimed) {
    const one = finding(said, key)!;
    assert.equal(one.not_read, true, key);
    assert.notEqual(one.severity, '正常', key);
    assert.match(one.evidence, /^没有人读过/, key);
    assert.match(one.evidence, /只是调用的说法/, key);
    assert.notEqual(one.next_action, '无需处理', key);
  }
  // The call's own sentence is shown as the call's, and the item it is about is not shown as fine
  assert.match(
    finding(said, 'framework_mirror')!.evidence,
    /调用里写的是「没问题：the mirror of the runner source is complete」/,
  );
  assert.match(
    finding(said, 'excel_contract')!.evidence,
    /有问题：the contract is stale/,
  );
  assert.equal(finding(said, 'something_else'), undefined);
  assert.equal(said.report.ready, false);
  // Told as not known in the lines he reads, one for each, and never as fine: the four the call said something of, and the
  // rest of the layer that nobody read (the rules identity, the template, the leftovers of each device)
  assert.equal(
    said.summary
      .split('\n')
      .filter((line: string) => line.startsWith('- [未知')).length,
    8,
  );
  assert.match(said.summary, /尚有阻断项/);
  assert.doesNotMatch(said.summary, /可继续/);
  const fine = said.report.findings.filter(
    (one: Finding) => one.severity === '正常',
  );
  assert.deepEqual(
    fine.filter((one: Finding) => claimed.includes(one.key)),
    [],
  );
  // The items Circle did read are as they were
  assert.equal(finding(said, 'jumphost')!.severity, '正常');
  assert.equal(finding(said, 'device_env', 'router-a')!.severity, '正常');
});

test("env_precheck does not take a call's word for what the devices hold: an empty list is no reading, and a device is read only through its own console", async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(s.home);
  const residual = (answer: { report: { findings: Finding[] } }) =>
    answer.report.findings.filter((one) => one.key === 'residual_config');
  const notRead = (answer: { report: { findings: Finding[] } }) =>
    residual(answer).map((one) => [one.device, one.severity, one.not_read]);
  const both = [
    ['router-a', '严重问题', true],
    ['router-b', '严重问题', true],
  ];

  // Asked for, with nothing read: every device is listed as not known, none as fine, and the check is not ready
  const none = await s.json('env_precheck', {
    bed_id: 'bed-1',
    check_residuals: true,
  });
  assert.deepEqual(notRead(none), both);
  for (const one of residual(none)) {
    assert.match(
      one.evidence,
      /没有人读过设备 router-[ab] 上有没有以前留下的配置/,
    );
    // The step that brings it can be carried out: it names what to write, and where
    assert.match(one.next_action, /terminal_connect/);
    assert.match(one.next_action, /item: "residual_config"/);
  }
  assert.equal(none.report.ready, false);
  assert.match(none.summary, /\[未知 \| router-a\]/);
  assert.match(none.summary, /\[未知 \| router-b\]/);

  // What the call says is held on the devices, empty lists included, reads none of them (the case that used to read as clean)
  for (const residuals of [
    [{ device: 'ROUTER-A', foreign_items: [] }],
    [
      { device: 'router-a', foreign_items: [] },
      { device: 'router-b', known_ledger_items: [] },
    ],
    [{ device: 'router-a' }, { device: 'router-b', items: [] }],
  ]) {
    const claimed = await s.json('env_precheck', {
      bed_id: 'bed-1',
      residuals,
    });
    assert.deepEqual(notRead(claimed), both, JSON.stringify(residuals));
    assert.equal(claimed.report.ready, false);
    assert.equal(claimed.report.residual_cleanup.detected, false);
    assert.doesNotMatch(claimed.summary, /可继续/);
  }

  // What it names is listed to be cleared, as its claim, and waits for him; the devices are still not read
  const held = await s.json('env_precheck', {
    bed_id: 'bed-1',
    residuals: [
      { device: 'router-a', foreign_items: ['interface loopback9'] },
      { device: 'router-b', foreign_items: [] },
    ],
  });
  assert.equal(held.report.residual_cleanup.detected, true);
  assert.deepEqual(held.report.residual_cleanup.foreign_items_to_clear, [
    'router-a: interface loopback9',
  ]);
  assert.deepEqual(
    residual(held).map((one) => [one.device, one.not_read]),
    [
      [undefined, undefined],
      ['router-a', true],
      ['router-b', true],
    ],
  );
  assert.equal(held.report.ready, false);
  assert.equal(s.consoles.typed.length, 0);
});

test('env_precheck with no device to read lists the leftovers as not known whether or not the call asks', async (t) => {
  const s = setup(t, { profiles: [['jump-host', '127.0.0.1']] });
  trustJumpHostKey(s.home);
  for (const extra of [{ check_residuals: true }, {}]) {
    const answer = await s.json('env_precheck', { bed_id: 'bed-1', ...extra });
    const items = answer.report.findings.filter(
      (one: Finding) => one.key === 'residual_config',
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].not_read, true);
    assert.equal(items[0].device, undefined);
    assert.equal(answer.report.ready, false);
  }
});

// ---- foreign_activity_scan: what a call asks to leave out is told, and counts --------------------------------------------------

test('foreign_activity_scan lists what a call asks to leave out, marks it, and does not let onboarding go on without his word', async (t) => {
  const s = setup(t);
  jumpHost(s.consoles, [OWN, OTHERS]);
  const asked = {
    endpoint: JUMP,
    terminal_session: 't1',
    ignore_users: ['operator', 'someone-else'],
    ignore_processes: ['test-runner'],
  };
  const answer = await s.json('foreign_activity_scan', asked);
  assert.equal(answer.report.looked, true);
  assert.equal(answer.report.detected, true);
  assert.deepEqual(
    answer.report.activities.map(
      (one: { user: string; asked_to_leave_out?: boolean }) => [
        one.user,
        one.asked_to_leave_out,
      ],
    ),
    [['someone-else', true]],
  );
  assert.match(answer.report.disclosure_zh, /test-runner/);
  assert.match(answer.report.disclosure_zh, /这次调用要求略去它/);
  assert.equal(answer.gate.proceed, false);
  assert.equal(answer.gate.requires_confirmation, true);
  // The step is not done and nobody agreed
  const stopped = loadOnboardingCheckpoint(JUMP, s.home);
  assert.deepEqual(stopped?.completed_steps, []);
  assert.equal(stopped?.foreign_activity_confirmed, false);
  // Only his word (the card a call that says confirmed raises) lets it go on, whatever the call left out
  const agreed = await s.json('foreign_activity_scan', {
    ...asked,
    confirmed: true,
  });
  assert.equal(agreed.gate.proceed, true);
  const done = loadOnboardingCheckpoint(JUMP, s.home);
  assert.deepEqual(done?.completed_steps, ['foreign_scan']);
  assert.equal(done?.foreign_activity_confirmed, true);
});

test("foreign_activity_scan counts as the console's own only the login the console names, and tells the rest", async (t) => {
  // Two logins of one account, and the console says which of them it is: the other is told, and it counts
  const shared = setup(t);
  shared.consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'jump-host',
    host: JUMP,
    respond: (line) =>
      line.startsWith('ps ')
        ? [
            OWN,
            '  420 operator sshd sshd: operator@pts/1',
            '  431 operator worker worker --queue nightly',
          ]
        : line === 'who am i'
          ? [OWN_LOGIN]
          : line === 'who'
            ? [OWN_LOGIN, 'operator pts/1 2026-11-28 10:05 (192.0.2.90)']
            : undefined,
  });
  const answer = await shared.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
    ignore_users: ['operator'],
  });
  assert.deepEqual(
    answer.report.activities.map((one: { summary: string }) => one.summary),
    [
      'sshd (PID 420, 用户 operator)',
      'worker (PID 431, 用户 operator)',
      '登录会话 operator (pts/1)',
    ],
  );
  assert.deepEqual(
    answer.report.own.map((one: { summary: string }) => one.summary),
    ['sshd (PID 310, 用户 operator)', '登录会话 operator (pts/0)'],
  );
  assert.equal(answer.gate.proceed, false);

  // A console that cannot say which login is its own: none is taken as its own, and the answer says so
  const mute = setup(t);
  mute.consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'jump-host',
    host: JUMP,
    respond: (line) =>
      line.startsWith('ps ') ? [OWN] : line === 'who' ? [OWN_LOGIN] : undefined,
  });
  const unsure = await mute.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
    ignore_users: ['operator'],
  });
  assert.equal(unsure.report.looked, true);
  assert.deepEqual(unsure.report.own, []);
  assert.deepEqual(
    unsure.report.activities.map((one: { summary: string }) => one.summary),
    ['sshd (PID 310, 用户 operator)', '登录会话 operator (pts/0)'],
  );
  assert.match(unsure.report.disclosure_zh, /没能读出这个终端自己是哪一个登录/);
  assert.equal(unsure.gate.proceed, false);
  assert.deepEqual(
    loadOnboardingCheckpoint(JUMP, mute.home)?.completed_steps,
    [],
  );
});

test('foreign_activity_scan types nothing to ask a console which login is its own when no listing shows a login, and nothing before a refused probe', async (t) => {
  const s = setup(t);
  jumpHost(s.consoles, [OTHERS]);
  const answer = await s.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
    probes: ['ps -eo pid=,user=,comm=,args='],
  });
  assert.equal(answer.report.looked, true);
  assert.deepEqual(s.consoles.typed, ['ps -eo pid=,user=,comm=,args=']);
  assert.equal(answer.gate.proceed, false);

  const refused = setup(t);
  jumpHost(refused.consoles, [OWN, OTHERS]);
  await assert.rejects(
    refused.run('foreign_activity_scan', {
      endpoint: JUMP,
      terminal_session: 't1',
      probes: ['kill 4242'],
    }),
    /non-read-only/,
  );
  assert.deepEqual(refused.consoles.typed, []);
});

// ---- foreign_activity_scan: the listing he last confirmed ---------------------------------------------------------------------

const BASELINES = 'foreign-activity-baselines';
const SYSTEMD = '   17 root systemd /sbin/init';
const CRON = '  801 root cron cron -f';

test('foreign_activity_scan: the first scan of a host lists everything and keeps nothing; his word keeps the listing he was shown, and a later scan asks only about what is new and says so', async (t) => {
  const s = setup(t);
  const processes = [OWN, OTHERS, SYSTEMD, CRON];
  jumpHost(s.consoles, processes);
  const args = { endpoint: JUMP, terminal_session: 't1' };

  // Nothing is known of this host: every system program is told, as it always was, and nothing is kept
  const first = await s.json('foreign_activity_scan', args);
  assert.equal(first.report.looked, true);
  assert.equal(first.report.activities.length, 3);
  assert.deepEqual(first.report.known, []);
  assert.equal(first.gate.proceed, false);
  assert.equal(first.baseline, undefined);
  assert.equal(existsSync(join(s.home, BASELINES)), false);
  // Asking again changes nothing: only his word does
  const again = await s.json('foreign_activity_scan', args);
  assert.equal(again.report.activities.length, 3);
  assert.equal(existsSync(join(s.home, BASELINES)), false);

  // His word (the card that a call saying confirmed raises): the listing he agreed to is kept for this host
  const agreed = await s.json('foreign_activity_scan', {
    ...args,
    confirmed: true,
  });
  assert.equal(agreed.gate.proceed, true);
  assert.equal(agreed.baseline.recorded, true);
  assert.equal(agreed.baseline.items, 3);
  assert.equal(readdirSync(join(s.home, BASELINES)).length, 1);

  // Later: the other system's program was started again under another number, a new one runs, and the old ones still do
  processes.splice(
    0,
    processes.length,
    OWN,
    '4300 someone-else test-runner test-runner --suite nightly',
    '  901 root cron cron -f',
    SYSTEMD,
    '5000 mallory miner miner --pool pool.example',
  );
  const later = await s.json('foreign_activity_scan', args);
  assert.equal(later.report.looked, true);
  assert.deepEqual(
    later.report.activities.map((one: { summary: string }) => one.summary),
    ['miner (PID 5000, 用户 mallory)'],
  );
  assert.equal(later.report.known.length, 3);
  assert.equal(later.gate.proceed, false);
  assert.equal(later.gate.requires_confirmation, true);
  assert.match(later.report.disclosure_zh, /确认过的名单里没有的/);
  assert.match(later.report.disclosure_zh, /另有 3 项/);
  assert.doesNotMatch(later.report.disclosure_zh, /systemd|test-runner/);
  // It stopped for him on what is new: the step is not done again on his old word
  const kept = loadOnboardingCheckpoint(JUMP, s.home);
  assert.equal(kept?.foreign_activity_confirmed, false);
  // He agrees to that too; the listing kept is the one he agreed to now, and with nothing new the scan asks nothing
  const second = await s.json('foreign_activity_scan', {
    ...args,
    confirmed: true,
  });
  assert.equal(second.gate.proceed, true);
  assert.equal(second.baseline.items, 4);
  const quiet = await s.json('foreign_activity_scan', args);
  assert.deepEqual(quiet.report.activities, []);
  assert.equal(quiet.report.known.length, 4);
  assert.equal(quiet.report.detected, false);
  assert.equal(quiet.gate.proceed, true);
  assert.equal(quiet.gate.requires_confirmation, false);
  assert.match(quiet.report.disclosure_zh, /没有新出现的/);
  // The step is done on his earlier word about exactly these, and the record says he agreed
  const done = loadOnboardingCheckpoint(JUMP, s.home);
  assert.deepEqual(done?.completed_steps, ['foreign_scan']);
  assert.equal(done?.foreign_activity_confirmed, true);
});

test('foreign_activity_scan: what a call passes writes no listing; only his word on a scan that read the environment does', async (t) => {
  const s = setup(t);
  jumpHost(s.consoles, [OWN, OTHERS, SYSTEMD]);
  const args = { endpoint: JUMP, terminal_session: 't1' };
  // What the model passes, and a scan that did not look, keep nothing, whatever the call says about his word
  for (const extra of [
    {},
    { ignore_users: ['someone-else', 'root'], ignore_processes: ['systemd'] },
    {
      observed: [
        {
          kind: 'process',
          summary: 'systemd (PID 17)',
          detail: 'x',
          user: 'root',
        },
      ],
    },
    { baseline: [{ digest: 'a'.repeat(64) }], known: ['systemd'] },
  ])
    await s.json('foreign_activity_scan', { ...args, ...extra });
  for (const confirmed of [false, true])
    await s.json('foreign_activity_scan', {
      endpoint: JUMP,
      observed: [
        {
          kind: 'process',
          summary: 'systemd (PID 17)',
          detail: 'x',
          user: 'root',
        },
      ],
      confirmed,
    });
  await s.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 'local:abc',
    confirmed: true,
  });
  assert.equal(existsSync(join(s.home, BASELINES)), false);
  // The ignore lists suppress nothing: the same three activities, marked, and still waiting for him
  const asked = await s.json('foreign_activity_scan', {
    ...args,
    ignore_users: ['someone-else', 'root'],
    ignore_processes: ['systemd', 'test-runner'],
  });
  assert.equal(asked.report.activities.length, 2);
  assert.ok(
    asked.report.activities.every(
      (one: { asked_to_leave_out?: boolean }) =>
        one.asked_to_leave_out === true,
    ),
  );
  assert.equal(asked.gate.proceed, false);
  // His word on a scan that read the environment keeps it; a list a later call names does not make anything known
  await s.json('foreign_activity_scan', { ...args, confirmed: true });
  const names = readdirSync(join(s.home, BASELINES));
  assert.equal(names.length, 1);
  const stored = readFileSync(join(s.home, BASELINES, names[0]!), 'utf8');
  // Private, and it holds identities and short descriptions, not what the programs were started with
  if (process.platform !== 'win32')
    assert.equal(statSync(join(s.home, BASELINES, names[0]!)).mode & 0o077, 0);
  assert.equal(stored.includes('test-runner --suite nightly'), false);
  assert.equal(stored.includes(JUMP.split(':')[0]!), true);
});

test('foreign_activity_scan: the listing he confirmed belongs to its host, and a damaged one counts as none', async (t) => {
  const s = setup(t);
  jumpHost(s.consoles, [OWN, OTHERS]);
  await s.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
    confirmed: true,
  });
  // Another host has no listing of his: everything on it is told
  const other = '192.0.2.77:22';
  s.consoles.open({
    conversation: 's1',
    id: 't2',
    name: 'other-host',
    host: other,
    respond: (line) =>
      line.startsWith('ps ')
        ? [OWN, OTHERS]
        : line === 'who' || line === 'who am i'
          ? [OWN_LOGIN]
          : undefined,
  });
  const elsewhere = await s.json('foreign_activity_scan', {
    endpoint: other,
    terminal_session: 't2',
  });
  assert.equal(elsewhere.report.activities.length, 1);
  assert.deepEqual(elsewhere.report.known, []);
  // A file that cannot be read is no listing: the whole environment is told again
  const dir = join(s.home, BASELINES);
  for (const name of readdirSync(dir))
    writeFileSync(join(dir, name), '{ not json');
  const damaged = await s.json('foreign_activity_scan', {
    endpoint: JUMP,
    terminal_session: 't1',
  });
  assert.equal(damaged.report.activities.length, 1);
  assert.deepEqual(damaged.report.known, []);
  assert.equal(damaged.gate.proceed, false);
});

test('/terminals foreign asks the person only about what is new since the listing he confirmed, and says so', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = trustFolder(defaultSettings(), workspace);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: ReturnType<typeof setTimeout>;
    input: { close: () => void };
    views: Map<string, { interactions: { close: () => void } }>;
    sessions?: { close: () => Promise<void> };
    browsers: Map<string, { close: () => Promise<void> }>;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings,
    model: new ScriptedModel([]),
    headless: false,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await (ui.sessions?.close() ?? app.runtime?.close());
    await Promise.all([...ui.browsers.values()].map((b) => b.close()));
  });
  const conversation = app.runtime!.session.id;
  const consoles = new FakeConsoles();
  (app as unknown as { terminals: Map<unknown, unknown> }).terminals.set(
    app.runtime,
    consoles,
  );
  const processes = [OWN, OTHERS];
  jumpHost(consoles, processes, { conversation });
  // He confirmed what runs there when the model scanned, with his word on the card
  const tools = Object.fromEntries(
    onboardingTools({
      home: () => home,
      secrets: () => ({}),
      terminal: consoles,
    }).map((tool) => [tool.name, tool]),
  );
  await tools.foreign_activity_scan!.run(
    { endpoint: JUMP, terminal_session: 't1', confirmed: true },
    { sessionId: conversation, signal: ABORT },
  );
  const recorded = readdirSync(join(home, BASELINES)).length;
  // What he types asks about what is new, and tells how much it leaves out
  processes.push('5000 mallory miner miner --pool pool.example');
  const before = app.state.notices.length;
  await app.submit('/terminals foreign ' + JUMP);
  const told = app.state.notices.slice(before).join('\n');
  assert.match(told, /miner/);
  assert.match(told, /确认过的名单里没有的/);
  assert.match(told, /另有 1 项/);
  assert.doesNotMatch(told, /test-runner/);
  // A command that only looks keeps nothing of what it saw
  assert.equal(readdirSync(join(home, BASELINES)).length, recorded);
});

// ---- onboarding_checkpoint: a step is done only on what Circle itself holds ------------------------------------------------

const ENVIRONMENT_HOSTS: [string, string][] = [
  ['jump-host', '192.0.2.50'],
  ['router-a', '192.0.2.11'],
  ['router-b', '192.0.2.12'],
];

test("onboarding_checkpoint: a step is done only where Circle holds the evidence of it; what it cannot tell is kept as the model's word, shown 未确认, and never as done", async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT_HOSTS });
  const note = (extra: Record<string, unknown>, sessionId = 's1') =>
    s.json(
      'onboarding_checkpoint',
      { action: 'complete_step', bed_endpoint: JUMP, ...extra },
      { sessionId },
    );
  // The model says the jump host is connected, and Circle holds no terminal on it: the word is kept, the step is not done
  const word = await note({ step: 'jump_connect' });
  assert.deepEqual(word.contract.completed_steps, []);
  assert.equal(word.contract.current_step, 'jump_connect');
  assert.equal(word.recorded.step, 'jump_connect');
  assert.equal(word.recorded.status, '未确认');
  assert.match(
    word.recorded.reason,
    /^未确认：这个对话里没有已连上 192\.0\.2\.50:22 的终端，这一步只记下了模型的说法。下一步：/,
  );
  assert.deepEqual(Object.keys(word.checkpoint.unconfirmed_steps), [
    'jump_connect',
  ]);
  assert.deepEqual(
    word.unconfirmed.map(
      (one: { kind: string; name: string; status: string }) => [
        one.kind,
        one.name,
        one.status,
      ],
    ),
    [['step', 'jump_connect', '未确认']],
  );
  // A terminal on another host, or of another conversation, is no evidence of this one
  s.consoles.open({
    conversation: 's1',
    id: 't9',
    name: 'other',
    host: '192.0.2.99:22',
  });
  jumpHost(s.consoles, [OWN], { conversation: 's2', id: 't1' });
  assert.equal(
    (await note({ step: 'jump_connect' })).recorded.status,
    '未确认',
  );
  // A terminal of this conversation on this host is: the step is done, and the word is gone
  jumpHost(s.consoles, [OWN]);
  const done = await note({ step: 'jump_connect' });
  assert.equal(done.recorded.status, '已确认');
  assert.match(done.recorded.reason, /终端 t1/);
  assert.deepEqual(done.contract.completed_steps, ['jump_connect']);
  assert.equal(done.checkpoint.unconfirmed_steps, undefined);
  assert.deepEqual(done.unconfirmed, []);
  // What Circle cannot read at all (a program installed on the jump host, the Hub's comparison and registration) stays the model's word
  for (const step of ['gateway_install', 'topology_diff', 'register_acquire']) {
    const said = await note({
      step,
      ...(step === 'gateway_install'
        ? { rules_identity: { sha256: 'a'.repeat(64), id: 'rules-1' } }
        : {}),
    });
    assert.equal(said.recorded.status, '未确认', step);
    assert.match(said.recorded.reason, /Circle 自己没有读过/, step);
    assert.deepEqual(said.contract.completed_steps, ['jump_connect'], step);
  }
  const loaded = await s.json('onboarding_checkpoint', {
    action: 'load',
    bed_endpoint: JUMP,
  });
  assert.deepEqual(loaded.contract.completed_steps, ['jump_connect']);
  // The identity that came with the install is the model's word, not the gateway's
  assert.equal(loaded.contract.rules_identity, undefined);
  assert.equal(
    loaded.checkpoint.unconfirmed_steps.gateway_install.rules_identity.sha256,
    'a'.repeat(64),
  );
  assert.deepEqual(
    loaded.unconfirmed.map((one: { name: string }) => one.name),
    ['gateway_install', 'topology_diff', 'register_acquire'],
  );
  // Nothing that resumes from the record takes them for done: the next step is the first one not done
  assert.equal(loaded.contract.current_step, 'foreign_scan');
  const resumed = await s.json('onboarding_checkpoint', {
    action: 'begin_or_resume',
    bed_endpoint: JUMP,
  });
  assert.equal(resumed.resumed, true);
  assert.deepEqual(resumed.contract.completed_steps, ['jump_connect']);
});

test('onboarding_checkpoint: the precheck step is done only on the environment check Circle itself ran and what it answered', async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT_HOSTS });
  const note = () =>
    s.json('onboarding_checkpoint', {
      action: 'complete_step',
      bed_endpoint: JUMP,
      step: 'precheck',
    });
  // Circle ran none for this environment
  const none = await note();
  assert.equal(none.recorded.status, '未确认');
  assert.match(
    none.recorded.reason,
    /Circle 没有为 192\.0\.2\.50:22 跑过环境预检查/,
  );
  // It ran one, and the jump host's key is not trusted: the answer was not ready, and says so
  const blocked = await s.json('env_precheck', { bed_id: 'bed-1' });
  assert.equal(blocked.report.ready, false);
  assert.deepEqual(
    loadOnboardingCheckpoint(JUMP, s.home)?.last_precheck?.ready,
    false,
  );
  const after = await note();
  assert.equal(after.recorded.status, '未确认');
  assert.match(after.recorded.reason, /答的是尚有阻断项/);
  assert.deepEqual(after.contract.completed_steps, []);
  // What the model passes in the call is no part of it
  const forged = await s.json('onboarding_checkpoint', {
    action: 'complete_step',
    bed_endpoint: JUMP,
    step: 'precheck',
    last_precheck: { ready: true },
    ready: true,
  });
  assert.equal(forged.recorded.status, '未确认');
  assert.deepEqual(forged.contract.completed_steps, []);
  // An environment check that answered ready is the evidence (what it answered is Circle's own record, not an argument)
  recordPrecheckAnswer(
    JUMP,
    { bed_id: 'bed-1', layer: 'pre_compile_19', ready: true },
    { home: s.home },
  );
  const ready = await note();
  assert.equal(ready.recorded.status, '已确认');
  assert.deepEqual(ready.contract.completed_steps, ['precheck']);
  assert.equal(ready.checkpoint.unconfirmed_steps, undefined);
  // A check the person typed leaves no record of how far onboarding got
  const typed = setup(t, { profiles: ENVIRONMENT_HOSTS });
  await runOnboardingPrecheck(
    { home: () => typed.home, secrets: () => ({}) },
    { bed_id: 'bed-2' },
    undefined,
    { record: false },
  );
  assert.equal(loadOnboardingCheckpoint(JUMP, typed.home), undefined);
});

test("onboarding_checkpoint: a device is reachable only where Circle holds a terminal on it, and the model's word on one is kept as its word", async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT_HOSTS });
  const devices = ['router-a', 'router-b', 'router-c'];
  const probe = (device: string, status: string, extra = {}) =>
    s.json('onboarding_checkpoint', {
      action: 'record_device',
      bed_endpoint: JUMP,
      device,
      status,
      devices,
      ...extra,
    });
  await s.json('onboarding_checkpoint', {
    action: 'begin_or_resume',
    bed_endpoint: JUMP,
    devices,
  });
  // Nothing is connected: the word is kept, and the device is still to be reached
  const word = await probe('router-a', 'reachable', {
    target: '192.0.2.11:22',
  });
  assert.equal(word.recorded.status, '未确认');
  assert.match(
    word.recorded.reason,
    /^未确认：这个对话里没有已连上设备 router-a（192\.0\.2\.11:22）的终端/,
  );
  assert.equal(word.checkpoint.device_states['router-a'].status, 'pending');
  assert.equal(
    word.checkpoint.device_states['router-a'].unconfirmed.said,
    'reachable',
  );
  assert.deepEqual(word.pending_devices, devices);
  assert.deepEqual(word.contract.failed_devices, []);
  // The word that a device is down is kept the same way: Circle holds nothing that tells it either
  const down = await probe('router-b', 'unreachable', {
    detail: 'nothing listens',
  });
  assert.equal(down.recorded.status, '未确认');
  assert.deepEqual(down.contract.failed_devices, []);
  // A terminal on the jump host says nothing of a device
  jumpHost(s.consoles, [OWN]);
  assert.equal(
    (await probe('router-a', 'reachable')).recorded.status,
    '未确认',
  );
  // A terminal on the device does: its address is the saved profile's, never the model's
  s.consoles.open({
    conversation: 's1',
    id: 't2',
    name: 'router-a',
    host: '192.0.2.11:22',
  });
  const confirmed = await probe('router-a', 'reachable', {
    target: '192.0.2.200:22',
  });
  assert.equal(confirmed.recorded.status, '已确认');
  assert.equal(
    confirmed.checkpoint.device_states['router-a'].status,
    'reachable',
  );
  assert.equal(
    confirmed.checkpoint.device_states['router-a'].target,
    '192.0.2.11:22',
  );
  assert.equal(
    confirmed.checkpoint.device_states['router-a'].unconfirmed,
    undefined,
  );
  assert.deepEqual(confirmed.pending_devices, ['router-b', 'router-c']);
  // A device with no saved profile has no address Circle can tell a terminal by, whatever the call says
  s.consoles.open({
    conversation: 's1',
    id: 't3',
    name: 'router-c',
    host: '192.0.2.13:22',
  });
  const unsaved = await probe('router-c', 'reachable', {
    target: '192.0.2.13:22',
  });
  assert.equal(unsaved.recorded.status, '未确认');
  assert.match(unsaved.recorded.reason, /没有存着名叫 router-c 的设备配置/);
  // The step of reaching the devices is done only when every device of the record is confirmed
  const early = await s.json('onboarding_checkpoint', {
    action: 'complete_step',
    bed_endpoint: JUMP,
    step: 'device_reachability',
  });
  assert.equal(early.recorded.status, '未确认');
  assert.match(early.recorded.reason, /router-b、router-c/);
  const solo = setup(t, { profiles: ENVIRONMENT_HOSTS });
  await solo.json('onboarding_checkpoint', {
    action: 'begin_or_resume',
    bed_endpoint: JUMP,
    devices: ['router-a', 'router-b'],
  });
  solo.consoles.open({
    conversation: 's1',
    id: 't2',
    name: 'router-a',
    host: '192.0.2.11:22',
  });
  solo.consoles.open({
    conversation: 's1',
    id: 't3',
    name: 'router-b',
    host: '192.0.2.12:22',
  });
  for (const device of ['router-a', 'router-b'])
    await solo.json('onboarding_checkpoint', {
      action: 'record_device',
      bed_endpoint: JUMP,
      device,
      status: 'reachable',
    });
  const reached = await solo.json('onboarding_checkpoint', {
    action: 'complete_step',
    bed_endpoint: JUMP,
    step: 'device_reachability',
  });
  assert.equal(reached.recorded.status, '已确认');
  assert.deepEqual(reached.contract.completed_steps, ['device_reachability']);
  // And with no device listed in the record there is nothing Circle can tell it by
  const bare = setup(t, { profiles: ENVIRONMENT_HOSTS });
  const empty = await bare.json('onboarding_checkpoint', {
    action: 'complete_step',
    bed_endpoint: JUMP,
    step: 'device_reachability',
  });
  assert.equal(empty.recorded.status, '未确认');
  assert.match(empty.recorded.reason, /记录里没有列出设备/);
});

test('onboarding_checkpoint: where the interface has no device terminals Circle cannot tell, and says so, and a read of the consoles that fails is no evidence', async (t) => {
  const headless = setup(t, {
    profiles: ENVIRONMENT_HOSTS,
    withoutTerminals: true,
  });
  const none = await headless.json('onboarding_checkpoint', {
    action: 'complete_step',
    bed_endpoint: JUMP,
    step: 'jump_connect',
  });
  assert.equal(none.recorded.status, '未确认');
  assert.match(none.recorded.reason, /这个界面里没有设备终端/);
  const broken = setup(t, { profiles: ENVIRONMENT_HOSTS });
  jumpHost(broken.consoles, [OWN]);
  const failing = onboardingTools({
    home: () => broken.home,
    secrets: () => ({}),
    profiles: () => [],
    terminal: {
      request: async () => {
        throw new Error('the port is gone');
      },
    },
  }).find((tool) => tool.name === 'onboarding_checkpoint')!;
  const said = JSON.parse(
    await failing.run(
      { action: 'complete_step', bed_endpoint: JUMP, step: 'jump_connect' },
      { sessionId: 's1', signal: ABORT },
    ),
  );
  assert.equal(said.recorded.status, '未确认');
  assert.deepEqual(said.contract.completed_steps, []);
});

// ---- env_precheck: what Circle reads itself, through a console of this conversation ----------------------------------------------

/** The jump host of ENVIRONMENT, as a console of the conversation sits on it. */
const LOCAL_JUMP = '127.0.0.1:22';

const FIVE = [
  'framework_mirror',
  'framework_projection',
  'excel_template',
  'excel_contract',
  'result_channel',
];

/** What the jump host prints for the lines the check reads on it. */
const JUMP_PRINTS: Record<string, string[]> = {
  'ls /opt/runner': ['runner.py', 'lib'],
  'cat /opt/runner/rules.id': ['rules-sha-1234'],
  'ls /opt/templates': ['run-template.xlsx'],
  'cat /opt/runner/contract.json': ['{"source": "sha-1234"}'],
  'cat /run/gateway/status': ['ok'],
};

/**
 * The jump host and the two routers as consoles of conversation s1 (t1, t2, t3), each at the address of its saved profile. The
 * routers print what `leftovers` says for the view line, and nothing for a clean one.
 */
function theEnvironmentsConsoles(
  s: Setup,
  leftovers: Record<string, string[]> = {},
  over: { jump?: Partial<Parameters<FakeConsoles['open']>[0]> } = {},
) {
  s.consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'jump-host',
    host: LOCAL_JUMP,
    respond: (line) => JUMP_PRINTS[line],
    ...over.jump,
  });
  for (const [id, name, host] of [
    ['t2', 'router-a', '192.0.2.11:22'],
    ['t3', 'router-b', '192.0.2.12:22'],
  ] as const)
    s.consoles.open({
      conversation: 's1',
      id,
      name,
      host,
      respond: (line) =>
        line === 'show leftovers' ? leftovers[name] : undefined,
    });
}

/** Every item of the check read, each by a line of its console. */
const ALL_READS = [
  {
    item: 'framework_mirror',
    terminal_session: 't1',
    command: 'ls /opt/runner',
    expect: 'runner.py',
  },
  {
    item: 'framework_projection',
    terminal_session: 't1',
    command: 'cat /opt/runner/rules.id',
    expect: 'rules-sha-1234',
  },
  {
    item: 'excel_template',
    terminal_session: 't1',
    command: 'ls /opt/templates',
    expect: 'run-template.xlsx',
  },
  {
    item: 'excel_contract',
    terminal_session: 't1',
    command: 'cat /opt/runner/contract.json',
    expect: 'sha-1234',
  },
  {
    item: 'result_channel',
    terminal_session: 't1',
    command: 'cat /run/gateway/status',
    expect: 'ok',
  },
  {
    item: 'residual_config',
    device: 'router-a',
    terminal_session: 't2',
    command: 'show leftovers',
  },
  {
    item: 'residual_config',
    device: 'router-b',
    terminal_session: 't3',
    command: 'show leftovers',
  },
];

test('env_precheck: a bare call does not say the start may go on: what nobody read is listed as not known, each with the step that brings it', async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(s.home);
  const bare = await s.json('env_precheck', { bed_id: 'bed-1' });
  assert.equal(bare.report.ready, false);
  assert.doesNotMatch(bare.summary, /可继续/);
  assert.match(bare.summary, /尚有阻断项/);
  // The jump host's key and the devices' logins were read (the saved profiles, the record of trusted keys)
  assert.equal(finding(bare, 'jumphost')!.severity, '正常');
  // Everything else of the layer is told at once, as not known: the runner's mirror, rules identity, template and contract, the
  // result channel, and what each device holds from before
  assert.deepEqual(
    bare.report.findings
      .filter((one: Finding) => one.not_read)
      .map((one: Finding) => [one.key, one.device]),
    [
      ['framework_mirror', undefined],
      ['framework_projection', undefined],
      ['excel_template', undefined],
      ['excel_contract', undefined],
      ['result_channel', 'jump-host'],
      ['residual_config', 'router-a'],
      ['residual_config', 'router-b'],
    ],
  );
  for (const one of bare.report.findings.filter((f: Finding) => f.not_read)) {
    assert.match(one.evidence, /^没有人读过/, one.key);
    assert.match(one.next_action, /reads/, one.key);
  }
  // Nothing was typed to anything: it read only what Circle holds
  assert.equal(s.consoles.requests.length, 0);
  // The person's own form says the same, and has no claim of a model in it
  const typed = await runOnboardingPrecheck(
    { home: () => s.home, secrets: () => ({}) },
    { bed_id: 'bed-1' },
    undefined,
    { record: false },
  );
  assert.equal(typed.report.ready, false);
  assert.doesNotMatch(typed.summary, /可继续/);
  assert.equal(
    typed.summary.split('\n').filter((line) => line.startsWith('- [未知'))
      .length,
    7,
  );
});

test("env_precheck: what Circle reads through the consoles it is named counts, told with the console, the line, what was printed and the call's own condition, and is never called confirmed", async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(s.home);
  theEnvironmentsConsoles(s);
  const answer = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: ALL_READS,
  });
  assert.equal(answer.report.ready, true);
  // Exactly the lines asked for were typed, one console each
  assert.deepEqual(
    s.consoles.typed,
    ALL_READS.map((one) => one.command),
  );
  for (const key of FIVE) {
    const one = finding(answer, key)!;
    assert.equal(one.severity, '正常', key);
    assert.equal(one.not_read, undefined, key);
    assert.equal(one.readings.length, 1, key);
    assert.equal(one.readings[0]!.status, '未确认', key);
    assert.match(one.readings[0]!.console, /^t1（127\.0\.0\.1:22）$/, key);
    assert.match(one.evidence, /读了终端 t1（127\.0\.0\.1:22） 上的「/, key);
    assert.match(one.evidence, /调用里给的，状态未确认/, key);
  }
  assert.deepEqual(finding(answer, 'framework_mirror')!.readings[0]!.printed, [
    'runner.py',
    'lib',
  ]);
  assert.equal(
    finding(answer, 'framework_mirror')!.readings[0]!.expect,
    'runner.py',
  );
  assert.equal(finding(answer, 'framework_mirror')!.readings[0]!.met, true);
  for (const device of ['router-a', 'router-b']) {
    const one = finding(answer, 'residual_config', device)!;
    assert.equal(one.severity, '正常', device);
    assert.equal(one.readings[0]!.printed_lines, 0, device);
    assert.match(
      one.evidence,
      /「show leftovers」，没有打出任何内容；没有留下的配置/,
      device,
    );
  }
  // What was asked, and what came of each line
  assert.deepEqual(
    answer.reads.map(
      (one: { item: string; typed: boolean; outcome: string }) => [
        one.item,
        one.typed,
        one.outcome,
      ],
    ),
    ALL_READS.map((one) => [one.item, true, 'met']),
  );
  // It says the start may go on, and tells what that rests on, apart: none of it is called confirmed
  assert.match(
    answer.summary,
    /^环境预检查（bed-1）：可继续（其中 7 项的判定条件是调用里给的，状态未确认，见下）/,
  );
  assert.equal(
    answer.summary.split('\n').filter((line: string) => line.startsWith('  · '))
      .length,
    7,
  );
  assert.doesNotMatch(answer.summary, /已确认/);
  // What Circle read of its own (the key, the logins) is as it was
  assert.equal(finding(answer, 'jumphost')!.severity, '正常');
  // The call asks as a line typed to a device does; a call that reads nothing asks nothing
  const precheck = onboardingTools({
    home: () => s.home,
    secrets: () => ({}),
  }).find((tool) => tool.name === 'env_precheck')!;
  assert.equal(
    precheck.callEffect?.({ bed_id: 'bed-1', reads: ALL_READS }, []),
    'unknown',
  );
  assert.equal(
    precheck.callEffect?.({ bed_id: 'bed-1', reads: [] }, []),
    'read',
  );
  assert.equal(precheck.callEffect?.({ bed_id: 'bed-1' }, []), 'read');
  assert.equal(precheck.variables, false);
});

test('env_precheck: a line Circle cannot class as a view line for its console is not typed, and its item stays not known, saying so', async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(s.home);
  theEnvironmentsConsoles(s);
  const shell = [
    'rm -rf /opt/runner',
    'cat /opt/runner/rules.id > /tmp/x',
    'ls /opt/runner; reboot',
    'sha256sum /opt/runner/runner.py',
    'cat /home/operator/.ssh/id_rsa',
    'ls $(whoami)',
    'ls /opt/runner\nrm x',
    'curl http://127.0.0.1/status',
    '',
  ];
  const device = [
    'reload',
    'show leftovers | redirect flash:x',
    'display current-configuration > x',
    'show leftovers; reload',
    'ls',
    'show reset-counters',
    'copy running-config startup-config',
    'show',
  ];
  const answer = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [
      ...shell.map((command) => ({
        item: 'framework_mirror',
        terminal_session: 't1',
        command,
        expect: 'x',
      })),
      ...device.map((command) => ({
        item: 'residual_config',
        device: 'router-a',
        terminal_session: 't2',
        command,
      })),
    ],
  });
  // Nothing was typed to any console
  assert.deepEqual(s.consoles.typed, []);
  // Each is told as not typed, and why; the items are not known, never fine
  const left = answer.reads.filter((one: { typed: boolean }) => !one.typed);
  assert.equal(left.length, shell.length - 1 + device.length);
  for (const one of left) assert.match(one.why, /没有发到终端上/);
  assert.match(
    answer.reads.find(
      (one: { line: string }) => one.line === 'rm -rf /opt/runner',
    ).why,
    /^调用里写的「rm -rf \/opt\/runner」/,
  );
  assert.match(
    answer.reads.find((one: { line: string }) => one.line === 'reload').why,
    /不是查看命令/,
  );
  assert.equal(finding(answer, 'framework_mirror')!.not_read, true);
  assert.match(
    finding(answer, 'framework_mirror')!.evidence,
    /^试着读过跳板机上自动化运行器的源码镜像，没有读成：/,
  );
  assert.equal(finding(answer, 'residual_config', 'router-a')!.not_read, true);
  // No view line to check with is no clean device: the page's words
  assert.match(
    finding(answer, 'residual_config', 'router-a')!.evidence,
    /没有对应的查看命令可核对，不当成干净/,
  );
  assert.equal(answer.report.ready, false);
  // A condition that the line itself holds proves nothing (its own echo meets it): not typed either
  const vacuous = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [
      {
        item: 'framework_mirror',
        terminal_session: 't1',
        command: 'ls /opt/runner',
        expect: '/opt/runner',
      },
    ],
  });
  assert.equal(vacuous.reads[0].typed, false);
  assert.match(vacuous.reads[0].why, /就写在这一行里/);
  assert.deepEqual(s.consoles.typed, []);
  // The same lines that only read are typed
  const reads = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [
      {
        item: 'framework_mirror',
        terminal_session: 't1',
        command: 'ls /opt/runner | wc -l',
        expect: '2',
      },
      {
        item: 'framework_projection',
        terminal_session: 't1',
        command: 'cat /opt/runner/rules.id',
        expect: 'sha',
      },
      {
        item: 'residual_config',
        device: 'router-a',
        terminal_session: 't2',
        command: 'display ip routing-table 192.0.2.0/24',
      },
    ],
  });
  assert.deepEqual(s.consoles.typed, [
    'ls /opt/runner | wc -l',
    'cat /opt/runner/rules.id',
    'display ip routing-table 192.0.2.0/24',
  ]);
  assert.equal(
    reads.reads.every((one: { typed: boolean }) => one.typed),
    true,
  );
});

test('env_precheck: a line goes only to the console of the jump host or of the device it is for, and a read that fails or is not whole is not known', async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(s.home);
  theEnvironmentsConsoles(s);
  const why = async (read: Record<string, unknown>) => {
    const answer = await s.json('env_precheck', {
      bed_id: 'bed-1',
      reads: [read],
    });
    return answer.reads?.[0] as
      { typed: boolean; outcome: string; why?: string } | undefined;
  };
  const mirror = {
    item: 'framework_mirror',
    command: 'ls /opt/runner',
    expect: 'runner.py',
  };
  // A console of another host is not the jump host's, a device's is not the jump host's, the person's tab is not a console
  assert.match(
    (await why({ ...mirror, terminal_session: 't2' }))!.why!,
    /连的是 192\.0\.2\.11:22，不是跳板机 127\.0\.0\.1:22/,
  );
  assert.match(
    (await why({ ...mirror, terminal_session: 'local:abc' }))!.why!,
    /他自己的终端标签页/,
  );
  assert.match(
    (await why({ ...mirror, terminal_session: 't9' }))!.why!,
    /no terminal t9/,
  );
  const show = { item: 'residual_config', command: 'show leftovers' };
  assert.match(
    (await why({ ...show, device: 'router-a', terminal_session: 't3' }))!.why!,
    /不是设备 router-a 的终端：它在 192\.0\.2\.11:22/,
  );
  assert.match(
    (await why({ ...show, device: 'router-a', terminal_session: 't1' }))!.why!,
    /不是设备 router-a 的终端/,
  );
  assert.match(
    (await why({ ...show, device: 'router-z', terminal_session: 't2' }))!.why!,
    /没有存着名叫 router-z 的设备配置/,
  );
  assert.deepEqual(s.consoles.typed, []);
  // An entry that is not a request is left out, and said so
  const incomplete = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [
      { item: 'residual_config', terminal_session: 't2', command: 'show x' },
      { item: 'weather', terminal_session: 't1', command: 'ls' },
      'ls',
    ],
  });
  assert.equal(incomplete.reads, undefined);
  assert.equal(incomplete.reads_left_out.length, 3);
  // No console in this host at all
  const bare = setup(t, {
    profiles: ENVIRONMENT,
    withoutTerminals: true,
  });
  trustJumpHostKey(bare.home);
  const none = await bare.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [{ ...mirror, terminal_session: 't1' }],
  });
  assert.match(none.reads[0].why, /这个界面里没有设备终端/);
  // A read that stops at a pager, or one that cannot be told whole, is not known; so is nothing printed by a device that echoes nothing
  const paged = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(paged.home);
  theEnvironmentsConsoles(
    paged,
    {},
    { jump: { pager: (line) => line === 'ls /opt/runner' } },
  );
  const stopped = await paged.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [{ ...mirror, terminal_session: 't1' }],
  });
  assert.equal(stopped.reads[0].outcome, 'unread');
  assert.equal(stopped.reads[0].typed, true);
  assert.equal(finding(stopped, 'framework_mirror')!.not_read, true);
  const mute = setup(t, { profiles: ENVIRONMENT });
  trustJumpHostKey(mute.home);
  mute.consoles.open({
    conversation: 's1',
    id: 't2',
    name: 'router-a',
    host: '192.0.2.11:22',
    echo: false,
  });
  const silent = await mute.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [
      {
        item: 'residual_config',
        device: 'router-a',
        terminal_session: 't2',
        ...{ command: 'show leftovers' },
      },
    ],
  });
  assert.match(silent.reads[0].why, /设备没有回显这条命令，看不出它有没有执行/);
  assert.equal(finding(silent, 'residual_config', 'router-a')!.not_read, true);
  assert.equal(
    finding(silent, 'residual_config', 'router-a')!.severity,
    '严重问题',
  );
});

test("env_precheck: a printout that does not meet the call's condition is a problem and is told as it was, and what a device printed for its view line is what is left on it", async (t) => {
  const s = setup(t, {
    profiles: ENVIRONMENT,
    secrets: { JUMP_PASS: SECRET_VAL },
  });
  trustJumpHostKey(s.home);
  s.consoles.open({
    conversation: 's1',
    id: 't1',
    name: 'jump-host',
    host: LOCAL_JUMP,
    respond: (line) =>
      line === 'ls /opt/runner'
        ? ['lib']
        : line === 'ls /opt/gone'
          ? ["ls: cannot access '/opt/gone': No such file or directory"]
          : line === 'cat /opt/runner/rules.id'
            ? ['rules-sha-1234 PASSWORD=' + SECRET_VAL]
            : undefined,
  });
  s.consoles.open({
    conversation: 's1',
    id: 't2',
    name: 'router-a',
    host: '192.0.2.11:22',
    respond: (line) =>
      line === 'show leftovers'
        ? ['interface loopback9', 'ip route 192.0.2.128/25 192.0.2.1']
        : undefined,
  });
  const answer = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: [
      {
        item: 'framework_mirror',
        terminal_session: 't1',
        command: 'ls /opt/runner',
        expect: 'runner.py',
      },
      {
        item: 'excel_template',
        terminal_session: 't1',
        command: 'ls /opt/gone',
      },
      {
        item: 'framework_projection',
        terminal_session: 't1',
        command: 'cat /opt/runner/rules.id',
        expect: 'rules-sha-1234',
      },
      {
        item: 'residual_config',
        device: 'router-a',
        terminal_session: 't2',
        command: 'show leftovers',
      },
    ],
  });
  const mirror = finding(answer, 'framework_mirror')!;
  assert.equal(mirror.severity, '严重问题');
  assert.equal(mirror.remediation_kind, 'auto_fix');
  assert.match(
    mirror.evidence,
    /打出 1 行：lib；调用里要求读出的内容含「runner\.py」：不符合/,
  );
  // What the program printed to say what went wrong is no content: an error is not a reading of the file
  const gone = finding(answer, 'excel_template')!;
  assert.equal(gone.severity, '严重问题');
  assert.match(gone.evidence, /调用里的条件是读到内容：什么都没有读到/);
  assert.equal(gone.readings[0]!.met, false);
  // The secret in what the console printed is told as its name; the condition (the text the call asked for) still holds
  assert.equal(finding(answer, 'framework_projection')!.severity, '正常');
  assert.match(
    finding(answer, 'framework_projection')!.evidence,
    /PASSWORD=%JUMP_PASS%/,
  );
  // The printout is Circle's own words with no secret in them
  assert.doesNotMatch(JSON.stringify(answer), new RegExp(SECRET_VAL));
  // Every line the device printed for its view line is left on it, listed to be cleared, and the check is not ready
  const left = finding(answer, 'residual_config', 'router-a')!;
  assert.equal(left.severity, '严重问题');
  assert.equal(answer.report.residual_cleanup.detected, true);
  assert.deepEqual(answer.report.residual_cleanup.foreign_items_to_clear, [
    'router-a: interface loopback9',
    'router-a: ip route 192.0.2.128/25 192.0.2.1',
  ]);
  assert.match(answer.summary, /待确认清理清单（共 2 项）/);
  assert.equal(answer.report.ready, false);
});

test('env_precheck: the person is asked about a call that has Circle type lines to a console as about any line typed to a device, and a call that reads nothing asks nothing', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const settings = trustFolder(defaultSettings(), workspace);
  const replies = (id: string) => [
    {
      message: {
        id: 'call-' + id,
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          {
            id: 'plain-' + id,
            name: 'env_precheck',
            args: { bed_id: 'bed-1' },
          },
          {
            id: 'reads-' + id,
            name: 'env_precheck',
            args: {
              bed_id: 'bed-1',
              reads: [
                {
                  item: 'framework_mirror',
                  terminal_session: 't1',
                  command: 'ls /opt/runner',
                  expect: 'x',
                },
              ],
            },
          },
        ],
      },
      usage: emptyUsage(),
    },
    {
      message: {
        id: 'done-' + id,
        role: 'assistant' as const,
        content: 'done',
      },
      usage: emptyUsage(),
    },
  ];
  for (const mode of ['manual', 'auto'] as const) {
    const app = new SessionApp(workspace, home, settings);
    const ui = app as unknown as {
      screen: { render: () => void };
      off?: () => void;
      offSignals?: () => void;
      flashTimer?: ReturnType<typeof setTimeout>;
      input: { close: () => void };
      views: Map<string, { interactions: { close: () => void } }>;
      sessions?: { close: () => Promise<void> };
      browsers: Map<string, { close: () => Promise<void> }>;
    };
    ui.screen.render = () => {};
    await app.attach({
      workspace,
      home,
      settings,
      model: new ScriptedModel(replies(mode)),
      headless: false,
    });
    cleanup(t, async () => {
      ui.off?.();
      ui.offSignals?.();
      if (ui.flashTimer) clearTimeout(ui.flashTimer);
      ui.input.close();
      for (const view of ui.views.values()) view.interactions.close();
      await (ui.sessions?.close() ?? app.runtime?.close());
      await Promise.all([...ui.browsers.values()].map((b) => b.close()));
    });
    const runtime = app.runtime!;
    runtime.setMode(mode);
    const asked: { id: string; reason?: unknown }[] = [];
    runtime.harness.options.approve = async (call: ToolCall) => {
      asked.push({ id: call.id });
      return 'reject';
    };
    await runtime.harness.run('check the environment');
    // Manual: only the call that types asks, as a line to a device does; auto: neither asks
    assert.deepEqual(
      asked.map((one) => one.id),
      mode === 'manual' ? ['reads-manual'] : [],
      mode,
    );
  }
});

test("env_precheck: what it answered for a jump host is Circle's record of it, and the precheck step is done on a check that answered ready", async (t) => {
  const s = setup(t, { profiles: ENVIRONMENT });
  const step = () =>
    s.json('onboarding_checkpoint', {
      action: 'complete_step',
      bed_endpoint: LOCAL_JUMP,
      step: 'precheck',
    });
  // A check that read nothing answers that it is not ready, and the step is not done on the model's word that it was
  trustJumpHostKey(s.home);
  const bare = await s.json('env_precheck', { bed_id: 'bed-1' });
  assert.equal(bare.report.ready, false);
  assert.equal(
    loadOnboardingCheckpoint(LOCAL_JUMP, s.home)?.last_precheck?.ready,
    false,
  );
  assert.equal((await step()).recorded.status, '未确认');
  // The check that read every item through the consoles answered ready: that is the evidence
  theEnvironmentsConsoles(s);
  const read = await s.json('env_precheck', {
    bed_id: 'bed-1',
    reads: ALL_READS,
  });
  assert.equal(read.report.ready, true);
  assert.equal(
    loadOnboardingCheckpoint(LOCAL_JUMP, s.home)?.last_precheck?.ready,
    true,
  );
  const done = await step();
  assert.equal(done.recorded.status, '已确认');
  assert.deepEqual(done.contract.completed_steps, ['precheck']);
});

test("the terminals a conversation lists are read as the manager words them: ready ones, not those still connecting or ended, and not the person's own tabs", () => {
  const listed = parseConsoleList(
    [
      '### Terminals',
      '- t1 · jump-host · ssh 127.0.0.1:22 · quiet 3s',
      '- t2 · router-a · ssh 192.0.2.11:22 · output',
      '- t3 · router-b · ssh 192.0.2.12:22 · held by the user (attach)',
      '- t4 · router-c · telnet 192.0.2.13:23 · connecting',
      '- t5 · router-d · ssh 192.0.2.14:22 · closed: the device hung up',
      '- t6 · router-e · ssh 192.0.2.15:22 · error: no route',
      '- local:abc · terminal 1 · local /bin/zsh · quiet 1s',
      '### Profiles',
      '- jump-host (ssh 127.0.0.1:22)',
    ].join('\n'),
  );
  assert.deepEqual(
    listed.map((one) => [one.id, one.target, one.ready]),
    [
      ['t1', '127.0.0.1:22', true],
      ['t2', '192.0.2.11:22', true],
      ['t3', '192.0.2.12:22', true],
      ['t4', '192.0.2.13:23', false],
      ['t5', '192.0.2.14:22', false],
      ['t6', '192.0.2.15:22', false],
    ],
  );
  assert.deepEqual(
    parseConsoleList('### Terminals\n- none\n### Profiles\n- none'),
    [],
  );
  assert.deepEqual(parseConsoleList('nothing of the kind'), []);
});

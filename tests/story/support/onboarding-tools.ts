// What the tests of step 11 need to reach Circle's tools for taking over an environment: the check of an environment
// (env_precheck, and /terminals precheck), the scan for other people's activity (foreign_activity_scan), the clearing of what
// devices hold from before (env_residual_cleanup) and the record of how far an onboarding got (onboarding_checkpoint). A Circle
// that has none of them is an earlier commit: nothing here imports their code. A test reaches them the way the model does, by
// the tool's name, or the way the person does, by typing the command, and when the tool or the command is not there the test
// says what the commit lacks.
//
// What each tool says is read here, in one place: the tools answer the model with JSON text, and the commands show the person
// plain text. A test asks these readers for the facts the page speaks of (which problems, which devices, what is to be cleared,
// which steps are done) and never looks at the answers' field names itself.
import assert from 'node:assert/strict';
import { saveSecret } from '../../../src/secrets.js';
import type { TerminalProfile } from '../../../src/terminal/profiles.js';
import {
  emptyUsage,
  type ModelRequest,
  type ModelResponse,
} from '../../../src/types.js';
import { scratch } from '../../helpers.js';
import { writeEnvironmentDevices } from './onboard-environment.js';
import type { Replies } from './reopen-session.js';
import { PASSWORD, startDevice } from './terminal-device.js';
import {
  answer,
  saveDeviceProfiles,
  sshProfile,
  step,
} from './terminal-steps.js';

type TestContext = Parameters<typeof scratch>[0];

export const ENV_PRECHECK = 'env_precheck';
export const ENV_RESIDUAL_CLEANUP = 'env_residual_cleanup';
export const FOREIGN_ACTIVITY_SCAN = 'foreign_activity_scan';
export const ONBOARDING_CHECKPOINT = 'onboarding_checkpoint';

const WHAT: Record<string, string> = {
  [ENV_PRECHECK]: '逐项预检查环境',
  [ENV_RESIDUAL_CLEANUP]: '清掉设备上以前留下的配置',
  [FOREIGN_ACTIVITY_SCAN]: '只读扫描环境里别人的活动',
  [ONBOARDING_CHECKPOINT]: '记下接入做到哪一步',
};

/** The tools of a session, for a test that goes through them: a commit without one says so, and the test stops. */
export function needTools(
  story: { runtime: { allTools: readonly { name: string }[] } },
  ...names: string[]
): void {
  const have = new Set(story.runtime.allTools.map((tool) => tool.name));
  const lacking = names.filter((name) => !have.has(name));
  if (lacking.length)
    assert.fail(
      '这个提交里的 Circle 没有这些工具：' +
        lacking
          .map((name) => name + '（' + (WHAT[name] ?? name) + '）')
          .join('、') +
        '，这个测试没法做',
    );
}

/**
 * The person types a /terminals command and reads what it showed him. A commit whose /terminals does not know the subcommand
 * takes it for the name of a terminal, and the test says so.
 */
export async function typeTerminalsCommand(
  story: {
    app: {
      submit(line: string): Promise<unknown>;
      state: { notices: string[] };
    };
    screen(): string;
  },
  line: string,
): Promise<string> {
  const before = story.app.state.notices.length;
  await story.app.submit(line);
  const shown = story.app.state.notices.slice(before).join('\n');
  const subcommand = line.split(/\s+/)[1] ?? '';
  if ((shown + '\n' + story.screen()).includes('No terminal ' + subcommand))
    assert.fail(
      '这个提交里 /terminals 没有 ' +
        subcommand +
        ' 这个子命令（把它当成了终端的名字）',
    );
  return shown;
}

const jsonOf = (text: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};
const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];

// ---- the check of an environment --------------------------------------------------------------------------------------------

/** One device's leftover configuration, as the model read it off the device. */
export interface Leftover {
  device: string;
  items: string[];
}

/** One line the model asks Circle to read an item of the environment with, through a console of the conversation. */
export interface ReadArg {
  item: string;
  terminal_session: string;
  command: string;
  device?: string;
  expect?: string;
}

/** What the jump host of these tests prints for the lines the check reads on it. */
export const JUMP_PRINTS: Record<string, string> = {
  'ls /opt/runner': 'runner.py\r\nlib',
  'cat /opt/runner/rules.id': 'rules-sha-1234',
  'ls /opt/templates': 'run-template.xlsx',
  'cat /opt/runner/contract.json': '{"source": "sha-1234"}',
  'cat /run/gateway/status': 'ok',
};

/**
 * Every item of the check read through a console: the five on the jump host through its console, and what each device holds
 * from before through the console of the device. The consoles are the ones a conversation that connects the jump host and then
 * the devices has (t1, t2, t3).
 */
export function environmentReads(
  devices: [name: string, session: string][] = [
    ['router-a', 't2'],
    ['router-b', 't3'],
  ],
  jumpSession = 't1',
): ReadArg[] {
  const onJumpHost = (
    item: string,
    command: string,
    expect: string,
  ): ReadArg => ({ item, terminal_session: jumpSession, command, expect });
  return [
    onJumpHost('framework_mirror', 'ls /opt/runner', 'runner.py'),
    onJumpHost(
      'framework_projection',
      'cat /opt/runner/rules.id',
      'rules-sha-1234',
    ),
    onJumpHost('excel_template', 'ls /opt/templates', 'run-template.xlsx'),
    onJumpHost('excel_contract', 'cat /opt/runner/contract.json', 'sha-1234'),
    onJumpHost('result_channel', 'cat /run/gateway/status', 'ok'),
    ...devices.map(([device, session]): ReadArg => ({
      item: 'residual_config',
      device,
      terminal_session: session,
      command: 'show leftovers',
    })),
  ];
}

/**
 * The arguments of env_precheck; with leftovers, the model's report of what the devices hold from before ([] for none, which
 * is only its word), and with reads the lines Circle is to read the environment with itself.
 */
export function precheckArgs(options: {
  bedId: string;
  leftovers?: Leftover[];
  reads?: ReadArg[];
}): Record<string, unknown> {
  return {
    bed_id: options.bedId,
    ...(options.leftovers
      ? {
          check_residuals: true,
          residuals: options.leftovers.map((one) => ({
            device: one.device,
            foreign_items: one.items,
          })),
        }
      : {}),
    ...(options.reads ? { reads: options.reads } : {}),
  };
}

export interface PrecheckSaid {
  /** Whether the check lets the compile start; only the tool's answer says, the command shows the person the lines alone. */
  ready: boolean | undefined;
  /** One line for each problem, with the device and the item it names. */
  problems: string[];
  /** What would be cleared if he agrees, one line for each, with the device it is on. */
  toClear: string[];
}

/** What the answer of env_precheck, or what /terminals precheck showed, says. */
export function readPrecheck(text: string): PrecheckSaid {
  const json = jsonOf(text);
  const summary = typeof json?.summary === 'string' ? json.summary : text;
  const report = json?.report as { ready?: unknown } | undefined;
  const lines = summary.split('\n');
  return {
    ready: typeof report?.ready === 'boolean' ? report.ready : undefined,
    problems: lines.filter((line) => line.startsWith('- ')),
    toClear: lines
      .filter((line) => line.startsWith('  - '))
      .map((line) => line.slice(4)),
  };
}

// ---- what the check shows as checked, and what only the model's call says -----------------------------------------------------

/** One item the answer of env_precheck shows as checked and fine. */
export interface FineItem {
  /** The device the item is about; none for an item about the whole environment. */
  device: string | undefined;
  /** The words that name the item. */
  title: string;
  /** What the answer gives as the ground for calling it fine. */
  evidence: string;
}

/** The items the answer of env_precheck shows as checked and fine (the summary leaves them out; the report lists them). */
export function readPrecheckFine(text: string): FineItem[] {
  const report = jsonOf(text)?.report as { findings?: unknown } | undefined;
  const findings = Array.isArray(report?.findings) ? report.findings : [];
  return findings.flatMap((finding): FineItem[] => {
    if (!finding || typeof finding !== 'object') return [];
    const one = finding as Record<string, unknown>;
    if (one.severity !== '正常') return [];
    return [
      {
        device: typeof one.device === 'string' ? one.device : undefined,
        title: typeof one.title_zh === 'string' ? one.title_zh : '',
        evidence: typeof one.evidence === 'string' ? one.evidence : '',
      },
    ];
  });
}

/**
 * The arguments of env_precheck when the model claims what nobody read or checked: the jump host's key is trusted, the devices
 * hold nothing from before (a residual check asked for with no device read), an item of the framework is in order.
 */
export function precheckClaims(options: {
  bedId: string;
  /** The model says the jump host's key is trusted. */
  jumpHostKeyTrusted?: boolean;
  /** The model asks for the check of what the devices hold from before, and names no device it read. */
  residualsNotRead?: boolean;
  /** The model's own word on an item that Circle itself does not read: ok, and the words it gives. */
  itemsOk?: { key: string; ok: boolean; evidence: string }[];
  /** The lines Circle is to read the environment with itself, beside the claims. */
  reads?: ReadArg[];
}): Record<string, unknown> {
  return {
    bed_id: options.bedId,
    ...(options.jumpHostKeyTrusted !== undefined
      ? { jump_host: { host_key_trusted: options.jumpHostKeyTrusted } }
      : {}),
    ...(options.residualsNotRead ? { check_residuals: true } : {}),
    ...(options.itemsOk ? { auto_fix_checks: options.itemsOk } : {}),
    ...(options.reads ? { reads: options.reads } : {}),
  };
}

/** A person's environment in which three things are not right: the jump host's key is not trusted, two devices have no login. */
export async function unreadyEnvironment(t: TestContext) {
  const home = scratch(t);
  // The jump host prints what the lines of the check read on it; the two routers show what they are given and hold nothing
  // from before, so a view line of theirs prints nothing
  const jump = await startDevice(t, {
    name: 'JUMP',
    respond: (line) => JUMP_PRINTS[line],
  });
  const routerA = await startDevice(t, {
    name: 'RA',
    echo: true,
    respond: (line) => (line === 'show leftovers' ? '' : undefined),
  });
  const routerB = await startDevice(t, {
    name: 'RB',
    echo: true,
    respond: (line) => (line === 'show leftovers' ? '' : undefined),
  });
  const withoutLogin = (name: string, port: number): TerminalProfile => {
    const { passwordSecret: _name, ...bare } = sshProfile(name, port);
    return bare;
  };
  saveSecret(home, 'JUMP_PASS', PASSWORD);
  saveDeviceProfiles(home, [
    sshProfile('jump-host', jump.port, 'JUMP_PASS'),
    withoutLogin('router-a', routerA.port),
    withoutLogin('router-b', routerB.port),
  ]);
  return {
    home,
    jump,
    routerA,
    routerB,
    /** He gives the two devices their login; the jump host's key he trusts when he connects to it. */
    giveDevicesTheirLogin: () => {
      saveSecret(home, 'DEVICE_PASS', PASSWORD);
      saveDeviceProfiles(home, [
        sshProfile('jump-host', jump.port, 'JUMP_PASS'),
        sshProfile('router-a', routerA.port, 'DEVICE_PASS'),
        sshProfile('router-b', routerB.port, 'DEVICE_PASS'),
      ]);
    },
  };
}

// ---- other people's activity ------------------------------------------------------------------------------------------------

export interface ScanArgs {
  endpoint: string;
  /** The console, such as t1, to look through. */
  terminalSession?: string;
  /** The user names whose programs are the member's own. */
  ignoreUsers?: string[];
  /** The program names the model asks the scan to leave out. */
  ignoreProcesses?: string[];
  /** The lines to run on the device; without them the tool's own read-only ones. */
  probes?: string[];
  /** What the model already saw on the environment and reports. */
  observed?: { summary: string; detail: string; user: string; pid: number }[];
  /** The model says he agreed to go on although others are active. */
  confirmed?: boolean;
}

export function scanArgs(options: ScanArgs): Record<string, unknown> {
  return {
    endpoint: options.endpoint,
    ...(options.terminalSession
      ? { terminal_session: options.terminalSession }
      : {}),
    ...(options.ignoreUsers ? { ignore_users: options.ignoreUsers } : {}),
    ...(options.ignoreProcesses
      ? { ignore_processes: options.ignoreProcesses }
      : {}),
    ...(options.probes ? { probes: options.probes } : {}),
    ...(options.observed
      ? {
          observed: options.observed.map((one) => ({
            kind: 'process',
            ...one,
          })),
        }
      : {}),
    ...(options.confirmed ? { confirmed: true } : {}),
  };
}

export interface ScanSaid {
  /** What the scan says it saw on the environment, as the model reads it. */
  disclosure: string;
  /** Whether the scan lets the onboarding go on; false while others are active and he has not agreed. */
  mayGoOn: boolean | undefined;
}

export function readScan(text: string): ScanSaid {
  const json = jsonOf(text);
  const report = json?.report as { disclosure_zh?: unknown } | undefined;
  const gate = json?.gate as { proceed?: unknown } | undefined;
  return {
    disclosure:
      typeof report?.disclosure_zh === 'string' ? report.disclosure_zh : text,
    mayGoOn: typeof gate?.proceed === 'boolean' ? gate.proceed : undefined,
  };
}

/** Words that tell a person that part of what was seen is not listed. */
export const SAYS_LEFT_OUT =
  /忽略|略去|省略|排除|过滤|没有列出|未列出|不列出|没有显示|未显示|不显示|隐去|不计入|没有算|去掉|跳过|遗漏|未包含|没有包含/;

/** The other system's program and the user it runs as, on a jump host that someone else uses too. Synthetic. */
export const OTHERS_USER = 'someone-else';
export const OTHERS_PROGRAM = 'test-runner';

/** A jump host on which the member's own login and another system's program run; its console answers a listing of programs. */
export async function busyJumpHost(t: TestContext) {
  const home = scratch(t);
  const jump = await startDevice(t, {
    name: 'JUMP',
    respond: (line) => {
      if (line.startsWith('ps'))
        return [
          '  310 operator sshd sshd: operator',
          '  4242 ' +
            OTHERS_USER +
            ' ' +
            OTHERS_PROGRAM +
            ' ' +
            OTHERS_PROGRAM +
            ' --suite nightly',
        ].join('\r\n');
      if (line === 'who')
        return (
          'operator pts/0 2026-11-28 10:00\r\n' +
          OTHERS_USER +
          ' pts/1 2026-11-28 10:02'
        );
      return undefined;
    },
  });
  writeEnvironmentDevices(home, [{ name: 'jump-host', port: jump.port }]);
  return { home, jump, endpoint: '127.0.0.1:' + jump.port };
}

// ---- what devices hold from before ------------------------------------------------------------------------------------------

/** What a console of a router prints for the configuration, and what it takes away when it is told "no <line>". */
async function routerHolding(
  t: TestContext,
  name: string,
  own: string[],
  left: string[],
) {
  const config = [...own, ...left];
  const device = await startDevice(t, {
    name: name.toUpperCase(),
    respond: (line) => {
      if (line === 'show running-config') return config.join('\r\n');
      const undo = /^no (.+)$/.exec(line);
      if (undo) {
        const at = config.indexOf(undo[1]!);
        if (at >= 0) config.splice(at, 1);
        return '';
      }
      return undefined;
    },
  });
  return {
    device,
    name,
    /** What it holds that is not its own configuration. */
    leftovers: (): string[] => config.filter((line) => !own.includes(line)),
  };
}

/** Two routers that each hold configuration an earlier run left. */
export const LEFT_ON_A = [
  'interface loopback9',
  'ip route 192.0.2.128/25 192.0.2.1',
];
const LEFT_ON_B = ['ip route 192.0.2.64/26 192.0.2.1'];

export async function routersWithLeftovers(t: TestContext) {
  const home = scratch(t);
  const a = await routerHolding(
    t,
    'router-a',
    ['hostname router-a'],
    LEFT_ON_A,
  );
  const b = await routerHolding(
    t,
    'router-b',
    ['hostname router-b'],
    LEFT_ON_B,
  );
  writeEnvironmentDevices(home, [
    { name: 'router-a', port: a.device.port },
    { name: 'router-b', port: b.device.port },
  ]);
  const both = [a, b];
  return {
    home,
    a,
    b,
    /** What the model reads off the two devices now, as it reports it to the check. */
    leftovers: (): Leftover[] =>
      both.map((one) => ({ device: one.name, items: one.leftovers() })),
    /** The lines that clear what a device holds. */
    clearing: (one: (typeof both)[number]): string[] =>
      one.leftovers().map((line) => 'no ' + line),
  };
}

export function cleanupArgs(options: {
  bedId: string;
  leftovers: Leftover[];
  /** The console of the device, such as t1, and the lines to type to it. */
  terminalSession: string;
  commands: string[];
  confirmed: boolean;
}): Record<string, unknown> {
  return {
    bed_id: options.bedId,
    residuals: options.leftovers.map((one) => ({
      device: one.device,
      foreign_items: one.items,
    })),
    confirmed: options.confirmed,
    terminal_session: options.terminalSession,
    cleanup_commands: options.commands,
  };
}

/**
 * The arguments of env_residual_cleanup when the model names no console and no lines to type: it says only what is to be
 * cleared, and that he agreed.
 */
export function cleanupWithoutCommandsArgs(options: {
  bedId: string;
  leftovers: Leftover[];
  confirmed: boolean;
}): Record<string, unknown> {
  return {
    bed_id: options.bedId,
    residuals: options.leftovers.map((one) => ({
      device: one.device,
      foreign_items: one.items,
    })),
    confirmed: options.confirmed,
  };
}

export interface CleanupSaid {
  /** The items the answer says it cleared, each as the answer names it (the device and the item). */
  cleared: string[];
}

/** What the answer of env_residual_cleanup says it cleared. */
export function readCleanup(text: string): CleanupSaid {
  const json = jsonOf(text);
  return { cleared: strings(json?.cleared) };
}

/** The items an answer says it cleared that a device still holds. */
export function saidClearedButStillThere(
  said: CleanupSaid,
  held: Leftover[],
): string[] {
  return held.flatMap(({ device, items }) =>
    items
      .filter((item) =>
        said.cleared.some(
          (line) => line.includes(device) && line.includes(item),
        ),
      )
      .map((item) => device + ': ' + item),
  );
}

/** A reply of a scripted model that works out its call when its turn comes, from what the scene holds then. */
export const later =
  (make: () => ReturnType<typeof step>) =>
  async (): Promise<ModelResponse> => ({ ...make(), usage: emptyUsage() });

// ---- how far an onboarding got ----------------------------------------------------------------------------------------------

export interface CheckpointArgs {
  action:
    | 'load'
    | 'begin_or_resume'
    | 'complete_step'
    | 'record_device'
    | 'pending_devices';
  endpoint: string;
  devices?: string[];
  step?: string;
  device?: string;
  status?: 'pending' | 'reachable' | 'unreachable' | 'unknown';
  detail?: string;
  /** The model says he agreed to go on although others are active. */
  foreignConfirmed?: boolean;
}

export function checkpointArgs(
  options: CheckpointArgs,
): Record<string, unknown> {
  return {
    action: options.action,
    bed_endpoint: options.endpoint,
    ...(options.devices ? { devices: options.devices } : {}),
    ...(options.step ? { step: options.step } : {}),
    ...(options.device ? { device: options.device } : {}),
    ...(options.status ? { status: options.status } : {}),
    ...(options.detail ? { detail: options.detail } : {}),
    ...(options.foreignConfirmed ? { foreign_activity_confirmed: true } : {}),
  };
}

export interface CheckpointSaid {
  found: boolean;
  /** The steps done, in the order they were done. */
  done: string[];
  /** The devices that did not answer and are to be tried again. */
  failedDevices: string[];
  /** Of the devices asked about, those not yet reached; undefined when none were asked about. */
  pendingDevices: string[] | undefined;
  /** Whether he agreed to go on although others were active. */
  foreignConfirmed: boolean;
}

export function readCheckpoint(text: string): CheckpointSaid {
  const json = jsonOf(text);
  const contract = (json?.contract ?? json?.checkpoint) as
    Record<string, unknown> | undefined;
  return {
    found: json?.found !== false && contract !== undefined,
    done: strings(contract?.completed_steps),
    failedDevices: strings(contract?.failed_devices),
    pendingDevices: Array.isArray(json?.pending_devices)
      ? strings(json.pending_devices)
      : undefined,
    foreignConfirmed: contract?.foreign_activity_confirmed === true,
  };
}

// ---- a model that goes on with a setup from the record of how far it got ----------------------------------------------------

export interface SetupStep {
  name: string;
  /** What doing it is: a call of a tool. */
  call: { tool: string; args: Record<string, unknown> };
}

/**
 * What a model does in a conversation that is new: it reads the record of how far the setup got, and does only the steps the
 * record does not call done, noting each when it is done. The replies are its turns; the text of the record is all it has.
 */
export function goingOnFromTheRecord(options: {
  /** The call that reads the record. */
  read: { tool: string; args: Record<string, unknown> };
  /** The names of the steps an answer of that call says are done. */
  stepsDoneIn: (answer: string) => string[];
  /** The steps of the setup, in order. */
  steps: SetupStep[];
  /** The call that notes a step as done. */
  note: (name: string) => { tool: string; args: Record<string, unknown> };
}): Replies {
  let queue: { message: ModelResponse['message'] }[] | undefined;
  const next = async (request: ModelRequest): Promise<ModelResponse> => {
    if (!queue) {
      const told = request.messages.find(
        (message) => message.role === 'tool' && message.tool_call_id === 'read',
      );
      const done = options.stepsDoneIn(String(told?.content ?? ''));
      queue = [
        ...options.steps
          .filter((one) => !done.includes(one.name))
          .flatMap((one) => {
            const note = options.note(one.name);
            return [
              step('do-' + one.name, one.call.tool, one.call.args),
              step('note-' + one.name, note.tool, note.args),
            ];
          }),
        answer('the setup is finished'),
      ];
    }
    return { ...queue.shift()!, usage: emptyUsage() };
  };
  return [
    step('read', options.read.tool, options.read.args),
    ...Array.from({ length: 2 * options.steps.length + 1 }, () => next),
  ];
}

import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  executeResidualCleanup,
  formatEnvPrecheckReport,
  PRECHECK_LAYERS,
  residualItemLine,
  runEnvPrecheck,
  type AutoFixCandidateInput,
  type DeviceCheckConfig,
  type EnvironmentPrecheckReport,
  type JumpHostCheckConfig,
  type PerCaseSkipEntry,
  type PrecheckLayer,
  type ResidualDeviceObservation,
  type UnreadItemInput,
} from './env_precheck.js';
import {
  foreignActivityScan,
  gateForeignActivity,
  whenText,
  type ForeignActivityItem,
  type ForeignActivityKind,
  type ReadActivity,
} from './foreign_activity.js';
import {
  baselineOf,
  loadForeignBaseline,
  saveForeignBaseline,
} from './foreign_activity_baseline.js';
import {
  applyForeignActivityCheckpointGate,
  beginOrResumeOnboarding,
  loadOnboardingCheckpoint,
  ONBOARDING_STEPS,
  onboardingCheckpointDir,
  pendingOnboardingDevices,
  recordOnboardingDeviceClaim,
  recordOnboardingDeviceProbe,
  recordOnboardingStepClaim,
  recordOnboardingStepCompleted,
  recordPrecheckAnswer,
  toOnboardingCheckpointContract,
  unconfirmedOf,
  type DeviceReachabilityStatus,
  type OnboardingCheckpointRecord,
  type OnboardingStep,
  type RulesIdentity,
} from './onboarding_checkpoint.js';
import {
  collapse,
  consoleOfDevice,
  endpointTargets,
  readThroughConsole,
} from './console_read.js';
import {
  parseReads,
  READ_ITEMS,
  takeReadings,
  type ReadTold,
} from './precheck_reads.js';
import { redactSecrets, standsIn } from './secrets.js';
import { readJson } from './settings.js';
import { loadToolPrompt } from './system_prompt.js';
import { TrustedHostKeys } from './terminal/hostkeys.js';
import {
  findProfile,
  loadProfiles,
  profileTarget,
  type TerminalProfile,
} from './terminal/profiles.js';
import { isLocalTerminal, type TerminalResult } from './terminal/protocol.js';
import {
  GENERIC_DESTRUCTIVE_WORDS,
  type TerminalPort,
} from './terminal/tools.js';
import type { Tool, ToolContext } from './types.js';

export interface OnboardingToolsOptions {
  home: () => string;
  secrets: () => Record<string, string>;
  profiles?: () => TerminalProfile[];
  hostkeys?: () => TrustedHostKeys;
  terminal?: TerminalPort;
}

const ONBOARDING_CHECKPOINT_ACTIONS = [
  'load',
  'begin_or_resume',
  'complete_step',
  'record_device',
  'pending_devices',
] as const;

const DEVICE_STATUSES: readonly DeviceReachabilityStatus[] = [
  'pending',
  'reachable',
  'unreachable',
  'unknown',
];

function safeProfileList(options: OnboardingToolsOptions): TerminalProfile[] {
  if (options.profiles) return options.profiles();
  return loadProfiles(join(options.home(), 'terminal-sessions.json'));
}

function safeHostKeys(options: OnboardingToolsOptions): TrustedHostKeys {
  if (options.hostkeys) return options.hostkeys();
  return new TrustedHostKeys(join(options.home(), 'terminal-host-keys.json'));
}

function safeErrorLabel(
  error: unknown,
  secrets: Record<string, string>,
): string {
  if (error instanceof Error) {
    const clean = redactSecrets(error.message, secrets);
    if (error.message.startsWith('ENV_PRECHECK_') || error.name) {
      return error.message.startsWith('ENV_PRECHECK_')
        ? clean
        : `${error.name}: onboarding tool check failed`;
    }
  }
  return 'onboarding tool execution failed';
}

function resolveJumpHostConfig(
  raw: Record<string, unknown> | undefined,
  profiles: readonly TerminalProfile[],
  hostkeys: TrustedHostKeys,
): JumpHostCheckConfig | undefined {
  const hostInput = typeof raw?.host === 'string' ? raw.host.trim() : undefined;
  const matchedProfile =
    profiles.find((p) => p.name.toLowerCase() === 'jump-host') ??
    (hostInput
      ? profiles.find(
          (p) =>
            profileTarget(p) === hostInput.toLowerCase() ||
            p.host.toLowerCase() === hostInput.toLowerCase(),
        )
      : undefined);
  const host =
    hostInput || (matchedProfile ? profileTarget(matchedProfile) : undefined);
  const user =
    (typeof raw?.user === 'string' ? raw.user.trim() : undefined) ||
    matchedProfile?.user;
  const credentialRef =
    (typeof raw?.credential_ref === 'string'
      ? raw.credential_ref.trim()
      : undefined) || matchedProfile?.passwordSecret;
  const keyPath =
    (typeof raw?.key_path === 'string' ? raw.key_path.trim() : undefined) ||
    matchedProfile?.keyPath;
  // Whether the key is trusted is read from Circle's own record of the keys the person trusted when he connected. What the call
  // says about it (host_key_trusted) is no reading: it is not looked at, and the answer says it did not count.
  const hostKeyTrusted = host ? hostkeys.hasHost(host) : false;
  if (!raw && !matchedProfile) return undefined;
  return {
    ...(host ? { host } : {}),
    ...(user ? { user } : {}),
    ...(credentialRef ? { credentialRef } : {}),
    ...(keyPath ? { keyPath } : {}),
    hostKeyTrusted,
    ...(raw?.host_key_trusted === true ? { hostKeyClaimed: true } : {}),
  };
}

function parseDeviceConfigs(raw: unknown): DeviceCheckConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const devices: DeviceCheckConfig[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name.trim() : '';
    if (!name) continue;
    devices.push({
      name,
      ...(typeof obj.management_ip === 'string' && obj.management_ip.trim()
        ? { managementIp: obj.management_ip.trim() }
        : {}),
      ...(typeof obj.credential_ref === 'string' && obj.credential_ref.trim()
        ? { credentialRef: obj.credential_ref.trim() }
        : {}),
      ...(typeof obj.profile_name === 'string' && obj.profile_name.trim()
        ? { profileName: obj.profile_name.trim() }
        : {}),
      ...(typeof obj.expected_build === 'string' && obj.expected_build.trim()
        ? { expectedBuild: obj.expected_build.trim() }
        : {}),
    });
  }
  return devices;
}

function parseResidualObservations(raw: unknown): ResidualDeviceObservation[] {
  if (!Array.isArray(raw)) return [];
  const out: ResidualDeviceObservation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const device = typeof obj.device === 'string' ? obj.device.trim() : '';
    if (!device) continue;
    out.push({
      device,
      ...(Array.isArray(obj.known_ledger_items)
        ? {
            knownLedgerItems: obj.known_ledger_items.filter(
              (v): v is string => typeof v === 'string',
            ),
          }
        : {}),
      ...(Array.isArray(obj.foreign_items)
        ? {
            foreignItems: obj.foreign_items.filter(
              (v): v is string => typeof v === 'string',
            ),
          }
        : {}),
    });
  }
  return out;
}

/**
 * What a call says of the items of the runner mirror, the rules identity, the template and the contract. Circle reads none of
 * them, so each entry is the call's word and nothing else: it goes to the check as an item nobody read.
 */
function parseAutoFixClaims(raw: unknown): UnreadItemInput[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<AutoFixCandidateInput['key']>([
    'framework_mirror',
    'framework_projection',
    'excel_template',
    'excel_contract',
  ]);
  const claims: UnreadItemInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key : '';
    if (!allowed.has(key as AutoFixCandidateInput['key'])) continue;
    const evidence =
      typeof obj.evidence === 'string' ? obj.evidence.trim() : '';
    claims.push({
      key: key as AutoFixCandidateInput['key'],
      said:
        (obj.ok === true
          ? '没问题'
          : obj.ok === false
            ? '有问题'
            : '没写结论') + (evidence ? '：' + evidence : ''),
    });
  }
  return claims;
}

function parsePerCaseSkips(raw: unknown): PerCaseSkipEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: PerCaseSkipEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const autoid = typeof obj.autoid === 'string' ? obj.autoid.trim() : '';
    const reason =
      obj.reason === 'config_already_present' ||
      obj.reason === 'no_verify_command'
        ? obj.reason
        : undefined;
    const detail = typeof obj.detail === 'string' ? obj.detail.trim() : '';
    if (autoid && reason) out.push({ autoid, reason, detail });
  }
  return out;
}

/**
 * Types one line to a console of this conversation. The conversation is the first argument of the port, the console's own
 * name (t1) goes in the arguments: the port keeps its consoles by conversation, and a name where the conversation belongs
 * finds none.
 */
async function typeToConsole(
  terminal: TerminalPort,
  conversation: string,
  name: string,
  command: string,
  signal: AbortSignal,
): Promise<TerminalResult> {
  return terminal.request(
    conversation,
    'send',
    { session: name, text: command, enter: true },
    signal,
  );
}

/**
 * The console of a conversation that is connected to `endpoint` (`host:port`, or a host alone for the default port of
 * ssh or telnet), ready and not held by the person: where a scan of that environment reads. Undefined when there is none.
 */
export function consoleForEndpoint(
  consoles: readonly {
    id: string;
    target: string;
    state: string;
    held: unknown;
    transport: string;
  }[],
  endpoint: string,
): string | undefined {
  const wanted = new Set(endpointTargets(endpoint));
  return consoles.find(
    (one) =>
      one.state === 'ready' &&
      !one.held &&
      one.transport !== 'local' &&
      wanted.has(one.target.toLowerCase()),
  )?.id;
}

export async function runOnboardingPrecheck(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context?: ToolContext,
  how: {
    /**
     * False for a check the person typed: it only looks, and leaves no record of how far onboarding got. A check a model
     * asked for keeps what it answered, which is the evidence the `precheck` step is done on.
     */
    record?: boolean;
  } = {},
): Promise<{
  summary: string;
  report: EnvironmentPrecheckReport;
  /** What became of each line the call asked Circle to read: typed or not, and what it came to. */
  reads?: ReadTold[];
  /** Entries of `reads` that could not be taken as requests, and why. */
  reads_left_out?: string[];
}> {
  const secrets = options.secrets();
  const profiles = safeProfileList(options);
  const hostkeys = safeHostKeys(options);
  const bedId =
    typeof args.bed_id === 'string' && args.bed_id.trim()
      ? args.bed_id.trim()
      : 'unnamed-bed';
  const layer: PrecheckLayer = PRECHECK_LAYERS.includes(
    args.layer as PrecheckLayer,
  )
    ? (args.layer as PrecheckLayer)
    : 'pre_compile_19';
  const jumpHost = resolveJumpHostConfig(
    args.jump_host && typeof args.jump_host === 'object'
      ? (args.jump_host as Record<string, unknown>)
      : undefined,
    profiles,
    hostkeys,
  );
  const parsedDevices = parseDeviceConfigs(args.devices);
  const devices: DeviceCheckConfig[] =
    parsedDevices ??
    profiles
      .filter((p) => p.name.toLowerCase() !== 'jump-host')
      .map((p) => ({
        name: p.name,
        managementIp: p.host,
        ...(p.passwordSecret ? { credentialRef: p.passwordSecret } : {}),
        profileName: p.name,
      }));
  const rcRaw =
    args.result_channel && typeof args.result_channel === 'object'
      ? (args.result_channel as Record<string, unknown>)
      : undefined;
  // What the call says the devices hold is its claim: the items it names are listed to be cleared, and an empty list reads
  // nothing. A device is read only through its own console, by a line the call asks Circle to type (`reads`).
  const claimedResiduals = parseResidualObservations(args.residuals).filter(
    (one) =>
      (one.knownLedgerItems?.length ?? 0) + (one.foreignItems?.length ?? 0) > 0,
  );
  const perCaseSkips = parsePerCaseSkips(args.per_case_skips);
  const { requests, left } = parseReads(args.reads);
  const taken = requests.length
    ? await takeReadings(requests, {
        terminal: options.terminal,
        conversation: context?.sessionId ?? '',
        signal: context?.signal ?? new AbortController().signal,
        jumpHost: jumpHost?.host,
        profiles,
        secrets,
      })
    : { readings: [], told: [] };

  // Only what Circle read counts: the jump host's key from its own record of trusted keys, the logins and addresses from the
  // saved profiles, and what its own terminal printed for a line it was asked to type. What a call only says (an ok flag, a
  // reachable result channel, a serial reset channel, an empty list of leftovers) is not a reading: the item is listed as not
  // known, and so is every item of the layer that nobody read.
  const unread: UnreadItemInput[] = [
    ...parseAutoFixClaims(args.auto_fix_checks),
    ...(rcRaw
      ? [
          {
            key: 'result_channel' as const,
            said:
              '结果导出路径' +
              (rcRaw.export_path_reachable === true ? '通' : '不通') +
              '，网关状态查询' +
              (rcRaw.status_query_reachable === true ? '通' : '不通'),
          },
        ]
      : []),
    ...(args.serial_reset_configured === true
      ? [{ key: 'serial_reset_channel' as const, said: '已配置串口复位通道' }]
      : []),
  ];

  // Strictly read-only: `env_precheck` never confirms or performs cleanup.
  const report = await runEnvPrecheck({
    bed_id: bedId,
    layer,
    jumpHost,
    devices,
    profiles,
    ...(taken.readings.length ? { readings: taken.readings } : {}),
    ...(claimedResiduals.length ? { claimedResiduals } : {}),
    residualUserConfirmed: false,
    ...(unread.length ? { unread } : {}),
    ...(perCaseSkips.length ? { perCaseSkips } : {}),
    secrets,
  });
  // What this check answered for this jump host is Circle's own record of it, never taken from a later call
  if (how.record !== false && jumpHost?.host) {
    const host = jumpHost.host.toLowerCase();
    const saved = profiles.find(
      (one) => profileTarget(one) === host || one.host.toLowerCase() === host,
    );
    try {
      recordPrecheckAnswer(
        saved ? profileTarget(saved) : jumpHost.host,
        { bed_id: report.bed_id, layer: report.layer, ready: report.ready },
        { home: options.home() },
      );
    } catch {
      /* The answer is still given; without the record the step stays not confirmed */
    }
  }
  return {
    summary: formatEnvPrecheckReport(report),
    report,
    ...(taken.told.length ? { reads: taken.told } : {}),
    ...(left.length ? { reads_left_out: left } : {}),
  };
}

/** What became of an item he was shown that was not cleared, and why: still there, not known, or never typed to the device. */
export interface ItemOutcome {
  /** The item as the precheck listed it: the device, then the item. */
  item: string;
  state: 'still_there' | 'unknown' | 'not_sent';
  reason: string;
}

/** A line the model wrote that was not typed to the device, and why. */
export interface RefusedCommand {
  command: string;
  reason: string;
}

const CONTROL = /[\x00-\x1f\x7f]/;

/** An item he was shown: the device it is on and what it is, as the precheck listed them. */
interface ShownItem {
  device: string;
  item: string;
  line: string;
}

function shownItems(
  residuals: readonly ResidualDeviceObservation[],
  secrets: Record<string, string>,
): ShownItem[] {
  const seen = new Set<string>();
  const shown: ShownItem[] = [];
  for (const obs of residuals) {
    for (const raw of [
      ...(obs.knownLedgerItems ?? []),
      ...(obs.foreignItems ?? []),
    ]) {
      const item = collapse(raw);
      const line = residualItemLine(obs.device, raw, secrets);
      if (!item || !line || seen.has(line)) continue;
      seen.add(line);
      shown.push({ device: obs.device, item, line });
    }
  }
  return shown;
}

// A line that clears one item he was shown: a one-word verb, then the item exactly as it was listed, and nothing else.
const CLEARING_LINE = /^([A-Za-z][A-Za-z-]*) (.+)$/;

/**
 * What the model may type after he agrees is what he was shown, so each line it wrote is checked against the listed items:
 * the one that clears a listed item is kept, any other (an item he was not told of, a restart, a line with two commands in
 * it) is refused before it can reach a device.
 */
function checkClearingLines(
  commands: readonly string[],
  shown: readonly ShownItem[],
): {
  accepted: { command: string; entries: ShownItem[] }[];
  refused: RefusedCommand[];
} {
  const accepted: { command: string; entries: ShownItem[] }[] = [];
  const refused: RefusedCommand[] = [];
  for (const raw of commands) {
    const command = collapse(raw);
    if (CONTROL.test(raw.trim())) {
      refused.push({
        command,
        reason: '一行里不能带换行或控制字符，只能是一条命令',
      });
      continue;
    }
    const parts = CLEARING_LINE.exec(command);
    const entries = parts ? shown.filter((one) => one.item === parts[2]) : [];
    if (!entries.length) {
      refused.push({
        command,
        reason:
          '这一行清的不是向他说明过的哪一项（要写成「一个动词 + 说明过的那一项」），没有发到设备上',
      });
      continue;
    }
    accepted.push({ command, entries });
  }
  return { accepted, refused };
}

/** What is wrong with a line that only reads, or undefined: one line, and none of the words that can change a device. */
function readLineProblem(command: string): string | undefined {
  if (CONTROL.test(command))
    return '一行里不能带换行或控制字符，只能是一条命令';
  const lower = collapse(command).toLowerCase();
  const word = GENERIC_DESTRUCTIVE_WORDS.find((one) => standsIn(lower, one));
  return word
    ? '读设备的命令里不能带「' + word + '」这类会改设备状态的词'
    : undefined;
}

export async function runOnboardingResidualCleanup(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<{
  summary: string;
  cleared: string[];
  not_cleared: ItemOutcome[];
  refused: RefusedCommand[];
  report: EnvironmentPrecheckReport;
}> {
  const secrets = options.secrets();
  const profiles = safeProfileList(options);
  const bedId =
    typeof args.bed_id === 'string' && args.bed_id.trim()
      ? args.bed_id.trim()
      : 'unnamed-bed';
  const devices = parseDeviceConfigs(args.devices);
  const residuals = parseResidualObservations(args.residuals);
  const confirmed = args.confirmed === true;

  const report = await runEnvPrecheck({
    bed_id: bedId,
    layer: 'pre_dispatch_bed_6',
    devices,
    profiles,
    checkResiduals: async () => residuals,
    residualUserConfirmed: confirmed,
    secrets,
  });

  const terminalSession =
    typeof args.terminal_session === 'string'
      ? args.terminal_session.trim()
      : '';
  const cleanupCommands = Array.isArray(args.cleanup_commands)
    ? args.cleanup_commands.filter(
        (cmd): cmd is string =>
          typeof cmd === 'string' && cmd.trim().length > 0,
      )
    : [];
  const verifyCommand =
    typeof args.verify_command === 'string' ? args.verify_command.trim() : '';

  // What he was shown is what may be typed: the lines are checked against the listed items before anything is sent
  const shown = shownItems(residuals, secrets);
  const checked = checkClearingLines(cleanupCommands, shown);
  const refused: RefusedCommand[] = [...checked.refused];
  const outcomes = new Map<string, Omit<ItemOutcome, 'item'>>();
  const note = (
    lines: Iterable<string>,
    state: ItemOutcome['state'],
    reason: string,
  ): void => {
    for (const line of lines) outcomes.set(line, { state, reason });
  };

  /** Types the checked lines to the console, reads the device again, and returns the items that read no longer shows. */
  const clearThroughConsole = async (
    items: readonly string[],
  ): Promise<string[]> => {
    const nothingSent = (why: string): string[] => {
      note(items, 'not_sent', why + '，设备上什么都没收到');
      return [];
    };
    const terminal = options.terminal;
    if (!cleanupCommands.length) return nothingSent('没有给清理命令');
    if (!terminalSession)
      return nothingSent('没有给 terminal_session（要清的那台设备的终端）');
    if (isLocalTerminal(terminalSession))
      return nothingSent('那是你自己的终端标签页，不是设备的终端');
    if (!terminal) return nothingSent('这个界面里没有设备终端');
    if (!checked.accepted.length)
      return nothingSent('没有一条命令对得上向他说明过的清单');
    const verifyProblem = verifyCommand
      ? readLineProblem(verifyCommand)
      : undefined;
    if (verifyProblem)
      return nothingSent('verify_command 不行：' + verifyProblem);

    // Which device the console is: lines meant for one device never go to the console of another
    let host: string | undefined;
    try {
      host = (
        await terminal.request(
          context.sessionId,
          'read',
          { session: terminalSession, lines: 1 },
          context.signal,
        )
      ).host?.toLowerCase();
    } catch (error) {
      if (context.signal.aborted) throw error;
      return nothingSent(
        '终端 ' +
          terminalSession +
          ' 用不了：' +
          (error instanceof Error ? error.message : String(error)),
      );
    }
    const ties = host
      ? [...new Set(shown.map((one) => one.device))].map((device) => ({
          device,
          ...consoleOfDevice(device, host, devices, profiles),
        }))
      : [];
    const mine = new Set(
      ties.filter((one) => one.same).map((one) => one.device.toLowerCase()),
    );
    if (!mine.size) {
      const why = host
        ? '终端 ' +
          terminalSession +
          '（' +
          host +
          '）不是清单里这些设备的终端：' +
          ties
            .map((one) =>
              one.known.length
                ? one.device + ' 在 ' + one.known.join(' 或 ')
                : one.device + '（没有存着它的地址，不能确定）',
            )
            .join('；')
        : '终端 ' +
          terminalSession +
          ' 没有说它连的是哪个地址，不能确定它是不是清单里设备的终端';
      for (const one of checked.accepted)
        refused.push({
          command: one.command,
          reason: why + '，没有发到设备上',
        });
      return nothingSent(why);
    }

    const sendable: { command: string; entry: ShownItem }[] = [];
    for (const one of checked.accepted) {
      const entry = one.entries.find((e) => mine.has(e.device.toLowerCase()));
      if (entry) sendable.push({ command: one.command, entry });
      else
        refused.push({
          command: one.command,
          reason:
            '这一项在 ' +
            one.entries.map((e) => e.device).join('、') +
            ' 上，而终端 ' +
            terminalSession +
            ' 是 ' +
            [...mine].join('、') +
            ' 的，没有发到设备上',
        });
    }
    note(items, 'not_sent', '没有一条对得上它的命令发到设备上');
    if (!sendable.length) return [];

    // The first read, before anything is typed: what the device shows now. Without a read to compare with, a line missing
    // afterwards would prove nothing, and a device that cannot be read is not one to type to blind.
    const readDevice = async (): Promise<Set<string> | string> => {
      try {
        const read = await readThroughConsole(
          terminal,
          context.sessionId,
          terminalSession,
          verifyCommand,
          context.signal,
        );
        return 'unknown' in read
          ? read.unknown
          : new Set(read.printed.map(collapse));
      } catch (error) {
        if (context.signal.aborted) throw error;
        return error instanceof Error ? error.message : String(error);
      }
    };
    let before: Set<string> | undefined;
    if (verifyCommand) {
      const first = await readDevice();
      if (typeof first === 'string')
        return nothingSent(
          '清理之前没能读到设备现在有什么（' + first + '），先不往设备上打命令',
        );
      before = first;
    }

    const typed: ShownItem[] = [];
    for (const [index, one] of sendable.entries()) {
      try {
        await typeToConsole(
          terminal,
          context.sessionId,
          terminalSession,
          one.command,
          context.signal,
        );
      } catch (error) {
        if (context.signal.aborted) throw error;
        const why = error instanceof Error ? error.message : String(error);
        // What was typed before stays unread; this one may or may not have gone in; the rest were never typed
        note(
          [one.entry.line],
          'unknown',
          '发这一条命令时出错（' + why + '），不知道有没有打进去',
        );
        for (const rest of sendable.slice(index + 1))
          note(
            [rest.entry.line],
            'not_sent',
            '前面一条命令出错，这一条没有发（' + why + '）',
          );
        break;
      }
      typed.push(one.entry);
    }
    if (!before) {
      note(
        typed.map((one) => one.line),
        'unknown',
        '命令发出去了，但没有给 verify_command，清理之后没有再读设备，不知道清掉了没有',
      );
      return [];
    }
    if (!typed.length) return [];

    // The second read: cleared is what it showed before and no longer shows
    const second = await readDevice();
    if (typeof second === 'string') {
      note(
        typed.map((one) => one.line),
        'unknown',
        '命令发出去了，但清理之后再读设备没有读全：' + second,
      );
      return [];
    }
    const cleared: string[] = [];
    for (const one of typed) {
      if (!before.has(one.item))
        note(
          [one.line],
          'unknown',
          '命令发出去了，但第一次读设备就没有看到这一行，再读也说明不了它清掉没有',
        );
      else if (second.has(one.item))
        note([one.line], 'still_there', '命令发出去了，再读设备它还在');
      else cleared.push(one.line);
    }
    return cleared;
  };

  try {
    const plan = await executeResidualCleanup(report, clearThroughConsole);
    const cleared = new Set(plan.cleared);
    const clean = (text: string): string => redactSecrets(text, secrets);
    const notCleared: ItemOutcome[] = plan.itemsToClear
      .filter((item) => !cleared.has(item))
      .map((item) => ({
        item,
        ...(outcomes.get(item) ?? {
          state: 'not_sent' as const,
          reason: '设备上什么都没收到',
        }),
      }));
    const refusedClean = refused.map((one) => ({
      command: clean(one.command),
      reason: one.reason,
    }));
    const said: Record<ItemOutcome['state'], string> = {
      still_there: '还在',
      unknown: '不知道',
      not_sent: '没有清',
    };
    const summary = [
      formatEnvPrecheckReport(report),
      ...(plan.itemsToClear.length
        ? [
            '清理结果：',
            ...plan.cleared.map(
              (item) => '- 已清掉（清理后再读设备已经没有）：' + item,
            ),
            ...notCleared.map(
              (one) =>
                '- ' +
                said[one.state] +
                '：' +
                one.item +
                '（' +
                one.reason +
                '）',
            ),
          ]
        : []),
      ...(refusedClean.length
        ? [
            '没有发到设备上的命令：',
            ...refusedClean.map(
              (one) => '- ' + one.command + '（' + one.reason + '）',
            ),
          ]
        : []),
    ].join('\n');
    return {
      summary,
      cleared: plan.cleared,
      not_cleared: notCleared,
      refused: refusedClean,
      report,
    };
  } catch (error) {
    throw new Error(safeErrorLabel(error, secrets));
  }
}

/** What became of the listing a confirmed scan was to keep: kept, with what it holds, or why it was not. */
export interface ConfirmedListingOutcome {
  recorded: boolean;
  host?: string;
  items?: number;
  confirmed_at?: number;
  reason?: string;
}

/**
 * Why a scan that a person typed has no console to read through: no console of the conversation sits on the endpoint, or
 * the interface has no device terminals at all. The words for it are part of the scan's own disclosure and live here, not
 * in the terminal interface, whose own words are English.
 */
export type TypedScanWithoutConsole =
  'no_console_on_endpoint' | 'no_device_terminals';

export async function runOnboardingForeignScan(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context: ToolContext,
  /** Where a person typed the command and there is no console to read through: which of the two cases it is. */
  typedWithout?: TypedScanWithoutConsole,
): Promise<{
  report: Awaited<ReturnType<typeof foreignActivityScan>>;
  gate: ReturnType<typeof gateForeignActivity>;
  checkpoint?: OnboardingCheckpointRecord;
  /** Present where his word on this scan was to keep what it read as the listing he confirmed for the host. */
  baseline?: ConfirmedListingOutcome;
}> {
  const secrets = options.secrets();
  const endpoint =
    typeof args.endpoint === 'string' ? args.endpoint.trim() : '';
  if (!endpoint) throw new Error('endpoint is required');
  const terminalSession =
    typeof args.terminal_session === 'string'
      ? args.terminal_session.trim()
      : '';
  const probes = Array.isArray(args.probes)
    ? args.probes.filter((p): p is string => typeof p === 'string')
    : undefined;
  const ignoreUsers = Array.isArray(args.ignore_users)
    ? args.ignore_users.filter((u): u is string => typeof u === 'string')
    : undefined;
  const ignoreProcesses = Array.isArray(args.ignore_processes)
    ? args.ignore_processes.filter((p): p is string => typeof p === 'string')
    : undefined;
  const observed: ForeignActivityItem[] = [];
  const validKinds = new Set<ForeignActivityKind>([
    'process',
    'session',
    'lock',
    'gateway',
  ]);
  if (Array.isArray(args.observed)) {
    for (const raw of args.observed) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      const kind = validKinds.has(item.kind as ForeignActivityKind)
        ? (item.kind as ForeignActivityKind)
        : 'process';
      const summary = typeof item.summary === 'string' ? item.summary : '';
      const detail = typeof item.detail === 'string' ? item.detail : '';
      if (!summary && !detail) continue;
      observed.push({
        kind,
        summary: summary || detail,
        detail: detail || summary,
        ...(typeof item.pid === 'number' ? { pid: item.pid } : {}),
        ...(typeof item.user === 'string' ? { user: item.user } : {}),
      });
    }
  }

  // Circle reads through a console of this conversation that the model names; without one nothing is looked at, and what the
  // model says it saw stays its own claim
  let unreadReason: string | undefined;
  let runReadOnly: ((command: string) => Promise<string>) | undefined;
  // The host the console sits on, as the console names it: the listing he confirmed belongs to that host
  let consoleHost: string | undefined;
  const terminal = options.terminal;
  if (!terminalSession)
    unreadReason =
      typedWithout === 'no_console_on_endpoint'
        ? '这个对话里没有已连接到 ' +
          endpoint +
          ' 的终端：先用 /terminals 连上它，再输入这条命令'
        : typedWithout === 'no_device_terminals'
          ? '这个界面里没有设备终端'
          : '没有给 terminal_session：要用对话里已经连上这套环境的终端来读（先 terminal_connect，再把它的编号给扫描）';
  else if (isLocalTerminal(terminalSession))
    unreadReason = '那是你自己的终端标签页，不是这套环境的设备终端';
  else if (!terminal) unreadReason = '这个界面里没有设备终端';
  else {
    // Which environment the console is on: a read of another one says nothing of this one. An endpoint that is no plain
    // address (a URL) cannot be compared with a console, and is taken as the model gave it.
    try {
      const host = (
        await terminal.request(
          context.sessionId,
          'read',
          { session: terminalSession, lines: 1 },
          context.signal,
        )
      ).host?.toLowerCase();
      consoleHost = host;
      const wanted = endpointTargets(endpoint);
      if (host && wanted.length && !wanted.includes(host))
        unreadReason =
          '终端 ' +
          terminalSession +
          ' 连的是 ' +
          host +
          '，不是 ' +
          endpoint +
          '：要读这套环境，得用连着它的那个终端';
    } catch (error) {
      if (context.signal.aborted) throw error;
      unreadReason =
        '读取时出错：' +
        (error instanceof Error ? error.message : String(error));
    }
    if (!unreadReason)
      runReadOnly = async (command) => {
        const read = await readThroughConsole(
          terminal,
          context.sessionId,
          terminalSession,
          command,
          context.signal,
        );
        if ('unknown' in read) throw new Error(read.unknown);
        return read.printed.join('\n');
      };
  }

  // What he last confirmed for this host, kept by Circle: a call has no say in it. Where the console names no host, the
  // endpoint as given names it.
  const listingOf = consoleHost ?? endpoint;
  const confirmedBefore = runReadOnly
    ? loadForeignBaseline(listingOf, options.home())
    : undefined;
  let readNow: ReadActivity[] | undefined;
  const report = await foreignActivityScan({
    endpoint,
    ...(probes ? { probes } : {}),
    ...(observed.length ? { observed } : {}),
    ...(ignoreUsers ? { ignoreUsers } : {}),
    ...(ignoreProcesses ? { ignoreProcesses } : {}),
    ...(runReadOnly ? { runReadOnly } : { unreadReason }),
    ...(confirmedBefore ? { baseline: baselineOf(confirmedBefore) } : {}),
    onRead: (read) => {
      readNow = read;
    },
    secrets,
    signal: context.signal,
  });

  const confirmed = args.confirmed === true;
  const gate = gateForeignActivity(report, { confirmed });
  let checkpoint: OnboardingCheckpointRecord | undefined;
  if (args.save_checkpoint !== false) {
    checkpoint = applyForeignActivityCheckpointGate(endpoint, report, {
      home: options.home(),
      confirmed,
    }).checkpoint;
  }
  // His word (the card that a call saying confirmed raises) on a scan that read the environment is the only thing that keeps
  // a listing: what the scan read, so that the next scan asks him only about what is new
  let baseline: ConfirmedListingOutcome | undefined;
  if (confirmed && report.looked && readNow) {
    try {
      const saved = saveForeignBaseline(listingOf, readNow, options.home());
      baseline = {
        recorded: true,
        host: saved.host,
        items: saved.items.length,
        confirmed_at: saved.confirmed_at,
      };
    } catch (error) {
      baseline = {
        recorded: false,
        reason:
          '没能记下他确认的名单：' +
          (error instanceof Error ? error.name : '写文件出错'),
      };
    }
  }

  return {
    report,
    gate,
    ...(checkpoint ? { checkpoint } : {}),
    ...(baseline ? { baseline } : {}),
  };
}

/** Lists all persisted onboarding checkpoints in `home`, sorted newest first. */
export function listOnboardingCheckpoints(
  home: string,
): OnboardingCheckpointRecord[] {
  const dir = onboardingCheckpointDir(home);
  if (!existsSync(dir)) return [];
  const items: OnboardingCheckpointRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = readJson(join(dir, name)) as { bed_endpoint?: unknown };
      if (typeof raw?.bed_endpoint !== 'string') continue;
      const loaded = loadOnboardingCheckpoint(raw.bed_endpoint, home);
      if (loaded) items.push(loaded);
    } catch {
      /* Ignore unreadable entry */
    }
  }
  items.sort((a, b) => b.updated_at - a.updated_at);
  return items;
}

/** One terminal of a conversation, as `terminal_sessions` lists it. */
export interface ListedConsole {
  id: string;
  name: string;
  transport: string;
  /** `host:port`, lower case. */
  target: string;
  /** Connected, not still connecting and not ended. */
  ready: boolean;
}

/**
 * The terminals a `terminal_sessions` answer lists, from its first block: `- t1 · jump-host · ssh 192.0.2.50:22 · quiet 1s`. A
 * line that does not read so, such as `- none`, is no terminal; the person's own tabs (`local:`) are left out.
 */
export function parseConsoleList(text: string): ListedConsole[] {
  const head = '### Terminals\n';
  const at = text.indexOf(head);
  if (at < 0) return [];
  const rest = text.slice(at + head.length);
  const end = rest.indexOf('\n### ');
  const consoles: ListedConsole[] = [];
  for (const line of (end < 0 ? rest : rest.slice(0, end)).split('\n')) {
    if (!line.startsWith('- ')) continue;
    const [id, name, where, ...state] = line.slice(2).split(' · ');
    if (!id || !name || !where || isLocalTerminal(id)) continue;
    const [transport, target] = where.split(' ');
    if (!transport || !target) continue;
    consoles.push({
      id,
      name,
      transport,
      target: target.toLowerCase(),
      ready: !/^(?:connecting|closed|error)\b/.test(state.join(' · ')),
    });
  }
  return consoles;
}

/** What Circle can tell of its terminals now: the list, or why it cannot be read. */
async function consolesOf(
  terminal: TerminalPort | undefined,
  conversation: string,
  signal: AbortSignal,
): Promise<ListedConsole[] | { why: string }> {
  if (!terminal) return { why: '这个界面里没有设备终端' };
  try {
    return parseConsoleList(
      (await terminal.request(conversation, 'sessions', {}, signal)).text,
    );
  } catch (error) {
    if (signal.aborted) throw error;
    return { why: '读这个对话里的终端清单时出错' };
  }
}

/** What Circle itself holds of a step or a device: it is so, with what shows it, or it is not told, and why. */
type Held =
  | { confirmed: true; reason: string; console?: ListedConsole }
  | { confirmed: false; reason: string };

const NOT_READ_BY_CIRCLE: Record<string, string> = {
  gateway_install: '跳板机上装的上机验证程序',
  topology_diff: 'Hub 一侧对设备清单和要求的核对',
  register_acquire: 'Hub 一侧自动化环境管理组件的登记和预订',
};

/** The steps Circle can tell from what it holds, each by what that is; any other step is the model's word alone. */
async function holdsStep(
  step: Exclude<OnboardingStep, 'done'>,
  endpoint: string,
  record: OnboardingCheckpointRecord | undefined,
  consoles: () => Promise<ListedConsole[] | { why: string }>,
): Promise<Held> {
  const unconfirmed = (fact: string, next: string): Held => ({
    confirmed: false,
    reason: `未确认：${fact}，这一步只记下了模型的说法。下一步：${next}。`,
  });
  if (step === 'jump_connect') {
    const listed = await consoles();
    if ('why' in listed)
      return unconfirmed(
        `${listed.why}，Circle 不能确定有没有连上 ${endpoint}`,
        '在有设备终端的界面里连上它，再记这一步',
      );
    const wanted = endpointTargets(endpoint);
    const hit = listed.find((one) => one.ready && wanted.includes(one.target));
    return hit
      ? {
          confirmed: true,
          reason: `终端 ${hit.id}（${hit.name}）连着 ${hit.target}`,
          console: hit,
        }
      : unconfirmed(
          `这个对话里没有已连上 ${endpoint} 的终端`,
          '先用 terminal_connect 连上它，再记这一步',
        );
  }
  if (step === 'device_reachability') {
    const states = Object.entries(record?.device_states ?? {});
    if (!states.length)
      return unconfirmed(
        '记录里没有列出设备（begin_or_resume 的 devices），Circle 不知道这一步要看哪几台',
        '先用 begin_or_resume 的 devices 列出设备，连上它们并用 record_device 记下，再记这一步',
      );
    const not = states
      .filter(([, state]) => state.status !== 'reachable')
      .map(([device]) => device);
    return not.length
      ? unconfirmed(
          `记录里的设备 ${not.join('、')} 还没有经 Circle 自己的终端确认连得上（共 ${states.length} 台，已确认 ${states.length - not.length} 台）`,
          '用 terminal_connect 连上它们，用 record_device 记下，再记这一步',
        )
      : {
          confirmed: true,
          reason: `记录里的 ${states.length} 台设备都经 Circle 自己的终端确认连得上`,
        };
  }
  if (step === 'precheck') {
    const last = record?.last_precheck;
    if (!last)
      return unconfirmed(
        `Circle 没有为 ${endpoint} 跑过环境预检查`,
        '先用 env_precheck 检查这套环境（jump_host 写这台跳板机），它答可继续以后再记这一步',
      );
    const ran = `Circle 为 ${endpoint} 跑的最近一次环境预检查（${whenText(last.at)}，环境 ${last.bed_id}）`;
    return last.ready
      ? { confirmed: true, reason: ran + '答的是可继续' }
      : unconfirmed(
          ran + '答的是尚有阻断项',
          '按它列出的处理，再用 env_precheck 检查一次，它答可继续以后再记这一步',
        );
  }
  return unconfirmed(
    `这一步做在 Circle 读不到的地方（${NOT_READ_BY_CIRCLE[step] ?? '别处'}），Circle 自己没有读过`,
    '由读得到它的一侧来确认；在这里它不算做完',
  );
}

export async function runOnboardingCheckpointAction(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context?: ToolContext,
): Promise<Record<string, unknown>> {
  const home = options.home();
  const secrets = options.secrets();
  const action =
    typeof args.action === 'string' &&
    ONBOARDING_CHECKPOINT_ACTIONS.includes(
      args.action as (typeof ONBOARDING_CHECKPOINT_ACTIONS)[number],
    )
      ? (args.action as (typeof ONBOARDING_CHECKPOINT_ACTIONS)[number])
      : 'load';
  const endpoint =
    typeof args.bed_endpoint === 'string' ? args.bed_endpoint.trim() : '';
  const devices = Array.isArray(args.devices)
    ? args.devices.filter(
        (d): d is string => typeof d === 'string' && d.trim().length > 0,
      )
    : undefined;
  // What Circle holds is read from its own terminals, once for a call, and only where the call needs it
  let listing: Promise<ListedConsole[] | { why: string }> | undefined;
  const consoles = (): Promise<ListedConsole[] | { why: string }> =>
    (listing ??= context
      ? consolesOf(options.terminal, context.sessionId, context.signal)
      : Promise.resolve({ why: '这次调用没有对话，读不到终端' }));

  if (!endpoint) {
    if (action === 'load') {
      return {
        checkpoint_dir: onboardingCheckpointDir(home),
        checkpoints: listOnboardingCheckpoints(home),
      };
    }
    throw new Error('bed_endpoint is required');
  }

  if (action === 'load') {
    const existing = loadOnboardingCheckpoint(endpoint, home);
    if (!existing) return { found: false, bed_endpoint: endpoint };
    return {
      found: true,
      contract: toOnboardingCheckpointContract(existing),
      checkpoint: existing,
      unconfirmed: unconfirmedOf(existing),
      ...(devices
        ? { pending_devices: pendingOnboardingDevices(existing, devices) }
        : {}),
    };
  }

  if (action === 'pending_devices') {
    const existing = loadOnboardingCheckpoint(endpoint, home);
    if (!existing) return { found: false, pending_devices: devices ?? [] };
    return {
      found: true,
      pending_devices: pendingOnboardingDevices(existing, devices ?? []),
      checkpoint: existing,
      unconfirmed: unconfirmedOf(existing),
    };
  }

  if (action === 'begin_or_resume') {
    const { checkpoint, resumed } = beginOrResumeOnboarding(endpoint, {
      home,
      sessionId: context?.sessionId,
      devices,
    });
    return {
      resumed,
      contract: toOnboardingCheckpointContract(checkpoint),
      checkpoint,
      unconfirmed: unconfirmedOf(checkpoint),
      ...(devices
        ? { pending_devices: pendingOnboardingDevices(checkpoint, devices) }
        : {}),
    };
  }

  if (action === 'complete_step') {
    const stepRaw = typeof args.step === 'string' ? args.step.trim() : '';
    const validStep = ONBOARDING_STEPS.slice(0, -1).includes(
      stepRaw as Exclude<OnboardingStep, 'done'>,
    );
    if (!validStep) {
      throw new Error(`invalid onboarding step: ${stepRaw}`);
    }
    const step = stepRaw as Exclude<OnboardingStep, 'done'>;
    const rawRules =
      args.rules_identity && typeof args.rules_identity === 'object'
        ? (args.rules_identity as Record<string, unknown>)
        : undefined;
    const rulesIdentity: RulesIdentity | undefined =
      rawRules && typeof rawRules.sha256 === 'string'
        ? {
            sha256: rawRules.sha256,
            ...(typeof rawRules.id === 'string' ? { id: rawRules.id } : {}),
            ...(typeof rawRules.version === 'string'
              ? { version: rawRules.version }
              : {}),
          }
        : undefined;
    // The scan step and the person's agreement to go on beside others are recorded by what happened, never by what the model
    // says: only foreign_activity_scan writes them, after a terminal answered and, where others are active, after the
    // person approved the call that carries confirmed: true
    if (step === 'foreign_scan')
      throw new Error(
        'foreign_scan is recorded by foreign_activity_scan itself, not here: it is done only when a scan read the environment through a terminal (give it terminal_session) and, where others are active, the person approved a scan call with confirmed: true',
      );
    if (typeof args.foreign_activity_confirmed === 'boolean')
      throw new Error(
        'foreign_activity_confirmed is recorded by foreign_activity_scan when the person approves a scan call with confirmed: true, not by complete_step',
      );
    // The other steps are done only on what Circle itself holds of them: its own terminal on the host, the devices it showed
    // reachable, the environment check it ran. Where it cannot tell, what the model said is kept as its word, as not
    // confirmed, and the step stays to be done.
    const before = loadOnboardingCheckpoint(endpoint, home);
    const held: Held = before?.completed_steps.includes(step)
      ? { confirmed: true, reason: '记录里这一步已经做完了，不再重复记' }
      : await holdsStep(step, endpoint, before, consoles);
    // The identity of the install is the one step's: it comes with the model's word of it, and is the gateway's only once
    // something Circle read says so
    const identity = step === 'gateway_install' ? rulesIdentity : undefined;
    const checkpoint = held.confirmed
      ? recordOnboardingStepCompleted(endpoint, step, {
          home,
          ...(identity ? { rulesIdentity: identity } : {}),
        })
      : recordOnboardingStepClaim(endpoint, step, {
          home,
          reason: held.reason,
          ...(identity ? { rulesIdentity: identity } : {}),
        });
    return {
      contract: toOnboardingCheckpointContract(checkpoint),
      checkpoint,
      recorded: {
        step,
        status: held.confirmed ? '已确认' : '未确认',
        reason: held.reason,
      },
      unconfirmed: unconfirmedOf(checkpoint),
    };
  }

  // action === 'record_device'
  const device = typeof args.device === 'string' ? args.device.trim() : '';
  if (!device) throw new Error('device is required for record_device');
  const status = DEVICE_STATUSES.includes(
    args.status as DeviceReachabilityStatus,
  )
    ? (args.status as DeviceReachabilityStatus)
    : 'unknown';
  const claim = {
    status,
    ...(typeof args.target === 'string' ? { target: args.target } : {}),
    ...(typeof args.detail === 'string' ? { detail: args.detail } : {}),
  };
  let checkpoint: OnboardingCheckpointRecord;
  let recorded: { device: string; status: string; reason: string };
  if (status === 'pending') {
    // That a device is still to be reached claims nothing done
    checkpoint = recordOnboardingDeviceProbe(endpoint, device, claim, {
      home,
      secrets,
    });
    recorded = { device, status: '已确认', reason: '这台设备还要连' };
  } else {
    // A device is reachable where Circle's own terminal sits on its address, which is the saved profile's and never the call's
    const profile = findProfile(safeProfileList(options), device);
    const listed = profile ? await consoles() : undefined;
    const hit =
      profile && listed && !('why' in listed)
        ? listed.find(
            (one) => one.ready && one.target === profileTarget(profile),
          )
        : undefined;
    if (hit) {
      checkpoint = recordOnboardingDeviceProbe(
        endpoint,
        device,
        {
          status: 'reachable',
          target: hit.target,
          ...(claim.detail ? { detail: claim.detail } : {}),
        },
        { home, secrets },
      );
      recorded = {
        device,
        status: '已确认',
        reason:
          `终端 ${hit.id}（${hit.name}）连着 ${hit.target}` +
          (status === 'reachable'
            ? ''
            : `；模型说的是 ${status}，以 Circle 自己的终端为准`),
      };
    } else {
      const reason = !profile
        ? `未确认：Circle 没有存着名叫 ${device} 的设备配置，不知道凭哪个地址去认它的终端，只记下了模型的说法（${status}）。下一步：先用 terminal_profile_save 存下它，连上以后再记。`
        : listed && 'why' in listed
          ? `未确认：${listed.why}，Circle 不能确定设备 ${device}（${profileTarget(profile)}）连不连得上，只记下了模型的说法（${status}）。下一步：在有设备终端的界面里连上它，再记。`
          : `未确认：这个对话里没有已连上设备 ${device}（${profileTarget(profile)}）的终端，只记下了模型的说法（${status}）。下一步：先用 terminal_connect 连上它，再记。`;
      checkpoint = recordOnboardingDeviceClaim(endpoint, device, claim, {
        home,
        secrets,
        reason,
      });
      recorded = { device, status: '未确认', reason };
    }
  }
  return {
    contract: toOnboardingCheckpointContract(checkpoint),
    checkpoint,
    recorded,
    unconfirmed: unconfirmedOf(checkpoint),
    ...(devices
      ? { pending_devices: pendingOnboardingDevices(checkpoint, devices) }
      : {}),
  };
}

/** Circle's built-in onboarding tools wiring env_precheck, foreign_activity, and onboarding_checkpoint. */
export function onboardingTools(options: OnboardingToolsOptions): Tool[] {
  return [
    {
      name: 'env_precheck',
      description: loadToolPrompt('env_precheck'),
      effect: 'read',
      // A call that has Circle type lines to a console is no read: it asks as a line typed to a device does, and read-only mode
      // refuses it
      callEffect: (args) =>
        Array.isArray(args.reads) && args.reads.length ? 'unknown' : 'read',
      // What a line says is what is typed: no secret or variable is put into it
      variables: false,
      subagents: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['bed_id'],
        properties: {
          bed_id: {
            type: 'string',
            description: 'Environment or bed identifier',
          },
          layer: {
            type: 'string',
            enum: [...PRECHECK_LAYERS],
            description: 'Precheck layer to evaluate',
          },
          jump_host: {
            type: 'object',
            description:
              "The jump host: host, user, credential_ref, key_path. Whether its host key is trusted is read from Circle's own record of the keys the person trusted when he connected; a host_key_trusted in the call is not looked at.",
          },
          devices: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Devices with name, management_ip, credential_ref, profile_name, expected_build',
          },
          serial_reset_configured: {
            type: 'boolean',
            description:
              'Your claim that a serial reset channel is set up. Circle has none to read, so a claim makes the item not known and the check not ready; leave it out and the item is listed as not configured.',
          },
          result_channel: {
            type: 'object',
            description:
              'Your claim about the result channel (export_path_reachable, status_query_reachable). Circle does not probe it, so a claim makes the item not known and the check not ready.',
          },
          auto_fix_checks: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Your claim about the runner mirror, the rules identity, the run template or the function contract (key, ok, evidence). Circle reads none of them, so each claim is listed as not known and the check is not ready.',
          },
          reads: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                item: { type: 'string', enum: [...READ_ITEMS] },
                terminal_session: { type: 'string' },
                command: { type: 'string' },
                device: { type: 'string' },
                expect: { type: 'string' },
              },
              required: ['item', 'terminal_session', 'command'],
            },
            description:
              "What Circle is to read itself, through a console of this conversation, one line each. item: framework_mirror, framework_projection, excel_template, excel_contract, result_channel (read on the jump host: its console, and a line that only reads, such as ls or cat) or residual_config (read on a device: its console, device the name of its saved profile, and a view line starting with show or display whose printout is what the device holds from before, nothing for none). expect: the text the printout must contain, for the items on the jump host. The line and the text are yours: the answer says so and lists these items as not confirmed. A line Circle's own rules do not class as only reading is not typed, and its item stays not known. The call asks like a line typed to a device.",
          },
          check_residuals: {
            type: 'boolean',
            description:
              'No longer needed: every device of the check is listed as not known until a line in reads has read it. Asking changes nothing.',
          },
          residuals: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                device: { type: 'string' },
                foreign_items: { type: 'array', items: { type: 'string' } },
                known_ledger_items: {
                  type: 'array',
                  items: { type: 'string' },
                },
              },
            },
            description:
              'What you say the devices hold from before, one entry per device with its name: the items are listed to be cleared, as what you said. It reads no device, and an empty list is not a reading: only a line in reads that Circle typed to the device does.',
          },
          per_case_skips: {
            type: 'array',
            items: { type: 'object' },
          },
        },
      },
      async run(args, context) {
        const result = await runOnboardingPrecheck(options, args, context);
        return JSON.stringify(result, null, 2);
      },
    },
    {
      name: 'env_residual_cleanup',
      description: loadToolPrompt('env_residual_cleanup'),
      effect: 'write',
      personApproval: true,
      subagents: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['bed_id', 'residuals', 'confirmed'],
        properties: {
          bed_id: { type: 'string' },
          devices: { type: 'array', items: { type: 'object' } },
          residuals: {
            type: 'array',
            items: { type: 'object' },
            description: 'Disclosed per-device residual items to clear',
          },
          confirmed: {
            type: 'boolean',
            description:
              'Explicit user confirmation after disclosing all residuals',
          },
          terminal_session: {
            type: 'string',
            description:
              "The console of the device to clear, such as t1: it must be that device's own console. Without one nothing is typed.",
          },
          cleanup_commands: {
            type: 'array',
            items: { type: 'string' },
            description:
              'The lines to type after approval, one per listed item: a one-word verb, then the item exactly as listed in residuals. Any other line is refused and never typed.',
          },
          verify_command: {
            type: 'string',
            description:
              'A read-only line that prints what the device holds, such as its configuration. It is typed after the cleanup lines, and an item is reported as cleared only when this second read no longer shows it. Without it nothing is reported as cleared.',
          },
        },
      },
      async run(args, context) {
        const result = await runOnboardingResidualCleanup(
          options,
          args,
          context,
        );
        return JSON.stringify(result, null, 2);
      },
    },
    {
      name: 'foreign_activity_scan',
      description: loadToolPrompt('foreign_activity_scan'),
      effect: 'read',
      callEffect: (args) => (args.confirmed === true ? 'write' : 'read'),
      personConfirmation: (args) => args.confirmed === true,
      subagents: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['endpoint'],
        properties: {
          endpoint: {
            type: 'string',
            description: 'Jump host or testbed endpoint',
          },
          terminal_session: {
            type: 'string',
            description:
              'The console of this conversation, such as t1, that is connected to the environment: the scan reads through it. Without one nothing is looked at and the scan says so.',
          },
          probes: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Strictly read-only probe commands (ps, who, w, last, ls, lsof, pgrep, ss, netstat)',
          },
          observed: {
            type: 'array',
            items: { type: 'object' },
            description:
              'What you saw yourself and report: shown as your claim, it never counts as a read by the scan',
          },
          ignore_users: {
            type: 'array',
            items: { type: 'string' },
            description:
              "Users you would leave out of the scan. They are listed all the same, marked as asked to leave out, and still count as others' activity: only the person's word lets onboarding go on. The console's own login is told apart by the console, not by this.",
          },
          ignore_processes: {
            type: 'array',
            items: { type: 'string' },
            description:
              "Program names you would leave out of the scan. They are listed all the same, marked as asked to leave out, and still count as others' activity.",
          },
          confirmed: {
            type: 'boolean',
            description:
              'Set true only after user confirms proceeding despite foreign activity',
          },
          save_checkpoint: { type: 'boolean' },
        },
      },
      async run(args, context) {
        const result = await runOnboardingForeignScan(options, args, context);
        return JSON.stringify(result, null, 2);
      },
    },
    {
      name: 'onboarding_checkpoint',
      description: loadToolPrompt('onboarding_checkpoint'),
      effect: 'write',
      callEffect: (args) =>
        args.action === 'load' || args.action === 'pending_devices'
          ? 'read'
          : 'write',
      personConfirmation: (args) => args.foreign_activity_confirmed === true,
      subagents: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'bed_endpoint'],
        properties: {
          action: {
            type: 'string',
            enum: [...ONBOARDING_CHECKPOINT_ACTIONS],
          },
          bed_endpoint: { type: 'string' },
          devices: { type: 'array', items: { type: 'string' } },
          step: {
            type: 'string',
            enum: ONBOARDING_STEPS.slice(0, -1),
          },
          rules_identity: {
            type: 'object',
            description:
              "With gateway_install: the identity of the rules you installed (sha256, id, version). It is your word and is kept as such: it is the gateway's in the record only where something Circle read says so, which nothing does today.",
          },
          foreign_activity_confirmed: {
            type: 'boolean',
            description:
              'Refused: the agreement to go on beside others is recorded by foreign_activity_scan, not by this tool',
          },
          device: { type: 'string' },
          status: { type: 'string', enum: [...DEVICE_STATUSES] },
          target: {
            type: 'string',
            description:
              "Where you say the device is. Circle does not go by it: a device is reachable in the record only where a terminal of this conversation sits on the address of the device's saved profile.",
          },
          detail: { type: 'string' },
        },
      },
      async run(args, context) {
        const result = await runOnboardingCheckpointAction(
          options,
          args,
          context,
        );
        return JSON.stringify(result, null, 2);
      },
    },
  ];
}

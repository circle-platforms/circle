import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  executeResidualCleanup,
  formatEnvPrecheckReport,
  PRECHECK_LAYERS,
  runEnvPrecheck,
  type AutoFixCandidateInput,
  type AutoFixCheckSpec,
  type DeviceCheckConfig,
  type EnvironmentPrecheckReport,
  type JumpHostCheckConfig,
  type PerCaseSkipEntry,
  type PrecheckLayer,
  type ResidualDeviceObservation,
} from './env_precheck.js';
import {
  foreignActivityScan,
  gateForeignActivity,
  type ForeignActivityItem,
  type ForeignActivityKind,
} from './foreign_activity.js';
import {
  applyForeignActivityCheckpointGate,
  beginOrResumeOnboarding,
  loadOnboardingCheckpoint,
  ONBOARDING_STEPS,
  onboardingCheckpointDir,
  pendingOnboardingDevices,
  recordOnboardingDeviceProbe,
  recordOnboardingStepCompleted,
  toOnboardingCheckpointContract,
  type DeviceReachabilityStatus,
  type OnboardingCheckpointRecord,
  type OnboardingStep,
  type RulesIdentity,
} from './onboarding_checkpoint.js';
import { redactSecrets } from './secrets.js';
import { readJson } from './settings.js';
import { loadToolPrompt } from './system_prompt.js';
import { TrustedHostKeys } from './terminal/hostkeys.js';
import {
  loadProfiles,
  profileTarget,
  type TerminalProfile,
} from './terminal/profiles.js';
import type { TerminalPort } from './terminal/tools.js';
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
  const explicitTrusted =
    typeof raw?.host_key_trusted === 'boolean'
      ? raw.host_key_trusted
      : undefined;
  const hostKeyTrusted =
    explicitTrusted !== undefined
      ? explicitTrusted
      : host
        ? hostkeys.hasHost(host)
        : false;
  if (!raw && !matchedProfile) return undefined;
  return {
    ...(host ? { host } : {}),
    ...(user ? { user } : {}),
    ...(credentialRef ? { credentialRef } : {}),
    ...(keyPath ? { keyPath } : {}),
    hostKeyTrusted,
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

function parseAutoFixChecks(raw: unknown): AutoFixCheckSpec[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<AutoFixCandidateInput['key']>([
    'framework_mirror',
    'framework_projection',
    'excel_template',
    'excel_contract',
  ]);
  const specs: AutoFixCheckSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === 'string' ? obj.key : '';
    if (!allowed.has(key as AutoFixCandidateInput['key'])) continue;
    const ok = obj.ok === true;
    const evidence = typeof obj.evidence === 'string' ? obj.evidence : '';
    specs.push({
      key: key as AutoFixCandidateInput['key'],
      check: async () => ({
        ok,
        evidence: evidence || (ok ? '检查通过' : '需要修复'),
      }),
    });
  }
  return specs;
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

async function runTerminalCommand(
  terminal: TerminalPort,
  session: string,
  command: string,
  signal: AbortSignal,
): Promise<string> {
  const sent = await terminal.request(
    session,
    'send',
    { session, text: command, enter: true },
    signal,
  );
  return sent.text;
}

export async function runOnboardingPrecheck(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  _context?: ToolContext,
): Promise<{ summary: string; report: EnvironmentPrecheckReport }> {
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
  const residuals = parseResidualObservations(args.residuals);
  const autoFixChecks = parseAutoFixChecks(args.auto_fix_checks);
  const perCaseSkips = parsePerCaseSkips(args.per_case_skips);

  // Strictly read-only: `env_precheck` never confirms or performs cleanup.
  const report = await runEnvPrecheck({
    bed_id: bedId,
    layer,
    jumpHost,
    devices,
    profiles,
    serialResetConfigured: args.serial_reset_configured === true,
    ...(rcRaw
      ? {
          checkResultChannel: async () => ({
            exportPathReachable: rcRaw.export_path_reachable === true,
            statusQueryReachable: rcRaw.status_query_reachable === true,
          }),
        }
      : {}),
    ...(autoFixChecks.length ? { autoFixChecks } : {}),
    ...(residuals.length > 0 || args.check_residuals === true
      ? { checkResiduals: async () => residuals }
      : {}),
    residualUserConfirmed: false,
    ...(perCaseSkips.length ? { perCaseSkips } : {}),
    secrets,
  });
  return {
    summary: formatEnvPrecheckReport(report),
    report,
  };
}

export async function runOnboardingResidualCleanup(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<{
  summary: string;
  cleared: string[];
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

  try {
    const plan = await executeResidualCleanup(report, async () => {
      if (terminalSession && cleanupCommands.length > 0) {
        if (!options.terminal) {
          throw new Error('ENV_PRECHECK_NO_TERMINAL_PORT');
        }
        for (const cmd of cleanupCommands) {
          await runTerminalCommand(
            options.terminal,
            terminalSession,
            cmd,
            context.signal,
          );
        }
      }
    });
    return {
      summary: formatEnvPrecheckReport(report),
      cleared: plan.cleared,
      report,
    };
  } catch (error) {
    throw new Error(safeErrorLabel(error, secrets));
  }
}

export async function runOnboardingForeignScan(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context: ToolContext,
): Promise<{
  report: Awaited<ReturnType<typeof foreignActivityScan>>;
  gate: ReturnType<typeof gateForeignActivity>;
  checkpoint?: OnboardingCheckpointRecord;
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

  const report = await foreignActivityScan({
    endpoint,
    ...(probes ? { probes } : {}),
    ...(observed.length ? { observed } : {}),
    ...(ignoreUsers ? { ignoreUsers } : {}),
    ...(ignoreProcesses ? { ignoreProcesses } : {}),
    ...(terminalSession && options.terminal
      ? {
          runReadOnly: (command) =>
            runTerminalCommand(
              options.terminal!,
              terminalSession,
              command,
              context.signal,
            ),
        }
      : {}),
    secrets,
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

  return { report, gate, ...(checkpoint ? { checkpoint } : {}) };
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

export function runOnboardingCheckpointAction(
  options: OnboardingToolsOptions,
  args: Record<string, unknown>,
  context?: ToolContext,
): Record<string, unknown> {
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
    const checkpoint = recordOnboardingStepCompleted(endpoint, step, {
      home,
      ...(rulesIdentity ? { rulesIdentity } : {}),
      ...(typeof args.foreign_activity_confirmed === 'boolean'
        ? { foreignActivityConfirmed: args.foreign_activity_confirmed }
        : {}),
    });
    return {
      contract: toOnboardingCheckpointContract(checkpoint),
      checkpoint,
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
  const checkpoint = recordOnboardingDeviceProbe(
    endpoint,
    device,
    {
      status,
      ...(typeof args.target === 'string' ? { target: args.target } : {}),
      ...(typeof args.detail === 'string' ? { detail: args.detail } : {}),
    },
    { home, secrets },
  );
  return {
    contract: toOnboardingCheckpointContract(checkpoint),
    checkpoint,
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
              'Jump host host, user, credential_ref, key_path, host_key_trusted',
          },
          devices: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Devices with name, management_ip, credential_ref, profile_name, expected_build',
          },
          serial_reset_configured: { type: 'boolean' },
          result_channel: {
            type: 'object',
            description:
              'Result channel reachability probes: export_path_reachable, status_query_reachable',
          },
          auto_fix_checks: {
            type: 'array',
            items: { type: 'object' },
          },
          check_residuals: { type: 'boolean' },
          residuals: {
            type: 'array',
            items: { type: 'object' },
            description: 'Observed per-device residual items',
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
              'Optional active terminal session id for cleanup commands',
          },
          cleanup_commands: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional cleanup commands to send after approval',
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
              'Optional active terminal session id to run read-only probes',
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
          },
          ignore_users: { type: 'array', items: { type: 'string' } },
          ignore_processes: { type: 'array', items: { type: 'string' } },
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
          rules_identity: { type: 'object' },
          foreign_activity_confirmed: { type: 'boolean' },
          device: { type: 'string' },
          status: { type: 'string', enum: [...DEVICE_STATUSES] },
          target: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      async run(args, context) {
        const result = runOnboardingCheckpointAction(options, args, context);
        return JSON.stringify(result, null, 2);
      },
    },
  ];
}

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  gateForeignActivity,
  type ForeignActivityReport,
} from './foreign_activity.js';
import { circleHome } from './paths.js';
import { redactSecrets } from './secrets.js';
import { isRecord, readJson, writePrivateJson } from './settings.js';

export const ONBOARDING_CHECKPOINT_SCHEMA = 'onboarding-checkpoint@1' as const;

export const ONBOARDING_STEPS = [
  'jump_connect',
  'foreign_scan',
  'gateway_install',
  'device_reachability',
  'precheck',
  'topology_diff',
  'register_acquire',
  'done',
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

const WORKFLOW_STEPS = ONBOARDING_STEPS.slice(0, -1) as readonly Exclude<
  OnboardingStep,
  'done'
>[];

const STEP_SET = new Set<string>(ONBOARDING_STEPS);
const SHA256_HEX = /^[0-9a-f]{64}$/;

export interface RulesIdentity {
  sha256: string;
  id?: string;
  version?: string;
}

export type DeviceReachabilityStatus =
  'pending' | 'reachable' | 'unreachable' | 'unknown';

export interface DeviceProbeState {
  status: DeviceReachabilityStatus;
  target?: string;
  detail?: string;
  updated_at: number;
}

export interface OnboardingCheckpoint {
  schema: typeof ONBOARDING_CHECKPOINT_SCHEMA;
  checkpoint_id: string;
  bed_endpoint: string;
  current_step: OnboardingStep;
  completed_steps: OnboardingStep[];
  failed_devices: string[];
  foreign_activity_confirmed: boolean;
  rules_identity?: RulesIdentity;
}

export interface OnboardingCheckpointRecord extends OnboardingCheckpoint {
  session_id?: string;
  updated_at: number;
  device_states: Record<string, DeviceProbeState>;
}

/** Normalizes a testbed/jump-host endpoint so cross-session lookups match reliably. */
export function normalizeBedEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  if (!trimmed) throw new Error('bed_endpoint must not be empty');
  if (trimmed.length > 255)
    throw new Error('bed_endpoint exceeds maximum length of 255');
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      const parsed = new URL(trimmed);
      const portPart = parsed.port ? `:${parsed.port}` : '';
      return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${portPart}${parsed.pathname === '/' ? '' : parsed.pathname}`;
    }
  } catch {
    // Fall back to plain host[:port] normalization.
  }
  return trimmed.toLowerCase();
}

export function onboardingCheckpointDir(home = circleHome()): string {
  return join(home, 'onboarding-checkpoints');
}

export function onboardingCheckpointPath(
  bedEndpoint: string,
  home = circleHome(),
): string {
  const normalized = normalizeBedEndpoint(bedEndpoint);
  const digest = createHash('sha256').update(normalized).digest('hex');
  return join(onboardingCheckpointDir(home), `${digest}.json`);
}

function validateRulesIdentity(
  identity: RulesIdentity | undefined,
): RulesIdentity | undefined {
  if (!identity) return undefined;
  const sha256 = identity.sha256.trim().toLowerCase();
  if (!SHA256_HEX.test(sha256)) {
    throw new Error('rules_identity.sha256 must be 64 lowercase hex chars');
  }
  return {
    sha256,
    ...(identity.id ? { id: identity.id.slice(0, 128) } : {}),
    ...(identity.version ? { version: identity.version.slice(0, 64) } : {}),
  };
}

function nextStepAfter(completed: readonly OnboardingStep[]): OnboardingStep {
  const done = new Set<OnboardingStep>(completed);
  for (const step of WORKFLOW_STEPS) {
    if (!done.has(step)) return step;
  }
  return 'done';
}

function parseDeviceStates(raw: unknown): Record<string, DeviceProbeState> {
  if (!isRecord(raw)) return {};
  const result: Record<string, DeviceProbeState> = {};
  for (const [device, value] of Object.entries(raw)) {
    if (!device || !isRecord(value)) continue;
    const status = value.status;
    if (
      status !== 'pending' &&
      status !== 'reachable' &&
      status !== 'unreachable' &&
      status !== 'unknown'
    ) {
      continue;
    }
    result[device] = {
      status,
      ...(typeof value.target === 'string' && value.target
        ? { target: value.target }
        : {}),
      ...(typeof value.detail === 'string' && value.detail
        ? { detail: value.detail }
        : {}),
      updated_at:
        typeof value.updated_at === 'number' &&
        Number.isFinite(value.updated_at)
          ? value.updated_at
          : 0,
    };
  }
  return result;
}

function parseCheckpointRecord(
  raw: unknown,
): OnboardingCheckpointRecord | undefined {
  if (!isRecord(raw) || raw.schema !== ONBOARDING_CHECKPOINT_SCHEMA) {
    return undefined;
  }
  if (
    typeof raw.checkpoint_id !== 'string' ||
    !raw.checkpoint_id ||
    typeof raw.bed_endpoint !== 'string' ||
    !raw.bed_endpoint ||
    typeof raw.current_step !== 'string' ||
    !STEP_SET.has(raw.current_step) ||
    !Array.isArray(raw.completed_steps) ||
    !Array.isArray(raw.failed_devices) ||
    typeof raw.foreign_activity_confirmed !== 'boolean'
  ) {
    return undefined;
  }
  const completedSteps = raw.completed_steps.filter(
    (item): item is OnboardingStep =>
      typeof item === 'string' && STEP_SET.has(item),
  );
  const failedDevices = raw.failed_devices.filter(
    (item): item is string => typeof item === 'string' && item.length > 0,
  );
  const rulesIdentity =
    isRecord(raw.rules_identity) &&
    typeof raw.rules_identity.sha256 === 'string' &&
    SHA256_HEX.test(raw.rules_identity.sha256)
      ? {
          sha256: raw.rules_identity.sha256,
          ...(typeof raw.rules_identity.id === 'string'
            ? { id: raw.rules_identity.id }
            : {}),
          ...(typeof raw.rules_identity.version === 'string'
            ? { version: raw.rules_identity.version }
            : {}),
        }
      : undefined;
  return {
    schema: ONBOARDING_CHECKPOINT_SCHEMA,
    checkpoint_id: raw.checkpoint_id,
    bed_endpoint: raw.bed_endpoint,
    current_step: raw.current_step as OnboardingStep,
    completed_steps: [...new Set(completedSteps)],
    failed_devices: [...new Set(failedDevices)],
    foreign_activity_confirmed: raw.foreign_activity_confirmed,
    ...(rulesIdentity ? { rules_identity: rulesIdentity } : {}),
    ...(typeof raw.session_id === 'string' && raw.session_id
      ? { session_id: raw.session_id }
      : {}),
    updated_at:
      typeof raw.updated_at === 'number' && Number.isFinite(raw.updated_at)
        ? raw.updated_at
        : 0,
    device_states: parseDeviceStates(raw.device_states),
  };
}

/** Projects a stored record into the closed 8-key `onboarding-checkpoint@1` contract. */
export function toOnboardingCheckpointContract(
  record: OnboardingCheckpoint,
): OnboardingCheckpoint {
  return {
    schema: ONBOARDING_CHECKPOINT_SCHEMA,
    checkpoint_id: record.checkpoint_id,
    bed_endpoint: record.bed_endpoint,
    current_step: record.current_step,
    completed_steps: [...record.completed_steps],
    failed_devices: [...record.failed_devices],
    foreign_activity_confirmed: record.foreign_activity_confirmed,
    ...(record.rules_identity
      ? { rules_identity: { ...record.rules_identity } }
      : {}),
  };
}

/** Loads an existing onboarding checkpoint by `bed_endpoint`, across any Circle session. */
export function loadOnboardingCheckpoint(
  bedEndpoint: string,
  home = circleHome(),
): OnboardingCheckpointRecord | undefined {
  const path = onboardingCheckpointPath(bedEndpoint, home);
  try {
    if (!existsSync(path)) return undefined;
    return parseCheckpointRecord(readJson(path));
  } catch {
    return undefined;
  }
}

export function saveOnboardingCheckpoint(
  record: OnboardingCheckpointRecord,
  home = circleHome(),
  secrets: Record<string, string> = {},
): OnboardingCheckpointRecord {
  const normalizedEndpoint = normalizeBedEndpoint(record.bed_endpoint);
  const sanitizedDeviceStates: Record<string, DeviceProbeState> = {};
  for (const [device, state] of Object.entries(record.device_states)) {
    sanitizedDeviceStates[device] = {
      status: state.status,
      ...(state.target ? { target: redactSecrets(state.target, secrets) } : {}),
      ...(state.detail ? { detail: redactSecrets(state.detail, secrets) } : {}),
      updated_at: state.updated_at,
    };
  }
  const clean: OnboardingCheckpointRecord = {
    schema: ONBOARDING_CHECKPOINT_SCHEMA,
    checkpoint_id: record.checkpoint_id,
    bed_endpoint: normalizedEndpoint,
    current_step: record.current_step,
    completed_steps: [...new Set(record.completed_steps)].slice(0, 16),
    failed_devices: [...new Set(record.failed_devices)].slice(0, 256),
    foreign_activity_confirmed: record.foreign_activity_confirmed,
    ...(record.rules_identity
      ? { rules_identity: validateRulesIdentity(record.rules_identity) }
      : {}),
    ...(record.session_id ? { session_id: record.session_id } : {}),
    updated_at: Date.now(),
    device_states: sanitizedDeviceStates,
  };
  const dir = onboardingCheckpointDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writePrivateJson(onboardingCheckpointPath(normalizedEndpoint, home), clean);
  return clean;
}

export function beginOrResumeOnboarding(
  bedEndpoint: string,
  options: {
    home?: string;
    sessionId?: string;
    checkpointId?: string;
    devices?: readonly string[];
  } = {},
): { checkpoint: OnboardingCheckpointRecord; resumed: boolean } {
  const home = options.home ?? circleHome();
  const normalized = normalizeBedEndpoint(bedEndpoint);
  const existing = loadOnboardingCheckpoint(normalized, home);
  if (existing) {
    const deviceStates = { ...existing.device_states };
    const now = Date.now();
    for (const device of options.devices ?? []) {
      if (!deviceStates[device]) {
        deviceStates[device] = { status: 'pending', updated_at: now };
      }
    }
    const updated = saveOnboardingCheckpoint(
      {
        ...existing,
        ...(options.sessionId ? { session_id: options.sessionId } : {}),
        device_states: deviceStates,
      },
      home,
    );
    return { checkpoint: updated, resumed: true };
  }

  const now = Date.now();
  const deviceStates: Record<string, DeviceProbeState> = {};
  for (const device of options.devices ?? []) {
    deviceStates[device] = { status: 'pending', updated_at: now };
  }
  const created = saveOnboardingCheckpoint(
    {
      schema: ONBOARDING_CHECKPOINT_SCHEMA,
      checkpoint_id: options.checkpointId ?? `chk_${randomUUID()}`,
      bed_endpoint: normalized,
      current_step: 'jump_connect',
      completed_steps: [],
      failed_devices: [],
      foreign_activity_confirmed: false,
      ...(options.sessionId ? { session_id: options.sessionId } : {}),
      updated_at: now,
      device_states: deviceStates,
    },
    home,
  );
  return { checkpoint: created, resumed: false };
}

/** Returns true only when `step` has not been marked completed in this checkpoint. */
export function shouldRunOnboardingStep(
  checkpoint: OnboardingCheckpoint,
  step: Exclude<OnboardingStep, 'done'>,
): boolean {
  return (
    checkpoint.current_step !== 'done' &&
    !checkpoint.completed_steps.includes(step)
  );
}

/** Returns devices not yet marked `reachable` so resume skips already-verified devices. */
export function pendingOnboardingDevices(
  checkpoint: OnboardingCheckpointRecord,
  devices: readonly string[],
): string[] {
  const failedFirst = new Set(checkpoint.failed_devices);
  const pending: string[] = [];
  for (const device of devices) {
    const status = checkpoint.device_states[device]?.status;
    if (status === 'reachable') continue;
    pending.push(device);
  }
  pending.sort((a, b) => {
    const aFail = failedFirst.has(a) ? 0 : 1;
    const bFail = failedFirst.has(b) ? 0 : 1;
    return aFail - bFail;
  });
  return pending;
}

export function recordOnboardingStepCompleted(
  bedEndpoint: string,
  step: Exclude<OnboardingStep, 'done'>,
  options: {
    home?: string;
    rulesIdentity?: RulesIdentity;
    foreignActivityConfirmed?: boolean;
  } = {},
): OnboardingCheckpointRecord {
  const home = options.home ?? circleHome();
  const current =
    loadOnboardingCheckpoint(bedEndpoint, home) ??
    beginOrResumeOnboarding(bedEndpoint, { home }).checkpoint;
  const completed = current.completed_steps.includes(step)
    ? current.completed_steps
    : [...current.completed_steps, step];
  return saveOnboardingCheckpoint(
    {
      ...current,
      completed_steps: completed,
      current_step: nextStepAfter(completed),
      ...(options.rulesIdentity
        ? { rules_identity: validateRulesIdentity(options.rulesIdentity) }
        : {}),
      ...(options.foreignActivityConfirmed !== undefined
        ? { foreign_activity_confirmed: options.foreignActivityConfirmed }
        : {}),
    },
    home,
  );
}

export function recordOnboardingDeviceProbe(
  bedEndpoint: string,
  device: string,
  probe: {
    status: DeviceReachabilityStatus;
    target?: string;
    detail?: string;
  },
  options: { home?: string; secrets?: Record<string, string> } = {},
): OnboardingCheckpointRecord {
  const home = options.home ?? circleHome();
  const current =
    loadOnboardingCheckpoint(bedEndpoint, home) ??
    beginOrResumeOnboarding(bedEndpoint, { home, devices: [device] })
      .checkpoint;
  const failed = new Set(current.failed_devices);
  if (probe.status === 'unreachable' || probe.status === 'unknown') {
    failed.add(device);
  } else if (probe.status === 'reachable') {
    failed.delete(device);
  }
  const deviceStates: Record<string, DeviceProbeState> = {
    ...current.device_states,
    [device]: {
      status: probe.status,
      ...(probe.target ? { target: probe.target } : {}),
      ...(probe.detail ? { detail: probe.detail } : {}),
      updated_at: Date.now(),
    },
  };
  return saveOnboardingCheckpoint(
    {
      ...current,
      current_step:
        failed.size > 0 ? 'device_reachability' : current.current_step,
      failed_devices: [...failed],
      device_states: deviceStates,
    },
    home,
    options.secrets,
  );
}

export function applyForeignActivityCheckpointGate(
  bedEndpoint: string,
  report: ForeignActivityReport,
  options: { confirmed?: boolean; home?: string } = {},
): {
  proceed: boolean;
  checkpoint: OnboardingCheckpointRecord;
  disclosure_zh: string;
} {
  const home = options.home ?? circleHome();
  const decision = gateForeignActivity(report, {
    confirmed: options.confirmed,
  });
  if (!decision.proceed) {
    const current =
      loadOnboardingCheckpoint(bedEndpoint, home) ??
      beginOrResumeOnboarding(bedEndpoint, { home }).checkpoint;
    // A scan that looked at nothing leaves the record as it was: no step is done, and nobody agreed to anything
    if (!decision.looked) {
      return {
        proceed: false,
        checkpoint: current,
        disclosure_zh: decision.disclosure_zh,
      };
    }
    const saved = saveOnboardingCheckpoint(
      {
        ...current,
        current_step: 'foreign_scan',
        foreign_activity_confirmed: false,
      },
      home,
    );
    return {
      proceed: false,
      checkpoint: saved,
      disclosure_zh: decision.disclosure_zh,
    };
  }
  // The scan looked, and either nobody else is active or the person agreed to go on: only now is the step done. He agreed to
  // nothing where nobody was active, so the record does not say he did. Where what runs is all in the listing he confirmed
  // earlier, he agreed to exactly that, and the record says so.
  const checkpoint = recordOnboardingStepCompleted(
    bedEndpoint,
    'foreign_scan',
    {
      home,
      foreignActivityConfirmed: report.detected || report.known.length > 0,
    },
  );
  return {
    proceed: true,
    checkpoint,
    disclosure_zh: decision.disclosure_zh,
  };
}

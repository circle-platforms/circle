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

/** What the model said of a device where Circle held nothing to tell it by: its word, kept apart from what Circle holds. */
export interface UnconfirmedDevice {
  said: DeviceReachabilityStatus;
  /** Why Circle did not take it: what it could not read. */
  reason: string;
  at: number;
  target?: string;
  detail?: string;
}

export interface DeviceProbeState {
  /** What Circle holds: `reachable` only where Circle's own terminal showed it, `pending` for a word nothing backs. */
  status: DeviceReachabilityStatus;
  target?: string;
  detail?: string;
  updated_at: number;
  /** The model's word where Circle could not tell: shown as not confirmed (未确认), never as done. */
  unconfirmed?: UnconfirmedDevice;
}

/** What the model said of a step where Circle held no evidence of it: its word, kept apart from the steps that are done. */
export interface UnconfirmedStep {
  said_at: number;
  /** Why Circle did not take it as done: what it could not read. */
  reason: string;
  /** What came with it that nothing Circle read backs: not the gateway's identity until a reading says so. */
  rules_identity?: RulesIdentity;
}

/** The environment check Circle itself last ran for this environment, and what it answered: the evidence of the `precheck` step. */
export interface PrecheckEvidence {
  bed_id: string;
  layer: string;
  ready: boolean;
  at: number;
}

type WorkflowStep = Exclude<OnboardingStep, 'done'>;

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
  /** Steps the model said it did and Circle could not tell: not in `completed_steps`, and nothing counts them as done. */
  unconfirmed_steps?: Partial<Record<WorkflowStep, UnconfirmedStep>>;
  last_precheck?: PrecheckEvidence;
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
    const said = isRecord(value.unconfirmed) ? value.unconfirmed : undefined;
    const saidStatus =
      said?.said === 'pending' ||
      said?.said === 'reachable' ||
      said?.said === 'unreachable' ||
      said?.said === 'unknown'
        ? said.said
        : undefined;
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
      ...(said && saidStatus
        ? {
            unconfirmed: {
              said: saidStatus,
              reason: typeof said.reason === 'string' ? said.reason : '',
              at:
                typeof said.at === 'number' && Number.isFinite(said.at)
                  ? said.at
                  : 0,
              ...(typeof said.target === 'string' && said.target
                ? { target: said.target }
                : {}),
              ...(typeof said.detail === 'string' && said.detail
                ? { detail: said.detail }
                : {}),
            },
          }
        : {}),
    };
  }
  return result;
}

function parseRulesIdentity(raw: unknown): RulesIdentity | undefined {
  return isRecord(raw) &&
    typeof raw.sha256 === 'string' &&
    SHA256_HEX.test(raw.sha256)
    ? {
        sha256: raw.sha256,
        ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
        ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
      }
    : undefined;
}

function parseUnconfirmedSteps(
  raw: unknown,
): Partial<Record<WorkflowStep, UnconfirmedStep>> {
  const steps: Partial<Record<WorkflowStep, UnconfirmedStep>> = {};
  if (!isRecord(raw)) return steps;
  for (const step of WORKFLOW_STEPS) {
    const value = raw[step];
    if (!isRecord(value)) continue;
    const rules = parseRulesIdentity(value.rules_identity);
    steps[step] = {
      said_at:
        typeof value.said_at === 'number' && Number.isFinite(value.said_at)
          ? value.said_at
          : 0,
      reason: typeof value.reason === 'string' ? value.reason : '',
      ...(rules ? { rules_identity: rules } : {}),
    };
  }
  return steps;
}

function parsePrecheckEvidence(raw: unknown): PrecheckEvidence | undefined {
  if (
    !isRecord(raw) ||
    typeof raw.bed_id !== 'string' ||
    typeof raw.layer !== 'string' ||
    typeof raw.ready !== 'boolean' ||
    typeof raw.at !== 'number' ||
    !Number.isFinite(raw.at)
  )
    return undefined;
  return { bed_id: raw.bed_id, layer: raw.layer, ready: raw.ready, at: raw.at };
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
  const rulesIdentity = parseRulesIdentity(raw.rules_identity);
  const unconfirmedSteps = parseUnconfirmedSteps(raw.unconfirmed_steps);
  const lastPrecheck = parsePrecheckEvidence(raw.last_precheck);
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
    ...(Object.keys(unconfirmedSteps).length
      ? { unconfirmed_steps: unconfirmedSteps }
      : {}),
    ...(lastPrecheck ? { last_precheck: lastPrecheck } : {}),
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

function sanitizedUnconfirmedSteps(
  record: OnboardingCheckpointRecord,
): Partial<Record<WorkflowStep, UnconfirmedStep>> {
  const steps: Partial<Record<WorkflowStep, UnconfirmedStep>> = {};
  for (const step of WORKFLOW_STEPS) {
    const said = record.unconfirmed_steps?.[step];
    if (!said) continue;
    const rules = validateRulesIdentity(said.rules_identity);
    steps[step] = {
      said_at: said.said_at,
      reason: said.reason,
      ...(rules ? { rules_identity: rules } : {}),
    };
  }
  return steps;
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
      ...(state.unconfirmed
        ? {
            unconfirmed: {
              said: state.unconfirmed.said,
              reason: redactSecrets(state.unconfirmed.reason, secrets),
              at: state.unconfirmed.at,
              ...(state.unconfirmed.target
                ? { target: redactSecrets(state.unconfirmed.target, secrets) }
                : {}),
              ...(state.unconfirmed.detail
                ? { detail: redactSecrets(state.unconfirmed.detail, secrets) }
                : {}),
            },
          }
        : {}),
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
    ...(Object.keys(record.unconfirmed_steps ?? {}).length
      ? { unconfirmed_steps: sanitizedUnconfirmedSteps(record) }
      : {}),
    ...(record.last_precheck
      ? { last_precheck: { ...record.last_precheck } }
      : {}),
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
  // The step is done on evidence now: what the model said of it before is not kept beside it
  const { [step]: _said, ...stillUnconfirmed } =
    current.unconfirmed_steps ?? {};
  const { unconfirmed_steps: _all, ...rest } = current;
  return saveOnboardingCheckpoint(
    {
      ...rest,
      ...(Object.keys(stillUnconfirmed).length
        ? { unconfirmed_steps: stillUnconfirmed }
        : {}),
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

/** What the model said that Circle holds no evidence of, one entry for each step and device, as the person reads it: 未确认. */
export interface UnconfirmedItem {
  kind: 'step' | 'device';
  name: string;
  status: '未确认';
  /** What the model said of a device. */
  said?: DeviceReachabilityStatus;
  /** What Circle could not read, and what to do about it. */
  reason: string;
}

export function unconfirmedOf(
  record: OnboardingCheckpointRecord,
): UnconfirmedItem[] {
  const items: UnconfirmedItem[] = [];
  for (const step of WORKFLOW_STEPS) {
    const said = record.unconfirmed_steps?.[step];
    if (said)
      items.push({
        kind: 'step',
        name: step,
        status: '未确认',
        reason: said.reason,
      });
  }
  for (const [device, state] of Object.entries(record.device_states)) {
    if (state.unconfirmed)
      items.push({
        kind: 'device',
        name: device,
        status: '未确认',
        said: state.unconfirmed.said,
        reason: state.unconfirmed.reason,
      });
  }
  return items;
}

/** The line the person's own `/terminals checkpoint <endpoint>` shows: how far it got, and what was only the model's word. */
export function describeCheckpoint(
  record: OnboardingCheckpointRecord,
  pending: readonly string[],
): string {
  const said = unconfirmedOf(record);
  return (
    `Checkpoint ${record.checkpoint_id} (${record.bed_endpoint}): step=${record.current_step} · completed=[${record.completed_steps.join(', ')}] · failed=[${record.failed_devices.join(', ')}] · pending=[${pending.join(', ')}]` +
    (said.length
      ? ` · unconfirmed=[${said.map((one) => `${one.name} ${one.status}`).join(', ')}]`
      : '')
  );
}

/** One line of the person's own `/terminals checkpoint`, for each environment. */
export function summarizeCheckpoint(
  record: OnboardingCheckpointRecord,
): string {
  const said = unconfirmedOf(record).length;
  return `${record.bed_endpoint}: step=${record.current_step} (${record.completed_steps.length} done, ${record.failed_devices.length} failed${said ? `, ${said} unconfirmed` : ''})`;
}

/**
 * Notes that the model said it did a step that Circle holds no evidence of. Its word is kept apart from the steps that are done
 * and shown as not confirmed (未确认): the step stays to be done, and what came with it (the rules identity of an install) is
 * not the record's. A step that is already done on evidence stays done.
 */
export function recordOnboardingStepClaim(
  bedEndpoint: string,
  step: Exclude<OnboardingStep, 'done'>,
  options: {
    home?: string;
    /** Why Circle did not take it as done: what it could not read. */
    reason: string;
    rulesIdentity?: RulesIdentity;
  },
): OnboardingCheckpointRecord {
  const home = options.home ?? circleHome();
  const current =
    loadOnboardingCheckpoint(bedEndpoint, home) ??
    beginOrResumeOnboarding(bedEndpoint, { home }).checkpoint;
  if (current.completed_steps.includes(step)) return current;
  const rules = validateRulesIdentity(options.rulesIdentity);
  return saveOnboardingCheckpoint(
    {
      ...current,
      unconfirmed_steps: {
        ...current.unconfirmed_steps,
        [step]: {
          said_at: Date.now(),
          reason: options.reason,
          ...(rules ? { rules_identity: rules } : {}),
        },
      },
    },
    home,
  );
}

/**
 * Notes what the model said of a device where Circle holds nothing to tell it by. The device stays to be reached (a word is no
 * reading), and what it said is kept beside the state and shown as not confirmed (未确认). A device Circle itself showed
 * reachable stays reachable.
 */
export function recordOnboardingDeviceClaim(
  bedEndpoint: string,
  device: string,
  claim: {
    status: DeviceReachabilityStatus;
    target?: string;
    detail?: string;
  },
  options: { home?: string; secrets?: Record<string, string>; reason: string },
): OnboardingCheckpointRecord {
  const home = options.home ?? circleHome();
  const current =
    loadOnboardingCheckpoint(bedEndpoint, home) ??
    beginOrResumeOnboarding(bedEndpoint, { home, devices: [device] })
      .checkpoint;
  const now = Date.now();
  const before = current.device_states[device];
  const unconfirmed = {
    said: claim.status,
    reason: options.reason,
    at: now,
    ...(claim.target ? { target: claim.target } : {}),
    ...(claim.detail ? { detail: claim.detail } : {}),
  };
  const state: DeviceProbeState =
    before?.status === 'reachable'
      ? { ...before, unconfirmed }
      : { status: 'pending', updated_at: now, unconfirmed };
  return saveOnboardingCheckpoint(
    {
      ...current,
      device_states: { ...current.device_states, [device]: state },
    },
    home,
    options.secrets,
  );
}

/** Keeps what the environment check Circle itself ran answered: the evidence the `precheck` step is done on. */
export function recordPrecheckAnswer(
  bedEndpoint: string,
  answer: Omit<PrecheckEvidence, 'at'> & { at?: number },
  options: { home?: string } = {},
): OnboardingCheckpointRecord {
  const home = options.home ?? circleHome();
  const current =
    loadOnboardingCheckpoint(bedEndpoint, home) ??
    beginOrResumeOnboarding(bedEndpoint, { home }).checkpoint;
  return saveOnboardingCheckpoint(
    {
      ...current,
      last_precheck: { ...answer, at: answer.at ?? Date.now() },
    },
    home,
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

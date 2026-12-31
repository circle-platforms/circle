// A stand-in for the environment management component (automation-platform): an MCP server whose tools are named bed/*.
// The component lives in the Hub repository and is not built into Circle. Every shape here follows the component's source in
// that repository (packs/system/automation-platform), not how Circle reads it:
//   mcp-server.ts  the thirteen tools the server lists, in its order, with their names, descriptions, input schemas, annotations
//                  and _meta (AUTOMATION_PLATFORM_TOOL_DEFINITIONS); who calls (authenticateRequest, bearerTokenOf): the Bearer
//                  credential of the request, looked up in the directory of members' credentials (the server's tokens), and a
//                  request without a known credential gets 401 {code: 401, message: 'unauthorized'} before anything else, the
//                  initialize request included; a caller argument is checked against the member the credential belongs to
//                  (CallerIdentitySchema, callerMatches) and refused when it is malformed or names somebody else; the reply of a
//                  tool (mcpReply: isError, one text block, structuredContent with ok).
//   types.ts       the caller (user_id, display_name, teams, is_admin), the inventory of an environment
//                  (automation-bed-inventory@1, every object strict), a need and the requirements of a case (MatchNeedInputSchema,
//                  CaseRequirementSpecSchema), and the record of an onboarding's progress (OnboardingProgressRecordSchema).
//   store.ts       what list, register, acquire and onboardingProgress do and the words of their refusals: who may use an
//                  environment (isAuthorized), the stop for an environment that is somebody else's or somebody holds, for activity
//                  that is not the system's own and for a topology that differs from what was asked (register), the stop for an
//                  occupied environment and for a gap in what it has (acquire), and who may read and write a progress.
//   contracts/generated/vocabulary.ts (Hub)  KNOWLEDGE_GRANT_ACTION, the two values of op in bed/share.
// Read on 2026-11-28 from the Hub export of agy's final branch at commit 303e3884c2 (the tools no longer list a caller argument;
// bed/register and bed/acquire name their confirmation arguments in _meta; the answer of bed/list carries a count). Only list,
// register, acquire and onboarding_progress answer; any other bed/* tool answers that this stand-in does not do it. When the
// component's contract changes, change this file from its source.
import { mcpStub, type StubTool } from '../../mcp-stub.js';

type TestContext = Parameters<typeof mcpStub>[0];

// mcp-server.ts: READ_ANNOTATIONS, MUTATE_ANNOTATIONS, INTERACTIVE_DESTRUCTIVE_ANNOTATIONS and INTERACTIVE_META
const READ = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const MUTATE = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};
const INTERACTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};
const INTERACTIVE_META = { 'circle/requiresUserInteraction': true };
// mcp-server.ts: CONFIRMATION_ARGS_META, the arguments of a tool that say the person has agreed
const CONFIRMATION_ARGS_META = 'circle/confirmationArguments';

/** mcp-server.ts: AUTOMATION_PLATFORM_TOOL_DEFINITIONS, as the server lists them. */
export const BED_TOOLS: StubTool[] = [
  {
    name: 'bed/list',
    description:
      'List authorized automation test environments with IP, build, license, and current occupancy summary.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/match',
    description:
      'Match authorized test environments against required devices, licenses, labels, and cases (09-2/09-4).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        need: { type: 'object' },
        case_requirements: { type: 'array', items: { type: 'object' } },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/register',
    description:
      'Register an onboarded automation bed inventory after foreign activity scan and user confirmation (11-2/11-4).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['inventory'],
      properties: {
        inventory: { type: 'object' },
        rules_identity_sha256: { type: 'string' },
        foreign_activity: { type: 'array', items: { type: 'string' } },
        foreign_activity_confirmed: { type: 'boolean' },
        expected_devices: { type: 'object' },
        topology_diff_confirmed: { type: 'boolean' },
      },
    },
    annotations: { ...MUTATE },
    _meta: {
      [CONFIRMATION_ARGS_META]: [
        'foreign_activity_confirmed',
        'topology_diff_confirmed',
      ],
    },
  },
  {
    name: 'bed/share',
    description:
      'Grant or revoke access to an automation bed for a member user or team (14-1).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id', 'target_kind', 'target_id', 'op'],
      properties: {
        bed_id: { type: 'string' },
        target_kind: { type: 'string', enum: ['user', 'team'] },
        target_id: { type: 'string' },
        op: { type: 'string', enum: ['grant', 'revoke'] },
      },
    },
    annotations: { ...MUTATE, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bed/acquire',
    description:
      'Acquire an idle authorized automation bed without timeout or queueing, blocking on capacity gaps unless partial compile confirmed (09-2/09-4).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        booking_id: { type: 'string' },
        need: { type: 'object' },
        case_requirements: { type: 'array', items: { type: 'object' } },
        allow_partial_cases: { type: 'boolean' },
      },
    },
    annotations: { ...MUTATE },
    _meta: { [CONFIRMATION_ARGS_META]: ['allow_partial_cases'] },
  },
  {
    name: 'bed/release',
    description:
      'Release an automation bed booking when no active remote jobs remain.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        booking_id: { type: 'string' },
      },
    },
    annotations: { ...MUTATE, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bed/force_release',
    description:
      'Force-release an occupied automation bed by an authorized caller after displaying holder and getting user confirmation (14-2).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id', 'reason', 'confirmed'],
      properties: {
        bed_id: { type: 'string' },
        devices: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        confirmed: { type: 'boolean' },
      },
    },
    annotations: { ...INTERACTIVE },
    _meta: { ...INTERACTIVE_META },
  },
  {
    name: 'bed/inspect',
    description:
      'Compare observed gateway rules identity, device IP/build changes, credentials, and reachability against registration without mutating it.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        probe: { type: 'object' },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/apply_inspection',
    description:
      'Apply a previously recorded bed/inspect observation to registration under ownership and version checks.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id', 'inspection_id'],
      properties: {
        bed_id: { type: 'string' },
        inspection_id: { type: 'string' },
      },
    },
    annotations: { ...MUTATE },
  },
  {
    name: 'bed/precheck',
    description:
      'Run strictly read-only structured pre-compile or pre-dispatch environment precheck (env-precheck-contract@2, 11-3).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        probe: { type: 'object' },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/repair',
    description:
      'Execute explicit auto-remediation steps registered in AUTO_FIX_REGISTRY outside read-only bed/precheck.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        probe: { type: 'object' },
      },
    },
    annotations: { ...MUTATE },
  },
  {
    name: 'bed/clean',
    description:
      'Clear disclosed device residual configuration after explicit user confirmation, then re-read all devices (S11-7).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        confirmed: { type: 'boolean' },
        residual_cleanup_confirmed: { type: 'boolean' },
        approved_items: { type: 'array', items: { type: 'string' } },
        probe: { type: 'object' },
      },
    },
    annotations: { ...INTERACTIVE },
    _meta: { ...INTERACTIVE_META },
  },
  {
    name: 'bed/get_onboarding',
    description:
      'Read per-environment onboarding checkpoints for the current user without modifying state (S11-10).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/save_onboarding',
    description:
      'Save per-environment onboarding checkpoints for the current user so interrupted onboarding resumes cleanly (S11-10).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
        current_step: { type: 'string' },
        completed_step: { type: 'string' },
        pending_steps: { type: 'array', items: { type: 'string' } },
        step_data: { type: 'object' },
      },
    },
    annotations: { ...MUTATE, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bed/reset_onboarding',
    description:
      'Reset per-environment onboarding checkpoints for the current user (S11-10).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        bed_id: { type: 'string' },
      },
    },
    annotations: { ...MUTATE, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bed/plan_upgrade',
    description:
      'Plan a build upgrade via version-server and disclose affected devices and estimated duration without installing.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id', 'target_build'],
      properties: {
        bed_id: { type: 'string' },
        target_build: { type: 'string' },
        multi_version_switch: { type: 'boolean' },
        require_confirmation: { type: 'boolean' },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/apply_upgrade',
    description:
      'Execute a previously planned build upgrade via version-server after disclosing estimated duration and confirming (09-3/Step 15).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id', 'target_build'],
      properties: {
        bed_id: { type: 'string' },
        target_build: { type: 'string' },
        confirmed: { type: 'boolean' },
        plan: { type: 'string' },
        multi_version_switch: { type: 'boolean' },
        require_confirmation: { type: 'boolean' },
      },
    },
    annotations: { ...INTERACTIVE },
    _meta: { ...INTERACTIVE_META },
  },
];

/** types.ts: CallerIdentitySchema. */
export interface Caller {
  user_id: string;
  display_name: string;
  teams: string[];
  is_admin: boolean;
}

/** Two members of the Hub, each with a credential of his own in the server's directory. */
export const MEMBER_A: Caller = {
  user_id: 'member-a',
  display_name: 'Member A',
  teams: [],
  is_admin: false,
};
export const MEMBER_B: Caller = {
  user_id: 'member-b',
  display_name: 'Member B',
  teams: [],
  is_admin: false,
};

/** types.ts: BedDeviceSchema, as a call carries it; what a test leaves out, inventoryOf fills in. */
export interface BedDevice {
  name: string;
  role: string;
  management_ip: string;
  model?: string;
  installed_build?: string;
  interfaces?: string[];
  health?: 'healthy' | 'degraded' | 'unreachable' | 'unknown';
}

/** types.ts: AutomationBedInventorySchema, as a call carries it. */
export function inventoryOf(
  bedId: string,
  devices: BedDevice[],
): Record<string, unknown> {
  return {
    schema: 'automation-bed-inventory@1',
    bed_id: bedId,
    jump_host: '192.0.2.10',
    gateway_endpoint: '192.0.2.10:9000',
    devices: devices.map((device) => ({
      ...device,
      interfaces: device.interfaces ?? ['eth0'],
      dispatch_target: true,
      health: device.health ?? 'healthy',
    })),
    capabilities: { labels: {}, licenses: [] },
    reserved_ips: [],
  };
}

// ---- types.ts, as zod parses them: every object strict, the lengths and the defaults the schemas give ---------------------

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const onlyKeys = (value: Json, allowed: readonly string[]): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));
const text = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' && value.length >= min && value.length <= max;
const listOf = (
  value: unknown,
  each: (item: unknown) => boolean,
  max: number,
): value is unknown[] =>
  Array.isArray(value) && value.length <= max && value.every(each);
/** z.record(z.string(), ...): an object whose every value passes. */
const recordOf = (
  value: unknown,
  each: (item: unknown) => boolean,
): value is Json => isObject(value) && Object.values(value).every(each);
const count = (value: unknown): boolean =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

/** CallerIdentitySchema.safeParse. */
function parseCaller(raw: unknown): Caller | undefined {
  if (!isObject(raw)) return undefined;
  if (!onlyKeys(raw, ['user_id', 'display_name', 'teams', 'is_admin']))
    return undefined;
  if (!text(raw.user_id, 1, 128) || !text(raw.display_name, 1, 128))
    return undefined;
  if (
    raw.teams !== undefined &&
    !listOf(raw.teams, (team) => text(team, 1, 128), 64)
  )
    return undefined;
  if (raw.is_admin !== undefined && typeof raw.is_admin !== 'boolean')
    return undefined;
  return {
    user_id: raw.user_id,
    display_name: raw.display_name,
    teams: (raw.teams as string[] | undefined) ?? [],
    is_admin: (raw.is_admin as boolean | undefined) ?? false,
  };
}

interface StoredDevice {
  name: string;
  role: string;
  model?: string;
  management_ip: string;
  interfaces: string[];
  installed_build?: string;
  dispatch_target: boolean;
  health: 'healthy' | 'degraded' | 'unreachable' | 'unknown';
}

interface StoredInventory {
  schema: 'automation-bed-inventory@1';
  bed_id: string;
  jump_host: string;
  gateway_endpoint: string;
  devices: StoredDevice[];
  capabilities: { labels: Record<string, string>; licenses: string[] };
  reserved_ips: string[];
}

/** BedDeviceSchema.safeParse. */
function parseDevice(raw: unknown): StoredDevice | undefined {
  if (!isObject(raw)) return undefined;
  if (
    !onlyKeys(raw, [
      'name',
      'role',
      'model',
      'management_ip',
      'interfaces',
      'installed_build',
      'dispatch_target',
      'health',
    ])
  )
    return undefined;
  if (
    !text(raw.name, 1, 128) ||
    !text(raw.role, 1, 64) ||
    !text(raw.management_ip, 1, 64)
  )
    return undefined;
  if (raw.model !== undefined && !text(raw.model, 0, 128)) return undefined;
  if (
    !listOf(raw.interfaces, (address) => text(address, 1, 64), 64) ||
    (raw.installed_build !== undefined && !text(raw.installed_build, 0, 200))
  )
    return undefined;
  if (typeof raw.dispatch_target !== 'boolean') return undefined;
  if (
    raw.health !== 'healthy' &&
    raw.health !== 'degraded' &&
    raw.health !== 'unreachable' &&
    raw.health !== 'unknown'
  )
    return undefined;
  return {
    name: raw.name,
    role: raw.role,
    ...(raw.model !== undefined ? { model: raw.model as string } : {}),
    management_ip: raw.management_ip,
    interfaces: raw.interfaces as string[],
    ...(raw.installed_build !== undefined
      ? { installed_build: raw.installed_build as string }
      : {}),
    dispatch_target: raw.dispatch_target,
    health: raw.health,
  };
}

/** AutomationBedInventorySchema.safeParse. */
function parseInventory(raw: unknown): StoredInventory | undefined {
  if (!isObject(raw)) return undefined;
  if (
    !onlyKeys(raw, [
      'schema',
      'bed_id',
      'jump_host',
      'gateway_endpoint',
      'devices',
      'capabilities',
      'reserved_ips',
    ])
  )
    return undefined;
  if (raw.schema !== 'automation-bed-inventory@1') return undefined;
  if (
    !text(raw.bed_id, 1, 128) ||
    !text(raw.jump_host, 1, 255) ||
    !text(raw.gateway_endpoint, 1, 255)
  )
    return undefined;
  if (!Array.isArray(raw.devices) || raw.devices.length < 1) return undefined;
  if (raw.devices.length > 256) return undefined;
  const devices = raw.devices.map(parseDevice);
  if (devices.some((device) => !device)) return undefined;
  const capabilities = raw.capabilities;
  if (
    !isObject(capabilities) ||
    !onlyKeys(capabilities, ['labels', 'licenses'])
  )
    return undefined;
  if (
    capabilities.labels !== undefined &&
    !recordOf(capabilities.labels, (label) => text(label, 0, 128))
  )
    return undefined;
  if (
    capabilities.licenses !== undefined &&
    !listOf(capabilities.licenses, (license) => text(license, 1, 128), 128)
  )
    return undefined;
  if (
    raw.reserved_ips !== undefined &&
    !listOf(raw.reserved_ips, (address) => text(address, 1, 100), 256)
  )
    return undefined;
  return {
    schema: 'automation-bed-inventory@1',
    bed_id: raw.bed_id,
    jump_host: raw.jump_host,
    gateway_endpoint: raw.gateway_endpoint,
    devices: devices as StoredDevice[],
    capabilities: {
      labels: (capabilities.labels as Record<string, string> | undefined) ?? {},
      licenses: (capabilities.licenses as string[] | undefined) ?? [],
    },
    reserved_ips: (raw.reserved_ips as string[] | undefined) ?? [],
  };
}

interface DeviceModel {
  role: string;
  model: string;
  count?: number;
}
interface Spec {
  devices?: Record<string, number>;
  models?: Record<string, string>;
  device_models?: DeviceModel[];
  licenses?: string[];
  labels?: Record<string, string>;
}
interface CaseSpec extends Spec {
  autoid: string;
}
interface Need extends Spec {
  target_build?: string;
  cases?: CaseSpec[];
  case_requirements?: CaseSpec[];
}

/** The parts of a need and of a case's requirements that both schemas share; false when one is wrong. */
function parseSpec(raw: Json, into: Spec): boolean {
  if (raw.devices !== undefined) {
    if (!recordOf(raw.devices, count)) return false;
    into.devices = raw.devices as Record<string, number>;
  }
  if (raw.models !== undefined) {
    if (!recordOf(raw.models, (model) => text(model, 1, 128))) return false;
    into.models = raw.models as Record<string, string>;
  }
  if (raw.device_models !== undefined) {
    const each = (item: unknown): boolean =>
      isObject(item) &&
      onlyKeys(item, ['role', 'model', 'count']) &&
      text(item.role, 1, 64) &&
      text(item.model, 1, 128) &&
      (item.count === undefined || count(item.count));
    if (!Array.isArray(raw.device_models) || !raw.device_models.every(each))
      return false;
    into.device_models = raw.device_models as DeviceModel[];
  }
  if (raw.licenses !== undefined) {
    if (!listOf(raw.licenses, (license) => text(license, 1, 128), Infinity))
      return false;
    into.licenses = raw.licenses as string[];
  }
  if (raw.labels !== undefined) {
    if (!recordOf(raw.labels, (label) => typeof label === 'string'))
      return false;
    into.labels = raw.labels as Record<string, string>;
  }
  return true;
}

/** CaseRequirementSpecSchema.safeParse: devices, licenses and labels default to empty. */
function parseCase(raw: unknown): CaseSpec | undefined {
  if (!isObject(raw)) return undefined;
  if (
    !onlyKeys(raw, [
      'autoid',
      'devices',
      'models',
      'device_models',
      'licenses',
      'labels',
    ])
  )
    return undefined;
  if (!text(raw.autoid, 1, 128)) return undefined;
  const spec: CaseSpec = {
    autoid: raw.autoid,
    devices: {},
    licenses: [],
    labels: {},
  };
  return parseSpec(raw, spec) ? spec : undefined;
}

/** MatchNeedInputSchema.safeParse. */
function parseNeed(raw: unknown): Need | undefined {
  if (!isObject(raw)) return undefined;
  if (
    !onlyKeys(raw, [
      'target_build',
      'devices',
      'models',
      'device_models',
      'licenses',
      'labels',
      'cases',
      'case_requirements',
    ])
  )
    return undefined;
  const need: Need = {};
  if (raw.target_build !== undefined) {
    if (!text(raw.target_build, 1, 200)) return undefined;
    need.target_build = raw.target_build;
  }
  if (!parseSpec(raw, need)) return undefined;
  for (const key of ['cases', 'case_requirements'] as const) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key]) || raw[key].length > 5000) return undefined;
    const cases = raw[key].map(parseCase);
    if (cases.some((one) => !one)) return undefined;
    need[key] = cases as CaseSpec[];
  }
  return need;
}

/** types.ts: OnboardingProgressRecordSchema. */
export interface BedProgress {
  bed_id: string;
  owner_id: string;
  current_step: string;
  completed_steps: string[];
  pending_steps: string[];
  step_data: Record<string, unknown>;
  updated_at: string;
}

/** types.ts: StoredBedRecord, the part these tests use. */
interface StoredBed {
  inventory: StoredInventory;
  owner: { user_id: string; display_name: string };
  visibility: 'owner_only' | 'shared';
  shared_users: string[];
  shared_teams: string[];
  occupancy: {
    holder_id: string;
    holder_display: string;
    since: string;
    booking_id: string;
  } | null;
  foreign_activity: string[];
  residual_items: string[];
}

type Outcome =
  | { ok: true; text: string; data?: Record<string, unknown> }
  | { ok: false; code: string; text: string; data?: Record<string, unknown> };

/** mcp-server.ts: mcpReply. */
function reply(outcome: Outcome) {
  if (!outcome.ok)
    return {
      isError: true,
      content: [{ type: 'text', text: outcome.text }],
      structuredContent: {
        ok: false,
        code: outcome.code,
        message: outcome.text,
        ...(outcome.data ?? {}),
      },
    };
  return {
    isError: false,
    content: [{ type: 'text', text: outcome.text }],
    structuredContent: { ok: true, ...(outcome.data ?? {}) },
  };
}

/** mcp-server.ts: callerMatches; the display name is not compared. */
function callerMatches(authenticated: Caller, claimed: Caller): boolean {
  if (claimed.user_id !== authenticated.user_id) return false;
  if (claimed.is_admin !== authenticated.is_admin) return false;
  const have = [...authenticated.teams].sort();
  const say = [...claimed.teams].sort();
  return have.length === say.length && have.every((team, i) => team === say[i]);
}

/** mcp-server.ts: bearerTokenOf. */
function bearerTokenOf(header: string | string[] | undefined): string | null {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  return match ? match[1]! : null;
}

/** One call a tool received, as it came, and what the server answered. */
export interface BedCall {
  tool: string;
  args: Record<string, unknown>;
  /** Who the server took the call to be from: the member of the credential it came with. */
  as: string;
  answered: {
    ok: boolean;
    text: string;
    /** The category of a refusal. */
    code?: string;
    data?: Record<string, unknown>;
  };
}

/** The environments an answer to bed/list names, by id. */
export function listedBeds(call: BedCall | undefined): string[] {
  const beds = call?.answered.data?.beds;
  return Array.isArray(beds)
    ? beds.map((bed) => String((bed as { bed_id?: unknown }).bed_id))
    : [];
}

/**
 * The steps an answer to bed/get_onboarding or bed/save_onboarding says are done: the answer names them in square brackets,
 * and has none to name when the component holds no record.
 */
export function stepsDoneIn(answer: string): string[] {
  const named = /已完成 \[([^\]]*)\]/.exec(answer)?.[1];
  return !named || named === '无' ? [] : named.split('、');
}

export interface BedServer {
  /** The streamable HTTP endpoint. */
  url: string;
  /** What a member's Circle sends as its bearer token: the credential he has in the server's directory. */
  credentialOf(member: Caller): string;
  /** The tool calls the server received, in order. */
  calls(): BedCall[];
  /** The environments, by id, with who owns each and who holds it now. */
  beds(): { bed_id: string; owner: string; holder: string | null }[];
  /** The progress the server holds of an onboarding, as it is stored, or nothing. */
  progress(bedId: string): Readonly<BedProgress> | undefined;
}

export interface BedServerOptions {
  /** The members who have a credential. */
  members?: Caller[];
}

export async function startBedServer(
  t: TestContext,
  options: BedServerOptions = {},
): Promise<BedServer> {
  const members = options.members ?? [MEMBER_A, MEMBER_B];
  const credential = (member: Caller): string =>
    'bed-credential-of-' + member.user_id;
  /** mcp-server.ts: the server's tokens, a directory from a credential to the member it belongs to. */
  const tokens = new Map(members.map((member) => [credential(member), member]));
  const beds = new Map<string, StoredBed>();
  const onboarding = new Map<string, BedProgress>();
  const received: BedCall[] = [];
  let sequence = 0;
  const now = (): Date => new Date();

  /** store.ts: isAuthorized. */
  const authorized = (bed: StoredBed, caller: Caller): boolean =>
    caller.is_admin ||
    bed.owner.user_id === caller.user_id ||
    bed.shared_users.includes(caller.user_id) ||
    bed.shared_teams.some((team) => caller.teams.includes(team));

  /** store.ts: occupancyView. */
  const occupancyView = (bed: StoredBed) =>
    bed.occupancy === null
      ? null
      : {
          holder: bed.occupancy.holder_display,
          since: bed.occupancy.since,
          duration_seconds: Math.max(
            0,
            Math.floor(
              (now().getTime() - Date.parse(bed.occupancy.since)) / 1000,
            ),
          ),
        };

  /** store.ts: list. */
  const list = (caller: Caller): Outcome => {
    const visible = [...beds.values()]
      .filter((bed) => authorized(bed, caller))
      .sort((a, b) => a.inventory.bed_id.localeCompare(b.inventory.bed_id))
      .map((bed) => ({
        bed_id: bed.inventory.bed_id,
        owner: bed.owner.display_name,
        visibility: bed.visibility,
        ips: bed.inventory.devices.map((device) => device.management_ip),
        installed_builds: [
          ...new Set(
            bed.inventory.devices
              .map((device) => device.installed_build)
              .filter((build): build is string => !!build),
          ),
        ],
        licenses: [...bed.inventory.capabilities.licenses],
        occupancy: occupancyView(bed),
        devices: bed.inventory.devices.map((device) => ({
          name: device.name,
          role: device.role,
          model: device.model,
          management_ip: device.management_ip,
          health: device.health,
        })),
      }));
    return {
      ok: true,
      text: '已列出授权可访问环境 ' + visible.length + ' 套',
      data: { count: visible.length, beds: visible },
    };
  };

  /** store.ts: register, registerAsync. */
  const register = (caller: Caller, args: Json): Outcome => {
    const inventory = parseInventory(args.inventory);
    if (!inventory)
      return {
        ok: false,
        code: 'invalid_parameters',
        text: '参数无效：inventory 不符合 automation-bed-inventory@1。请补齐设备与能力清单后重试。',
      };
    const bedId = inventory.bed_id;
    const existing = beds.get(bedId);
    if (existing && existing.owner.user_id !== caller.user_id) {
      const held = existing.occupancy
        ? '（正由 ' +
          existing.occupancy.holder_display +
          ' 自 ' +
          existing.occupancy.since +
          ' 起占用）'
        : '';
      return {
        ok: false,
        code: 'permission_denied',
        text:
          '无权限：自动化测试环境 ' +
          bedId +
          ' 已归属 ' +
          existing.owner.display_name +
          held +
          '，无论当前审批设置如何都必须停下。请联系原主人分享或由管理员核对归属，严禁覆盖冒领。',
      };
    }
    if (existing?.occupancy && existing.occupancy.holder_id !== caller.user_id)
      return {
        ok: false,
        code: 'occupied',
        text:
          '已被占用：自动化测试环境 ' +
          bedId +
          ' 当前由 ' +
          existing.occupancy.holder_display +
          ' 自 ' +
          existing.occupancy.since +
          ' 起占用。请确认释放后再重新登记。',
      };
    const foreign = Array.isArray(args.foreign_activity)
      ? args.foreign_activity.filter(
          (item): item is string => typeof item === 'string',
        )
      : [];
    if (foreign.length > 0 && args.foreign_activity_confirmed !== true)
      return {
        ok: false,
        code: 'occupied',
        text:
          '已被占用：环境 ' +
          bedId +
          ' 检测到非本系统活动（' +
          foreign.join('；') +
          '），已停下且未修改他人环境。请向用户原样披露上述活动，经明确确认后再重试登记。',
        data: { foreign_activity: foreign, confirmation_required: true },
      };
    const diffs: string[] = [];
    const expected = isObject(args.expected_devices)
      ? (args.expected_devices as Record<string, number>)
      : {};
    for (const [role, expectedCount] of Object.entries(expected)) {
      const actual = inventory.devices.filter(
        (device) => device.role === role,
      ).length;
      if (actual !== expectedCount)
        diffs.push(
          role + '：需求 ' + expectedCount + ' 台，实际探测 ' + actual + ' 台',
        );
    }
    if (diffs.length > 0 && args.topology_diff_confirmed !== true)
      return {
        ok: false,
        code: 'invalid_parameters',
        text:
          '参数无效：环境 ' +
          bedId +
          ' 探测拓扑与需求存在差异（' +
          diffs.join('；') +
          '）。请向用户列出差异决定按现状登记（带 topology_diff_confirmed=true）还是补齐设备。',
        data: { diffs, confirmation_required: true },
      };
    const record: StoredBed = {
      inventory: structuredClone(inventory),
      owner: { user_id: caller.user_id, display_name: caller.display_name },
      visibility: existing?.visibility ?? 'owner_only',
      shared_users: existing?.shared_users ?? [],
      shared_teams: existing?.shared_teams ?? [],
      occupancy: existing?.occupancy ?? null,
      foreign_activity: [...foreign],
      residual_items: existing?.residual_items ?? [],
    };
    beds.set(bedId, record);
    return {
      ok: true,
      text:
        '已将自动化测试环境 ' +
        bedId +
        ' 登记到 ' +
        caller.display_name +
        ' 名下（当前可见范围：' +
        (record.visibility === 'owner_only' ? '仅本人可用' : '已分享') +
        '）',
      data: {
        bed_id: bedId,
        owner: record.owner,
        visibility: record.visibility,
        diffs,
      },
    };
  };

  /** store.ts: checkSpec. */
  const checkSpec = (bed: StoredBed, need: Spec) => {
    const missingDevices: string[] = [];
    for (const [role, wanted] of Object.entries(need.devices ?? {})) {
      const requiredModel = need.models?.[role];
      const matching = bed.inventory.devices.filter(
        (device) =>
          device.role === role &&
          (requiredModel === undefined || device.model === requiredModel),
      );
      if (matching.length < wanted) {
        if (requiredModel !== undefined) {
          const actualModels =
            bed.inventory.devices
              .filter((device) => device.role === role)
              .map((device) => device.model ?? '未标型号')
              .join('、') || '无';
          missingDevices.push(
            role +
              ' 型号 ' +
              requiredModel +
              '（需要 ' +
              wanted +
              ' 台，现有匹配 ' +
              matching.length +
              ' 台，当前型号：' +
              actualModels +
              '）',
          );
        } else
          missingDevices.push(
            role +
              '（需要 ' +
              wanted +
              ' 台，现有 ' +
              matching.length +
              ' 台）',
          );
      }
    }
    for (const wanted of need.device_models ?? []) {
      const needed = wanted.count ?? 1;
      const matching = bed.inventory.devices.filter(
        (device) =>
          device.role === wanted.role && device.model === wanted.model,
      );
      if (matching.length < needed)
        missingDevices.push(
          wanted.role +
            ' 型号 ' +
            wanted.model +
            '（需要 ' +
            needed +
            ' 台，现有 ' +
            matching.length +
            ' 台）',
        );
    }
    if (need.devices === undefined)
      for (const [role, requiredModel] of Object.entries(need.models ?? {})) {
        const matching = bed.inventory.devices.filter(
          (device) => device.role === role && device.model === requiredModel,
        );
        if (matching.length === 0)
          missingDevices.push(
            role + ' 型号 ' + requiredModel + '（需要至少 1 台）',
          );
      }
    const missingLicenses = (need.licenses ?? []).filter(
      (license) => !bed.inventory.capabilities.licenses.includes(license),
    );
    const missingLabels = Object.entries(need.labels ?? {})
      .filter(
        ([key, value]) => bed.inventory.capabilities.labels[key] !== value,
      )
      .map(([key, value]) => key + '=' + value);
    return {
      missingDevices,
      missingLicenses,
      missingLabels,
      ok:
        missingDevices.length === 0 &&
        missingLicenses.length === 0 &&
        missingLabels.length === 0,
    };
  };

  /** store.ts: evaluateNeed. */
  const evaluateNeed = (bed: StoredBed, need: Need) => {
    const spec = checkSpec(bed, need);
    const builds = [
      ...new Set(
        bed.inventory.devices
          .map((device) => device.installed_build)
          .filter((build): build is string => !!build),
      ),
    ];
    const buildMatched =
      !need.target_build || builds.includes(need.target_build);
    const missingDevices = new Set([
      ...spec.missingDevices,
      ...spec.missingLabels,
    ]);
    const missingLicenses = new Set(spec.missingLicenses);
    const allCases = [...(need.cases ?? []), ...(need.case_requirements ?? [])];
    const blockedAutoids: string[] = [];
    const compileableAutoids: string[] = [];
    for (const one of allCases) {
      const check = checkSpec(bed, one);
      if (check.ok) compileableAutoids.push(one.autoid);
      else {
        blockedAutoids.push(one.autoid);
        for (const device of check.missingDevices) missingDevices.add(device);
        for (const label of check.missingLabels) missingDevices.add(label);
        for (const license of check.missingLicenses)
          missingLicenses.add(license);
      }
    }
    return {
      buildMatched,
      topSpecOk: spec.ok,
      hasCases: allCases.length > 0,
      eligible: spec.ok && buildMatched && blockedAutoids.length === 0,
      missingDevices: [...missingDevices],
      missingLicenses: [...missingLicenses],
      blockedAutoids,
      compileableAutoids,
    };
  };

  /** mcp-server.ts: the parsing of bed/acquire's arguments; store.ts: acquire, acquireAsync. */
  const acquire = (caller: Caller, args: Json): Outcome => {
    if (typeof args.bed_id !== 'string' || args.bed_id === '')
      return {
        ok: false,
        code: 'invalid_parameters',
        text: '参数无效：bed/acquire 需要指定 bed_id。请选择要预订的环境后重试。',
      };
    const bedId = args.bed_id;
    const need = args.need === undefined ? undefined : parseNeed(args.need);
    if (args.need !== undefined && !need)
      return {
        ok: false,
        code: 'invalid_parameters',
        text: '参数无效：bed/acquire 的 need 形状不合要求。',
      };
    let cases: CaseSpec[] | undefined;
    if (args.case_requirements !== undefined) {
      const parsed = Array.isArray(args.case_requirements)
        ? args.case_requirements.map(parseCase)
        : [undefined];
      if (parsed.some((one) => !one))
        return {
          ok: false,
          code: 'invalid_parameters',
          text: '参数无效：bed/acquire 的 case_requirements 形状不合要求。',
        };
      cases = parsed as CaseSpec[];
    }
    const bed = beds.get(bedId);
    if (!bed)
      return {
        ok: false,
        code: 'not_found',
        text:
          '不存在：自动化平台未找到环境 ' +
          bedId +
          '。请先用 bed/list 核对可用环境后再预订。',
      };
    if (!authorized(bed, caller))
      return {
        ok: false,
        code: 'permission_denied',
        text:
          '无权限：当前账户未获授权使用环境 ' +
          bedId +
          '（主人：' +
          bed.owner.display_name +
          '）。请联系环境主人分享或请 Hub 管理员分配使用权限。',
      };
    if (bed.occupancy !== null) {
      const view = occupancyView(bed)!;
      return {
        ok: false,
        code: 'occupied',
        text:
          '已被占用：环境 ' +
          bedId +
          ' 当前由 ' +
          view.holder +
          ' 自 ' +
          view.since +
          ' 起占用（已持续 ' +
          view.duration_seconds +
          ' 秒），未设排队。请等待其释放，或经用户确认后执行 bed/force_release。',
        data: { bed_id: bedId, occupancy: view },
      };
    }
    const merged: Need | undefined =
      need || cases
        ? { ...(need ?? {}), ...(cases ? { case_requirements: cases } : {}) }
        : undefined;
    let partial:
      { compileable_autoids: string[]; blocked_autoids: string[] } | undefined;
    if (merged) {
      const evaluated = evaluateNeed(bed, merged);
      const gap =
        args.allow_partial_cases === true
          ? !evaluated.buildMatched ||
            !evaluated.topSpecOk ||
            (evaluated.hasCases && evaluated.compileableAutoids.length === 0)
          : !evaluated.eligible;
      if (gap) {
        const parts: string[] = [];
        if (!evaluated.buildMatched && merged.target_build)
          parts.push('缺少目标构建 ' + merged.target_build);
        if (evaluated.missingDevices.length > 0)
          parts.push('缺少设备/能力：' + evaluated.missingDevices.join('、'));
        if (evaluated.missingLicenses.length > 0)
          parts.push('缺少许可：' + evaluated.missingLicenses.join('、'));
        if (evaluated.blockedAutoids.length > 0)
          parts.push(
            '受阻用例（' +
              evaluated.blockedAutoids.length +
              ' 条）：' +
              evaluated.blockedAutoids.join('、'),
          );
        return {
          ok: false,
          code: 'invalid_parameters',
          text:
            '参数无效：环境 ' +
            bedId +
            ' 能力不足，未占用环境（' +
            parts.join('；') +
            '）。可先改用满足条件的环境、补齐能力，或明确选择仅编译可编用例（' +
            evaluated.compileableAutoids.length +
            ' 条）带 allow_partial_cases=true 预订。',
          data: {
            bed_id: bedId,
            missing_devices: evaluated.missingDevices,
            missing_licenses: evaluated.missingLicenses,
            blocked_autoids: evaluated.blockedAutoids,
            compileable_autoids: evaluated.compileableAutoids,
          },
        };
      }
      if (evaluated.hasCases)
        partial = {
          compileable_autoids: evaluated.compileableAutoids,
          blocked_autoids: evaluated.blockedAutoids,
        };
    }
    const bookingId =
      typeof args.booking_id === 'string'
        ? args.booking_id
        : 'run_syn_' + ++sequence;
    const since = now().toISOString();
    bed.occupancy = {
      holder_id: caller.user_id,
      holder_display: caller.display_name,
      since,
      booking_id: bookingId,
    };
    return {
      ok: true,
      text:
        '已不限时预订环境 ' +
        bedId +
        '（预订号 ' +
        bookingId +
        '，持有人 ' +
        caller.display_name +
        '）',
      data: {
        bed_id: bedId,
        booking_id: bookingId,
        holder: caller.display_name,
        since,
        ...(partial ?? {}),
      },
    };
  };

  /** mcp-server.ts: bed/get_onboarding, bed/save_onboarding, bed/reset_onboarding; store.ts: onboardingProgress. */
  const progressOf = (
    caller: Caller,
    action: 'get' | 'set' | 'reset',
    args: Json,
  ): Outcome => {
    if (typeof args.bed_id !== 'string' || args.bed_id === '')
      return {
        ok: false,
        code: 'invalid_parameters',
        text: '参数无效：缺少有效的 bed_id。',
      };
    const bedId = args.bed_id;
    const existingBed = beds.get(bedId);
    if (existingBed && !authorized(existingBed, caller))
      return {
        ok: false,
        code: 'permission_denied',
        text: '无权限：当前账户无权读写环境 ' + bedId + ' 的接入进度。',
      };
    let current = onboarding.get(bedId) ?? null;
    if (
      current &&
      current.owner_id !== caller.user_id &&
      !caller.is_admin &&
      !existingBed
    )
      return {
        ok: false,
        code: 'permission_denied',
        text: '无权限：当前账户无权读写他人接入中的环境 ' + bedId + ' 进度。',
      };
    const currentStep =
      typeof args.current_step === 'string' ? args.current_step : undefined;
    const completedStep =
      typeof args.completed_step === 'string' ? args.completed_step : undefined;
    const pendingSteps = Array.isArray(args.pending_steps)
      ? args.pending_steps.filter(
          (step): step is string => typeof step === 'string',
        )
      : undefined;
    const stepData = isObject(args.step_data) ? args.step_data : undefined;
    if (action === 'reset') {
      current = {
        bed_id: bedId,
        owner_id: caller.user_id,
        current_step: currentStep ?? 'inventory',
        completed_steps: [],
        pending_steps: pendingSteps ?? [],
        step_data: {},
        updated_at: now().toISOString(),
      };
      onboarding.set(bedId, current);
      return {
        ok: true,
        text:
          '已重置环境 ' +
          bedId +
          ' 的接入进度，从 ' +
          current.current_step +
          ' 开始',
        data: { progress: structuredClone(current) },
      };
    }
    if (action === 'set') {
      const completed = new Set(current?.completed_steps ?? []);
      if (completedStep) completed.add(completedStep);
      const pending = (pendingSteps ?? current?.pending_steps ?? []).filter(
        (step) => !completed.has(step),
      );
      current = {
        bed_id: bedId,
        owner_id: current?.owner_id ?? caller.user_id,
        current_step:
          currentStep ?? pending[0] ?? current?.current_step ?? 'completed',
        completed_steps: [...completed],
        pending_steps: pending,
        step_data: { ...(current?.step_data ?? {}), ...(stepData ?? {}) },
        updated_at: now().toISOString(),
      };
      onboarding.set(bedId, current);
      return {
        ok: true,
        text:
          '已记录环境 ' +
          bedId +
          ' 接入断点：已完成 [' +
          (current.completed_steps.join('、') || '无') +
          ']，下一步从 ' +
          current.current_step +
          ' 继续',
        data: { progress: structuredClone(current) },
      };
    }
    if (!current)
      return {
        ok: true,
        text: '环境 ' + bedId + ' 尚无中断接入记录，可从头开始接入',
        data: { progress: null },
      };
    return {
      ok: true,
      text:
        '环境 ' +
        bedId +
        ' 上次已完成 [' +
        (current.completed_steps.join('、') || '无') +
        ']，接着从 ' +
        current.current_step +
        ' 继续（不重复已完成步骤）',
      data: { progress: structuredClone(current) },
    };
  };

  const stub = await mcpStub(t, {
    name: 'automation-platform',
    tools: BED_TOOLS,
    // mcp-server.ts: authenticateRequest, before the path, the method and the body are looked at
    refuse: (request) => {
      const token = bearerTokenOf(request.headers.authorization);
      if (token !== null && tokens.has(token)) return undefined;
      return {
        status: 401,
        body: JSON.stringify({ code: 401, message: 'unauthorized' }),
      };
    },
    call: (request) => {
      const member = tokens.get(
        bearerTokenOf(request.headers.authorization) ?? '',
      )!;
      const tool = String(request.message?.params?.name);
      const args = (request.message?.params?.arguments ?? {}) as Json;
      const outcome = ((): Outcome => {
        // mcp-server.ts: a caller argument is checked before any tool is looked at
        if (args.caller !== undefined) {
          const claimed = parseCaller(args.caller);
          if (!claimed)
            return {
              ok: false,
              code: 'invalid_parameters',
              text: '参数无效：caller 身份对象字段不合要求。请核对调用者身份字段后重试。',
            };
          if (!callerMatches(member, claimed))
            return {
              ok: false,
              code: 'permission_denied',
              text: '无权限：传入的 caller 身份与当前认证令牌所属账户不符，拒绝冒名调用。',
              data: { count: 0, beds: [] },
            };
        }
        if (tool === 'bed/list') return list(member);
        if (tool === 'bed/register') return register(member, args);
        if (tool === 'bed/acquire') return acquire(member, args);
        if (tool === 'bed/get_onboarding')
          return progressOf(member, 'get', args);
        if (tool === 'bed/save_onboarding')
          return progressOf(member, 'set', args);
        if (tool === 'bed/reset_onboarding')
          return progressOf(member, 'reset', args);
        return {
          ok: false,
          code: 'invalid_parameters',
          text: '这个测试用的服务不做 ' + tool + '。',
        };
      })();
      received.push({
        tool,
        args: structuredClone(args),
        as: member.user_id,
        answered: {
          ok: outcome.ok,
          text: outcome.text,
          ...(outcome.ok ? {} : { code: outcome.code }),
          ...(outcome.data ? { data: structuredClone(outcome.data) } : {}),
        },
      });
      return reply(outcome);
    },
  });
  return {
    url: stub.url,
    credentialOf: (member) => {
      const known = [...tokens.entries()].find(
        ([, one]) => one.user_id === member.user_id,
      );
      if (!known)
        throw new Error(member.user_id + ' has no credential in this server');
      return known[0];
    },
    calls: () => structuredClone(received),
    beds: () =>
      [...beds.values()].map((bed) => ({
        bed_id: bed.inventory.bed_id,
        owner: bed.owner.user_id,
        holder: bed.occupancy?.holder_id ?? null,
      })),
    progress: (bedId) => {
      const found = onboarding.get(bedId);
      return found ? structuredClone(found) : undefined;
    },
  };
}

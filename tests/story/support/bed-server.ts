// A stand-in for the environment management component (automation-platform): an MCP server whose tools are named bed/*.
// The component lives in the Hub repository and is not built into Circle. Every shape here follows the component's source in
// that repository (packs/system/automation-platform), not how Circle reads it:
//   mcp-server.ts  the tool names, descriptions, input schemas, annotations and _meta (AUTOMATION_PLATFORM_TOOL_DEFINITIONS);
//                  how the caller is read (parseCaller: the caller argument of the call, or the server's default member when
//                  the call names none); the reply of a tool (mcpReply: isError, one text block, structuredContent with ok);
//                  the one bearer token the endpoint asks for (authorized).
//   types.ts       the inventory of an environment (automation-bed-inventory@1) and the caller (user_id, display_name, teams,
//                  is_admin).
//   store.ts       what register, list and acquire do and the words of their refusals: who may use an environment
//                  (isAuthorized), the stop for activity that is not the system's own and for a topology that differs from
//                  what was asked (register), the stop for an occupied environment and for a gap in what it has (acquire).
//   contracts/generated/vocabulary.ts (Hub)  KNOWLEDGE_GRANT_ACTION, the two values of op in bed/share.
// Read on 2026-11-28 from the Hub export that agy's batch for the automation environment component made. Only list, register
// and acquire answer; any other bed/* tool answers that this stand-in does not do it. When the component's contract changes,
// change this file from its source.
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

/** mcp-server.ts: AUTOMATION_PLATFORM_TOOL_DEFINITIONS, as the server lists them. */
export const BED_TOOLS: StubTool[] = [
  {
    name: 'bed/list',
    description:
      'List authorized automation test environments with IP, build, license, and current occupancy summary.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: { caller: { type: 'object' } },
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
        caller: { type: 'object' },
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
        caller: { type: 'object' },
        inventory: { type: 'object' },
        rules_identity_sha256: { type: 'string' },
        foreign_activity: { type: 'array', items: { type: 'string' } },
        foreign_activity_confirmed: { type: 'boolean' },
        expected_devices: { type: 'object' },
        topology_diff_confirmed: { type: 'boolean' },
      },
    },
    annotations: { ...MUTATE },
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
        caller: { type: 'object' },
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
        caller: { type: 'object' },
        bed_id: { type: 'string' },
        booking_id: { type: 'string' },
        need: { type: 'object' },
        case_requirements: { type: 'array', items: { type: 'object' } },
        allow_partial_cases: { type: 'boolean' },
      },
    },
    annotations: { ...MUTATE },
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
        caller: { type: 'object' },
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
        caller: { type: 'object' },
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
    name: 'bed/recheck',
    description:
      'Re-verify gateway rules identity, device IP/build changes, credentials, and reachability before compile (13-2/14-3).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        caller: { type: 'object' },
        bed_id: { type: 'string' },
        probe: { type: 'object' },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/precheck',
    description:
      'Run structured pre-compile or pre-dispatch environment precheck (env-precheck-contract@1, 11-3).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id'],
      properties: {
        caller: { type: 'object' },
        bed_id: { type: 'string' },
        probe: { type: 'object' },
      },
    },
    annotations: { ...READ },
  },
  {
    name: 'bed/upgrade',
    description:
      'Upgrade devices of a bed via version-server after disclosing estimated duration and confirming (09-3/Step 15).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['bed_id', 'target_build'],
      properties: {
        caller: { type: 'object' },
        bed_id: { type: 'string' },
        target_build: { type: 'string' },
        confirmed: { type: 'boolean' },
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

/** mcp-server.ts: the member a call is made as when it names none (deps.defaultCaller ?? ...). */
const DEFAULT_CALLER: Caller = {
  user_id: 'usr_default',
  display_name: '默认成员',
  teams: [],
  is_admin: false,
};

/** types.ts: BedDeviceSchema, the part these tests use. */
export interface BedDevice {
  name: string;
  role: string;
  management_ip: string;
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
      interfaces: ['eth0'],
      dispatch_target: true,
      health: 'healthy',
    })),
    capabilities: { labels: {}, licenses: [] },
    reserved_ips: [],
  };
}

interface Bed {
  inventory: { bed_id: string; devices: BedDevice[] };
  owner: Caller;
  occupancy: { holder: Caller; booking_id: string } | null;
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

/** mcp-server.ts: parseCaller; a caller that is not a strict object of the schema is refused. */
function callerOf(raw: unknown): Caller | undefined {
  if (raw === undefined) return DEFAULT_CALLER;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const given = raw as Record<string, unknown>;
  const known = ['user_id', 'display_name', 'teams', 'is_admin'];
  if (Object.keys(given).some((key) => !known.includes(key))) return undefined;
  if (typeof given.user_id !== 'string' || !given.user_id) return undefined;
  if (typeof given.display_name !== 'string' || !given.display_name)
    return undefined;
  if (
    given.teams !== undefined &&
    !(
      Array.isArray(given.teams) &&
      given.teams.every((team) => typeof team === 'string')
    )
  )
    return undefined;
  if (given.is_admin !== undefined && typeof given.is_admin !== 'boolean')
    return undefined;
  return {
    user_id: given.user_id,
    display_name: given.display_name,
    teams: (given.teams as string[] | undefined) ?? [],
    is_admin: (given.is_admin as boolean | undefined) ?? false,
  };
}

/** One call a tool received, as it came, and what the server answered. */
export interface BedCall {
  tool: string;
  args: Record<string, unknown>;
  answered: { ok: boolean; text: string; data?: Record<string, unknown> };
}

export interface BedServer {
  /** The streamable HTTP endpoint. */
  url: string;
  /** The bearer token the endpoint asks for: one for everybody. */
  token: string;
  /** The tool calls the server received, in order. */
  calls(): BedCall[];
  /** The environments, by id, with who owns each and who holds it now. */
  beds(): { bed_id: string; owner: string; holder: string | null }[];
}

export async function startBedServer(t: TestContext): Promise<BedServer> {
  const token = 'bed-endpoint-token';
  const beds = new Map<string, Bed>();
  const received: BedCall[] = [];
  /** store.ts: isAuthorized (nothing is shared in these tests). */
  const authorized = (bed: Bed, caller: Caller): boolean =>
    caller.is_admin || bed.owner.user_id === caller.user_id;

  const list = (caller: Caller): Outcome => {
    const visible = [...beds.values()].filter((bed) => authorized(bed, caller));
    return {
      ok: true,
      text: '已列出授权可访问环境 ' + visible.length + ' 套',
      data: {
        count: visible.length,
        beds: visible.map((bed) => ({
          bed_id: bed.inventory.bed_id,
          owner: bed.owner.display_name,
          devices: bed.inventory.devices,
        })),
      },
    };
  };

  const register = (caller: Caller, args: Record<string, unknown>): Outcome => {
    const inventory = args.inventory as Bed['inventory'];
    const existing = beds.get(inventory.bed_id);
    if (existing && existing.owner.user_id !== caller.user_id)
      return {
        ok: false,
        code: 'permission_denied',
        text:
          '无权限：自动化测试环境 ' +
          inventory.bed_id +
          ' 已归属 ' +
          existing.owner.display_name +
          '，无论当前审批设置如何都必须停下。请联系原主人分享或由管理员核对归属，严禁覆盖冒领。',
      };
    if (
      existing?.occupancy &&
      existing.occupancy.holder.user_id !== caller.user_id
    )
      return {
        ok: false,
        code: 'occupied',
        text:
          '已被占用：自动化测试环境 ' +
          inventory.bed_id +
          ' 当前由 ' +
          existing.occupancy.holder.display_name +
          ' 占用。请确认释放后再重新登记。',
      };
    const foreign = Array.isArray(args.foreign_activity)
      ? (args.foreign_activity as string[])
      : [];
    if (foreign.length > 0 && args.foreign_activity_confirmed !== true)
      return {
        ok: false,
        code: 'occupied',
        text:
          '已被占用：环境 ' +
          inventory.bed_id +
          ' 检测到非本系统活动（' +
          foreign.join('；') +
          '），已停下且未修改他人环境。请向用户原样披露上述活动，经明确确认后再重试登记。',
        data: { foreign_activity: foreign, confirmation_required: true },
      };
    const diffs: string[] = [];
    const expected = (args.expected_devices ?? {}) as Record<string, number>;
    for (const [role, count] of Object.entries(expected)) {
      const actual = inventory.devices.filter(
        (device) => device.role === role,
      ).length;
      if (actual !== count)
        diffs.push(
          role + '：需求 ' + count + ' 台，实际探测 ' + actual + ' 台',
        );
    }
    if (diffs.length > 0 && args.topology_diff_confirmed !== true)
      return {
        ok: false,
        code: 'invalid_parameters',
        text:
          '参数无效：环境 ' +
          inventory.bed_id +
          ' 探测拓扑与需求存在差异（' +
          diffs.join('；') +
          '）。请向用户列出差异决定按现状登记（带 topology_diff_confirmed=true）还是补齐设备。',
        data: { diffs, confirmation_required: true },
      };
    beds.set(inventory.bed_id, {
      inventory: structuredClone(inventory),
      owner: caller,
      occupancy: existing?.occupancy ?? null,
    });
    return {
      ok: true,
      text:
        '已将自动化测试环境 ' +
        inventory.bed_id +
        ' 登记到 ' +
        caller.display_name +
        ' 名下（当前可见范围：仅本人可用）',
      data: { bed_id: inventory.bed_id, diffs },
    };
  };

  const acquire = (caller: Caller, args: Record<string, unknown>): Outcome => {
    const bedId = String(args.bed_id);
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
    if (bed.occupancy)
      return {
        ok: false,
        code: 'occupied',
        text:
          '已被占用：环境 ' +
          bedId +
          ' 当前由 ' +
          bed.occupancy.holder.display_name +
          ' 占用，未设排队。',
      };
    // store.ts: #evaluateNeed / #checkSpec, the devices of each case and of the whole need
    const have = (role: string): number =>
      bed.inventory.devices.filter((device) => device.role === role).length;
    const lacking = (devices: Record<string, number> | undefined): string[] =>
      Object.entries(devices ?? {})
        .filter(([role, count]) => have(role) < count)
        .map(
          ([role, count]) =>
            role + '（需要 ' + count + ' 台，现有 ' + have(role) + ' 台）',
        );
    const need = (args.need ?? {}) as { devices?: Record<string, number> };
    const cases = (
      Array.isArray(args.case_requirements) ? args.case_requirements : []
    ) as { autoid: string; devices?: Record<string, number> }[];
    const blocked = cases.filter((one) => lacking(one.devices).length > 0);
    const compileable = cases.filter(
      (one) => lacking(one.devices).length === 0,
    );
    const topGap = lacking(need.devices);
    const gap =
      args.allow_partial_cases === true
        ? topGap.length > 0 || (cases.length > 0 && compileable.length === 0)
        : topGap.length > 0 || blocked.length > 0;
    if (gap)
      return {
        ok: false,
        code: 'invalid_parameters',
        text:
          '参数无效：环境 ' +
          bedId +
          ' 能力不足，未占用环境（' +
          [
            ...(topGap.length ? ['缺少设备/能力：' + topGap.join('、')] : []),
            ...(blocked.length
              ? [
                  '受阻用例（' +
                    blocked.length +
                    ' 条）：' +
                    blocked.map((one) => one.autoid).join('、'),
                ]
              : []),
          ].join('；') +
          '）。可先改用满足条件的环境、补齐能力，或明确选择仅编译可编用例（' +
          compileable.length +
          ' 条）带 allow_partial_cases=true 预订。',
        data: {
          bed_id: bedId,
          blocked_autoids: blocked.map((one) => one.autoid),
          compileable_autoids: compileable.map((one) => one.autoid),
        },
      };
    const bookingId =
      typeof args.booking_id === 'string' ? args.booking_id : 'run_syn_1';
    bed.occupancy = { holder: caller, booking_id: bookingId };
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
        blocked_autoids: blocked.map((one) => one.autoid),
      },
    };
  };

  const stub = await mcpStub(t, {
    name: 'automation-platform',
    tools: BED_TOOLS,
    // mcp-server.ts: authorized
    refuse: (request) =>
      request.headers.authorization === 'Bearer ' + token
        ? undefined
        : {
            status: 401,
            body: JSON.stringify({ code: 401, message: 'unauthorized' }),
          },
    call: (request) => {
      const tool = String(request.message?.params?.name);
      const args = (request.message?.params?.arguments ?? {}) as Record<
        string,
        unknown
      >;
      const caller = callerOf(args.caller);
      const outcome: Outcome = !caller
        ? {
            ok: false,
            code: 'invalid_parameters',
            text: '参数无效：caller 身份对象字段不合要求。请核对调用者身份字段后重试。',
          }
        : tool === 'bed/list'
          ? list(caller)
          : tool === 'bed/register'
            ? register(caller, args)
            : tool === 'bed/acquire'
              ? acquire(caller, args)
              : {
                  ok: false,
                  code: 'invalid_parameters',
                  text: '这个测试用的服务不做 ' + tool + '。',
                };
      received.push({
        tool,
        args: structuredClone(args),
        answered: {
          ok: outcome.ok,
          text: outcome.text,
          ...(outcome.data ? { data: structuredClone(outcome.data) } : {}),
        },
      });
      return reply(outcome);
    },
  });
  return {
    url: stub.url,
    token,
    calls: () => structuredClone(received),
    beds: () =>
      [...beds.values()].map((bed) => ({
        bed_id: bed.inventory.bed_id,
        owner: bed.owner.user_id,
        holder: bed.occupancy?.holder.user_id ?? null,
      })),
  };
}

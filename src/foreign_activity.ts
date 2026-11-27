import { redactSecrets } from './secrets.js';

export const FOREIGN_ACTIVITY_SCHEMA = 'foreign-activity-scan@1' as const;

export type ForeignActivityKind = 'process' | 'session' | 'lock' | 'gateway';

export interface ForeignActivityItem {
  kind: ForeignActivityKind;
  summary: string;
  pid?: number;
  user?: string;
  detail: string;
}

export interface ForeignActivityReport {
  schema: typeof FOREIGN_ACTIVITY_SCHEMA;
  endpoint: string;
  detected: boolean;
  activities: ForeignActivityItem[];
  requires_confirmation: boolean;
  read_only: true;
  disclosure_zh: string;
}

export interface ForeignActivityScanInput {
  endpoint: string;
  probes?: readonly string[];
  runReadOnly?: (command: string) => Promise<string>;
  observed?: readonly ForeignActivityItem[];
  secrets?: Record<string, string>;
  ignoreUsers?: readonly string[];
  ignoreProcesses?: readonly string[];
}

export const DEFAULT_FOREIGN_SCAN_PROBES: readonly string[] = [
  'ps -eo pid=,user=,comm=,args=',
  'who',
];

const MUTATING_OR_UNSAFE_CMD =
  /(?:^|[;&|]\s*)(?:kill|pkill|killall|rm|mv|cp|chmod|chown|systemctl|service|docker|podman|tee|sed|awk|reboot|shutdown)\b|[><`$\r\n\0]/i;

const ALLOWED_PROBE_HEAD = /^(?:ps|who|w|last|ls|lsof|pgrep|ss|netstat)\b/;

/** Verifies a foreign-activity probe command is strictly read-only. */
export function isReadOnlyForeignScanCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || MUTATING_OR_UNSAFE_CMD.test(trimmed)) return false;
  return ALLOWED_PROBE_HEAD.test(trimmed);
}

function sanitizeText(text: string, secrets: Record<string, string>): string {
  return redactSecrets(text, secrets).replace(/\s+/g, ' ').trim();
}

/** Parses `ps -eo pid=,user=,comm=,args=` output lines into structured activity items. */
export function parseForeignProcessOutput(
  output: string,
  options: {
    secrets?: Record<string, string>;
    ignoreUsers?: readonly string[];
    ignoreProcesses?: readonly string[];
  } = {},
): ForeignActivityItem[] {
  const secrets = options.secrets ?? {};
  const ignoredUsers = new Set(
    (options.ignoreUsers ?? []).map((u) => u.trim().toLowerCase()),
  );
  const ignoredProcs = new Set(
    (options.ignoreProcesses ?? []).map((p) => p.trim().toLowerCase()),
  );
  const items: ForeignActivityItem[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const psMatch = /^(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (psMatch) {
      const pid = Number(psMatch[1]);
      const user = sanitizeText(psMatch[2]!, secrets);
      const comm = sanitizeText(psMatch[3]!, secrets);
      const args = sanitizeText(psMatch[4] ?? comm, secrets);
      if (
        ignoredUsers.has(user.toLowerCase()) ||
        ignoredProcs.has(comm.toLowerCase()) ||
        /\bps\b/.test(comm)
      ) {
        continue;
      }
      const isGateway = /gateway|compile|runner|apv/i.test(`${comm} ${args}`);
      items.push({
        kind: isGateway ? 'gateway' : 'process',
        summary: `${comm} (PID ${pid}, 用户 ${user})`,
        pid,
        user,
        detail: args,
      });
      continue;
    }
    const whoMatch = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line);
    if (whoMatch) {
      const user = sanitizeText(whoMatch[1]!, secrets);
      if (ignoredUsers.has(user.toLowerCase())) continue;
      items.push({
        kind: 'session',
        summary: `登录会话 ${user} (${sanitizeText(whoMatch[2]!, secrets)})`,
        user,
        detail: sanitizeText(whoMatch[3]!, secrets),
      });
    }
  }
  return items;
}

function buildDisclosureZh(
  endpoint: string,
  activities: readonly ForeignActivityItem[],
): string {
  if (!activities.length) {
    return `已在 ${endpoint} 完成只读检查，未发现其他正在运行的进程、会话或占用锁。`;
  }
  const lines = activities.map(
    (item) => `- [${item.kind}] ${item.summary}：${item.detail}`,
  );
  return [
    `现成环境 ${endpoint} 上发现其他系统或用户仍在运行，未触动任何他人进程、会话或锁；请确认是否继续接入：`,
    ...lines,
  ].join('\n');
}

/**
 * Runs a strictly read-only pre-onboarding scan for foreign processes, user
 * sessions, locks, or active gateways on an existing jump host/environment and
 * formats a verbatim non-secret disclosure for explicit user confirmation.
 */
export async function foreignActivityScan(
  input: ForeignActivityScanInput,
): Promise<ForeignActivityReport> {
  const secrets = input.secrets ?? {};
  const endpoint = sanitizeText(input.endpoint, secrets);
  if (!endpoint) throw new Error('foreignActivityScan requires an endpoint');

  const activities: ForeignActivityItem[] = [];
  for (const item of input.observed ?? []) {
    activities.push({
      kind: item.kind,
      summary: sanitizeText(item.summary, secrets),
      ...(item.pid !== undefined ? { pid: item.pid } : {}),
      ...(item.user ? { user: sanitizeText(item.user, secrets) } : {}),
      detail: sanitizeText(item.detail, secrets),
    });
  }

  if (input.runReadOnly) {
    const probes = input.probes ?? DEFAULT_FOREIGN_SCAN_PROBES;
    for (const command of probes) {
      if (!isReadOnlyForeignScanCommand(command)) {
        throw new Error(
          `foreignActivityScan refused non-read-only probe command: ${command}`,
        );
      }
      const output = await input.runReadOnly(command);
      activities.push(
        ...parseForeignProcessOutput(output, {
          secrets,
          ignoreUsers: input.ignoreUsers,
          ignoreProcesses: input.ignoreProcesses,
        }),
      );
    }
  }

  const detected = activities.length > 0;
  return {
    schema: FOREIGN_ACTIVITY_SCHEMA,
    endpoint,
    detected,
    activities,
    requires_confirmation: detected,
    read_only: true,
    disclosure_zh: buildDisclosureZh(endpoint, activities),
  };
}

export interface ForeignActivityGateDecision {
  proceed: boolean;
  requires_confirmation: boolean;
  disclosure_zh: string;
}

/**
 * Enforces 11-4 policy: when foreign activity is detected, onboarding must pause
 * and disclose what is running until the user explicitly confirms, regardless of
 * approval mode, without killing or altering any foreign activity.
 */
export function gateForeignActivity(
  report: ForeignActivityReport,
  options: { confirmed?: boolean; autoMode?: boolean } = {},
): ForeignActivityGateDecision {
  if (report.detected && options.confirmed !== true) {
    return {
      proceed: false,
      requires_confirmation: true,
      disclosure_zh: report.disclosure_zh,
    };
  }
  return {
    proceed: true,
    requires_confirmation: report.detected,
    disclosure_zh: report.disclosure_zh,
  };
}

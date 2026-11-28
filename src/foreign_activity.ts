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
  /**
   * True only when Circle itself read the environment, through a console that answered. False means nothing was looked at:
   * what runs there is not known, `detected: false` is then no finding, and what a model reported stays a claim.
   */
  looked: boolean;
  disclosure_zh: string;
}

export interface ForeignActivityScanInput {
  endpoint: string;
  probes?: readonly string[];
  /** Types one read-only line to a console of the environment and returns what the console printed for it. */
  runReadOnly?: (command: string) => Promise<string>;
  /** Why there is no console to read through, for the answer that says nothing was looked at. */
  unreadReason?: string;
  /** What a model reports it saw: a claim, never a read, so it cannot make a scan count as looked. */
  observed?: readonly ForeignActivityItem[];
  secrets?: Record<string, string>;
  ignoreUsers?: readonly string[];
  ignoreProcesses?: readonly string[];
  /** The call's own signal: a read that fails because the call was stopped is a stop, not an unread environment. */
  signal?: AbortSignal;
}

export const DEFAULT_FOREIGN_SCAN_PROBES: readonly string[] = [
  'ps -eo pid=,user=,comm=,args=',
  'who',
];

const MUTATING_OR_UNSAFE_CMD =
  /(?:^|[;&|]\s*)(?:kill|pkill|killall|rm|mv|cp|chmod|chown|systemctl|service|docker|podman|tee|sed|awk|reboot|shutdown)\b|[><`$\r\n\0]/i;

const ALLOWED_PROBE_HEAD = /^(?:ps|who|w|last|ls|lsof|pgrep|ss|netstat)\b/;

// A line of `who`, `w` or `last`: the user, then the terminal the login sits on. Anything else a console shows around the
// listing (its banner, its prompt, the echo of the line typed) has no terminal there and is not a login.
const LOGIN_LINE = /^(\S+)\s+((?:pts\/|tty|console|:\d)\S*)\s+(.+)$/;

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
    const whoMatch = LOGIN_LINE.exec(line);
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
  unread: string,
): string {
  const lines = activities.map(
    (item) => `- [${item.kind}] ${item.summary}：${item.detail}`,
  );
  if (unread) {
    // Not looked at is not known: no finding, and no "none found", is said of what runs there
    return [
      `没有读到 ${endpoint} 上正在运行什么：${unread}。`,
      '不知道上面有没有别的系统在用，不能当作没有；接入先不往下走。',
      ...(lines.length
        ? ['下面是已经收到的内容，不完整，不能当作这套环境上的全部：', ...lines]
        : []),
    ].join('\n');
  }
  if (!activities.length) {
    return `已在 ${endpoint} 完成只读检查，未发现其他正在运行的进程、会话或占用锁。`;
  }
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

  // What stops Circle from having looked, in words; empty once a console has answered
  let unread = '';
  if (input.runReadOnly) {
    const probes = input.probes ?? DEFAULT_FOREIGN_SCAN_PROBES;
    // Every line is checked before one is typed: a refused line leaves the environment untouched
    for (const command of probes) {
      if (!isReadOnlyForeignScanCommand(command)) {
        throw new Error(
          `foreignActivityScan refused non-read-only probe command: ${command}`,
        );
      }
    }
    let answered = 0;
    for (const command of probes) {
      let output: string;
      try {
        output = await input.runReadOnly(command);
      } catch (error) {
        // A call that was stopped is a stop, not an environment nobody read
        if (input.signal?.aborted) throw error;
        unread = `读取时出错：${error instanceof Error ? error.message : String(error)}`;
        break;
      }
      if (output.trim()) answered++;
      activities.push(
        ...parseForeignProcessOutput(output, {
          secrets,
          ignoreUsers: input.ignoreUsers,
          ignoreProcesses: input.ignoreProcesses,
        }),
      );
    }
    if (!unread && answered === 0)
      unread = probes.length
        ? '终端对探测命令没有返回任何内容'
        : '没有给探测命令';
  } else {
    unread = input.unreadReason ?? '没有给出可以用来读取这套环境的终端';
  }

  const looked = unread === '';
  // A listing read again shows what an earlier one showed: each activity is told once
  const told = new Set<string>();
  const distinct = activities.filter((item) => {
    const key = JSON.stringify([
      item.kind,
      item.summary,
      item.detail,
      item.user,
    ]);
    if (told.has(key)) return false;
    told.add(key);
    return true;
  });
  const detected = distinct.length > 0;
  return {
    schema: FOREIGN_ACTIVITY_SCHEMA,
    endpoint,
    detected,
    activities: distinct,
    // Only what Circle read can ask the person to decide; a claim nobody read asks him nothing yet
    requires_confirmation: looked && detected,
    read_only: true,
    looked,
    disclosure_zh: buildDisclosureZh(
      endpoint,
      distinct,
      sanitizeText(unread, secrets),
    ),
  };
}

export interface ForeignActivityGateDecision {
  proceed: boolean;
  requires_confirmation: boolean;
  /** False: nothing was looked at, so nothing is known, and no confirmation can stand in for a read. */
  looked: boolean;
  disclosure_zh: string;
}

/**
 * Enforces 11-4 policy: when foreign activity is detected, onboarding must pause
 * and disclose what is running until the user explicitly confirms, regardless of
 * approval mode, without killing or altering any foreign activity. A scan that
 * did not look at the environment never lets onboarding go on: not looked at is
 * not known, and the person cannot decide about what he was not shown.
 */
export function gateForeignActivity(
  report: ForeignActivityReport,
  options: { confirmed?: boolean; autoMode?: boolean } = {},
): ForeignActivityGateDecision {
  if (!report.looked) {
    return {
      proceed: false,
      requires_confirmation: false,
      looked: false,
      disclosure_zh: report.disclosure_zh,
    };
  }
  if (report.detected && options.confirmed !== true) {
    return {
      proceed: false,
      requires_confirmation: true,
      looked: true,
      disclosure_zh: report.disclosure_zh,
    };
  }
  return {
    proceed: true,
    requires_confirmation: report.detected,
    looked: true,
    disclosure_zh: report.disclosure_zh,
  };
}

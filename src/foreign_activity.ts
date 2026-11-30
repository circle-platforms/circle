import { createHash } from 'node:crypto';
import { redactSecrets } from './secrets.js';

export const FOREIGN_ACTIVITY_SCHEMA = 'foreign-activity-scan@1' as const;

export type ForeignActivityKind = 'process' | 'session' | 'lock' | 'gateway';

export interface ForeignActivityItem {
  kind: ForeignActivityKind;
  summary: string;
  pid?: number;
  user?: string;
  detail: string;
  /**
   * The call asked the scan to leave this out. It is listed all the same and still counts as another system's activity: what
   * a call asks to leave out is never taken from what the person is told or from what decides whether onboarding goes on.
   */
  asked_to_leave_out?: true;
}

/** The login a console made, as the console itself names it: the user, and the terminal the login sits on. */
export interface OwnLogin {
  user: string;
  tty: string;
}

/**
 * What one confirmation keeps of an item the scan read and counted as another system's: its identity, and a short description
 * for the person's eyes. The identity is a digest of what the item is (its kind, the user, the program and what it was started
 * with), never of its process number or the terminal it sits on, so the same program started again is the same item.
 */
export interface ReadActivity {
  digest: string;
  kind: ForeignActivityKind;
  user?: string;
  summary: string;
}

/** The listing the person last confirmed for a host: the identities of what he was shown and agreed to go on beside. */
export interface ForeignActivityBaseline {
  /** When he confirmed it, in milliseconds since the epoch. */
  confirmed_at: number;
  digests: ReadonlySet<string>;
}

export interface ForeignActivityReport {
  schema: typeof FOREIGN_ACTIVITY_SCHEMA;
  endpoint: string;
  detected: boolean;
  /**
   * What the person has to decide on: what the scan read that the listing he last confirmed does not hold (all of it where
   * there is no such listing), and what a model only says it saw.
   */
  activities: ForeignActivityItem[];
  /**
   * What the scan read that the listing he last confirmed already holds: told here, not listed to him again and not counted.
   * Empty where he has confirmed nothing for this host, or the scan read nothing.
   */
  known: ForeignActivityItem[];
  /** Present where a listing he confirmed was applied: when he confirmed it, and how many of the items read are in it. */
  baseline?: { confirmed_at: number; known: number };
  /**
   * What the console itself showed to be this conversation's own: the login it made, which it names when asked. Told to the
   * person, and not counted as another system's.
   */
  own: ForeignActivityItem[];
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
  /**
   * Names a call asks the scan to leave out. They only mark: what they name is listed all the same, and it still counts as
   * another system's activity. Only the console says which login is the conversation's own.
   */
  ignoreUsers?: readonly string[];
  ignoreProcesses?: readonly string[];
  /** The call's own signal: a read that fails because the call was stopped is a stop, not an unread environment. */
  signal?: AbortSignal;
  /**
   * The listing the person last confirmed for this host, kept by Circle and never taken from a call. What the scan read that is
   * in it is told as known and not asked about again; only what is not in it waits for him.
   */
  baseline?: ForeignActivityBaseline;
  /**
   * Called once, when the scan read the environment, with everything it read and counted as another system's (what a
   * baseline holds and what it does not), each identity once: what a confirmation of this scan keeps.
   */
  onRead?: (read: ReadActivity[]) => void;
}

export const DEFAULT_FOREIGN_SCAN_PROBES: readonly string[] = [
  'ps -eo pid=,user=,comm=,args=',
  'who',
];

/**
 * The line the scan types to learn which login the console itself made: the console answers for itself with the one login it
 * stands on. It is typed only when a listing shows a login that could be that one.
 */
export const OWN_LOGIN_PROBE = 'who am i';

const MUTATING_OR_UNSAFE_CMD =
  /(?:^|[;&|]\s*)(?:kill|pkill|killall|rm|mv|cp|chmod|chown|systemctl|service|docker|podman|tee|sed|awk|reboot|shutdown)\b|[><`$\r\n\0]/i;

const ALLOWED_PROBE_HEAD = /^(?:ps|who|w|last|ls|lsof|pgrep|ss|netstat)\b/;

// A line of `who`, `w` or `last`: the user, then the terminal the login sits on. Anything else a console shows around the
// listing (its banner, its prompt, the echo of the line typed) has no terminal there and is not a login.
const LOGIN_LINE = /^(\S+)\s+((?:pts\/|tty|console|:\d)\S*)\s+(.+)$/;

// The process of a login's session as sshd titles it: `sshd: user@pts/0` (`sshd-session` in newer releases)
const SSHD_SESSION = /^sshd(?:-session)?: ([^@\s]+)@(\S+)/;

/** Verifies a foreign-activity probe command is strictly read-only. */
export function isReadOnlyForeignScanCommand(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed || MUTATING_OR_UNSAFE_CMD.test(trimmed)) return false;
  return ALLOWED_PROBE_HEAD.test(trimmed);
}

function sanitizeText(text: string, secrets: Record<string, string>): string {
  return redactSecrets(text, secrets).replace(/\s+/g, ' ').trim();
}

/** One line of a listing, the login it stands for where it names one, and the identity of what it lists. */
interface Listed {
  item: ForeignActivityItem;
  login?: OwnLogin;
  digest: string;
}

const digestOf = (identity: readonly string[]): string =>
  createHash('sha256').update(JSON.stringify(identity)).digest('hex');

// A login's terminal, and the sshd process that holds it, carry a number that is another one at every login
const TERMINAL_NUMBER = /\b(pts\/|tty)\d+/g;

/** Where a login came from, as `who` shows it in brackets behind the time: none for a login on the host's own console. */
const loginOrigin = (detail: string): string =>
  /\(([^()]*)\)\s*$/.exec(detail)?.[1]?.trim() ?? '';

function parseListing(
  output: string,
  options: {
    secrets?: Record<string, string>;
    ignoreUsers?: readonly string[];
    ignoreProcesses?: readonly string[];
  },
): Listed[] {
  const secrets = options.secrets ?? {};
  const askedUsers = new Set(
    (options.ignoreUsers ?? []).map((u) => u.trim().toLowerCase()),
  );
  const askedProcs = new Set(
    (options.ignoreProcesses ?? []).map((p) => p.trim().toLowerCase()),
  );
  const listed: Listed[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const psMatch = /^(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (psMatch) {
      const pid = Number(psMatch[1]);
      const user = sanitizeText(psMatch[2]!, secrets);
      const comm = sanitizeText(psMatch[3]!, secrets);
      const args = sanitizeText(psMatch[4] ?? comm, secrets);
      // The scan's own listing is a process of the scan, not of another system
      if (/\bps\b/.test(comm)) continue;
      const isGateway = /gateway|compile|runner|apv/i.test(`${comm} ${args}`);
      const session = /^sshd(?:-session)?$/.test(comm)
        ? SSHD_SESSION.exec(args)
        : null;
      const asked =
        askedUsers.has(user.toLowerCase()) ||
        askedProcs.has(comm.toLowerCase());
      const kind = isGateway ? 'gateway' : 'process';
      listed.push({
        item: {
          kind,
          summary: `${comm} (PID ${pid}, 用户 ${user})`,
          pid,
          user,
          detail: args,
          ...(asked ? { asked_to_leave_out: true as const } : {}),
        },
        ...(session ? { login: { user: session[1]!, tty: session[2]! } } : {}),
        // The same program started again has another process number, and is the same item
        digest: digestOf([
          kind,
          user,
          comm,
          args.replace(TERMINAL_NUMBER, '$1N'),
        ]),
      });
      continue;
    }
    const whoMatch = LOGIN_LINE.exec(line);
    if (whoMatch) {
      const user = sanitizeText(whoMatch[1]!, secrets);
      const tty = sanitizeText(whoMatch[2]!, secrets);
      const detail = sanitizeText(whoMatch[3]!, secrets);
      listed.push({
        item: {
          kind: 'session',
          summary: `登录会话 ${user} (${tty})`,
          user,
          detail,
          ...(askedUsers.has(user.toLowerCase())
            ? { asked_to_leave_out: true as const }
            : {}),
        },
        login: { user, tty },
        // A login of the same user from the same place is the same item, on whatever terminal it sits
        digest: digestOf(['session', user, loginOrigin(detail)]),
      });
    }
  }
  return listed;
}

/**
 * Parses `ps -eo pid=,user=,comm=,args=` and `who` output lines into structured activity items. Nothing is left out because a
 * call asked: a user or a program it names is marked `asked_to_leave_out` and listed. Only the scan's own `ps` is not listed.
 */
export function parseForeignProcessOutput(
  output: string,
  options: {
    secrets?: Record<string, string>;
    ignoreUsers?: readonly string[];
    ignoreProcesses?: readonly string[];
  } = {},
): ForeignActivityItem[] {
  return parseListing(output, options).map((one) => one.item);
}

/** The login a console names for itself: the one login line of its answer, or none (no line, or every login: not its own). */
export function parseOwnLogin(output: string): OwnLogin | undefined {
  const logins: OwnLogin[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = LOGIN_LINE.exec(line.trim());
    if (match) logins.push({ user: match[1]!, tty: match[2]! });
  }
  return logins.length === 1 ? logins[0] : undefined;
}

/** The mark a line carries that a call asked to leave out. */
const LEFT_OUT_MARK = '（这次调用要求略去它，这里照样列出）';

/** A time as the person reads it, in his own time zone. */
export function whenText(ms: number): string {
  const at = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

function buildDisclosureZh(
  endpoint: string,
  activities: readonly ForeignActivityItem[],
  own: readonly ForeignActivityItem[],
  unread: string,
  ownUnknown: boolean,
  /** The listing he confirmed that was applied, and what of the read it already holds. */
  confirmed?: { at: number; known: number },
): string {
  const lines = activities.map(
    (item) =>
      `- [${item.kind}] ${item.summary}：${item.detail}${item.asked_to_leave_out ? LEFT_OUT_MARK : ''}`,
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
  const ownLines = own.length
    ? [
        `没有算作别人的：Circle 自己这个终端连上去的登录（终端自己说的）——${own
          .map((item) => item.summary)
          .join('；')}。`,
      ]
    : [];
  if (!activities.length && !confirmed?.known) {
    return [
      `已在 ${endpoint} 完成只读检查，未发现其他正在运行的进程、会话或占用锁。`,
      ...ownLines,
    ].join('\n');
  }
  // Everything that runs there is in the listing he confirmed: nothing is asked, and the answer says why
  if (!activities.length && confirmed) {
    return [
      `已在 ${endpoint} 完成只读检查：读到的其他系统或用户共 ${confirmed.known} 项，都在他 ${whenText(confirmed.at)} 确认过的名单里，没有新出现的，这次不再问他。`,
      ...ownLines,
    ].join('\n');
  }
  const asked = activities.filter((item) => item.asked_to_leave_out).length;
  return [
    confirmed
      ? `现成环境 ${endpoint} 上有 ${activities.length} 项是他 ${whenText(confirmed.at)} 确认过的名单里没有的，未触动任何他人进程、会话或锁；请确认是否继续接入：`
      : `现成环境 ${endpoint} 上发现其他系统或用户仍在运行，未触动任何他人进程、会话或锁；请确认是否继续接入：`,
    ...lines,
    ...(asked
      ? [
          `其中 ${asked} 项是这次调用要求略去的：略去了他就看不到它们，所以照样列出，也照样算作别人在用，仍然等他决定。`,
        ]
      : []),
    ...(confirmed?.known
      ? [
          `另有 ${confirmed.known} 项在那份名单里，是他已确认过的，这次没有再列出，不再问他。`,
        ]
      : []),
    ...ownLines,
    ...(ownUnknown && activities.some((item) => item.kind === 'session')
      ? [
          `没能读出这个终端自己是哪一个登录（${OWN_LOGIN_PROBE} 没有答出一行登录记录），所以上面的登录会话里可能有 Circle 自己的那一个，由他判断。`,
        ]
      : []),
  ].join('\n');
}

/** A listing read again shows what an earlier one showed: each activity is told once. */
function once(items: readonly ForeignActivityItem[]): ForeignActivityItem[] {
  const told = new Set<string>();
  return items.filter((item) => {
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
}

/**
 * Runs a strictly read-only pre-onboarding scan for foreign processes, user
 * sessions, locks, or active gateways on an existing jump host/environment and
 * formats a verbatim non-secret disclosure for explicit user confirmation.
 *
 * The scan tells everything it saw. Only what the console itself shows to be the conversation's own is not counted: the
 * login the console made, which it names when asked, and the scan's own listing. What a call asks to leave out is marked and
 * listed, and it counts.
 */
export async function foreignActivityScan(
  input: ForeignActivityScanInput,
): Promise<ForeignActivityReport> {
  const secrets = input.secrets ?? {};
  const endpoint = sanitizeText(input.endpoint, secrets);
  if (!endpoint) throw new Error('foreignActivityScan requires an endpoint');

  const claimed: ForeignActivityItem[] = [];
  for (const item of input.observed ?? []) {
    claimed.push({
      kind: item.kind,
      summary: sanitizeText(item.summary, secrets),
      ...(item.pid !== undefined ? { pid: item.pid } : {}),
      ...(item.user ? { user: sanitizeText(item.user, secrets) } : {}),
      detail: sanitizeText(item.detail, secrets),
    });
  }

  // What stops Circle from having looked, in words; empty once a console has answered
  let unread = '';
  const listed: Listed[] = [];
  let ownLogin: OwnLogin | undefined;
  let ownAsked = false;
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
      listed.push(
        ...parseListing(output, {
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
    // The console says which login is its own, and only when the listing shows a login that could be it
    if (!unread && listed.some((one) => one.login)) {
      ownAsked = true;
      try {
        ownLogin = parseOwnLogin(await input.runReadOnly(OWN_LOGIN_PROBE));
      } catch (error) {
        if (input.signal?.aborted) throw error;
      }
    }
  } else {
    unread = input.unreadReason ?? '没有给出可以用来读取这套环境的终端';
  }

  const looked = unread === '';
  const isOwn = (one: Listed): boolean =>
    ownLogin !== undefined &&
    one.login?.user === ownLogin.user &&
    one.login.tty === ownLogin.tty;
  const own = once(listed.filter(isOwn).map((one) => one.item));
  const others = listed.filter((one) => !isOwn(one));
  // The listing he confirmed counts only for what the scan itself read, and only when it read the environment
  const confirmed = looked ? input.baseline : undefined;
  const heldBefore = (one: Listed): boolean =>
    confirmed?.digests.has(one.digest) === true;
  const known = once(others.filter(heldBefore).map((one) => one.item));
  const distinct = once([
    ...claimed,
    ...others.filter((one) => !heldBefore(one)).map((one) => one.item),
  ]);
  const detected = distinct.length > 0;
  if (looked && input.onRead) {
    const seen = new Set<string>();
    const read: ReadActivity[] = [];
    for (const one of others) {
      if (seen.has(one.digest)) continue;
      seen.add(one.digest);
      read.push({
        digest: one.digest,
        kind: one.item.kind,
        ...(one.item.user ? { user: one.item.user } : {}),
        summary: one.item.summary,
      });
    }
    input.onRead(read);
  }
  return {
    schema: FOREIGN_ACTIVITY_SCHEMA,
    endpoint,
    detected,
    activities: distinct,
    known,
    ...(confirmed
      ? {
          baseline: {
            confirmed_at: confirmed.confirmed_at,
            known: known.length,
          },
        }
      : {}),
    own,
    // Only what Circle read can ask the person to decide; a claim nobody read asks him nothing yet
    requires_confirmation: looked && detected,
    read_only: true,
    looked,
    disclosure_zh: buildDisclosureZh(
      endpoint,
      distinct,
      own,
      sanitizeText(unread, secrets),
      ownAsked && ownLogin === undefined,
      confirmed
        ? { at: confirmed.confirmed_at, known: known.length }
        : undefined,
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

// What a call of the environment check may have Circle read through a console of this conversation, and how it is read: the line
// is typed only where Circle's own rules class it as a view line for that kind of console, the read counts only where it was
// whole, and the verdict is the one the call's own condition gives on what the console printed.
import { classifyCommand, DEFAULT_CREDENTIAL_FILES } from './approvals.js';
import {
  collapse,
  consoleOfDevice,
  endpointTargets,
  readThroughConsole,
} from './console_read.js';
import type { ItemReadingInput, PrecheckReading } from './env_precheck.js';
import { readOnlyExecution } from './read_only_command.js';
import { redactSecrets, standsIn } from './secrets.js';
import type { TerminalProfile } from './terminal/profiles.js';
import { findProfile } from './terminal/profiles.js';
import { isLocalTerminal } from './terminal/protocol.js';
import {
  GENERIC_DESTRUCTIVE_WORDS,
  type TerminalPort,
} from './terminal/tools.js';

/** The items a call can have Circle read through a console. */
export const READ_ITEMS = [
  'framework_mirror',
  'framework_projection',
  'excel_template',
  'excel_contract',
  'result_channel',
  'residual_config',
] as const;
export type ReadItem = (typeof READ_ITEMS)[number];

/** One line a call asks Circle to type to a console to read an item. */
export interface ReadRequest {
  item: ReadItem;
  /** The device a leftovers reading is of: the name of its saved profile. */
  device?: string;
  /** The console of this conversation to read through, such as t1. */
  terminalSession: string;
  command: string;
  /** The text the printout must contain; where there is none the condition is that something was printed. */
  expect?: string;
}

/** What became of one requested line: whether it was typed, and what the verdict on it is. */
export interface ReadTold {
  item: ReadItem;
  device?: string;
  terminal_session: string;
  line: string;
  /** Whether the line was typed to a console. */
  typed: boolean;
  outcome: 'met' | 'not_met' | 'unread';
  /** Why it was not typed, or why the read was not whole. */
  why?: string;
}

// A call asks for at most this many lines, and the answer tells this much of what one printed
const MAX_READS = 40;
const TOLD_LINES = 20;
const TOLD_WIDTH = 200;
const MAX_LEFTOVERS = 200;

/** The lines of `reads` that can be read as requests, and what was left out and why. */
export function parseReads(raw: unknown): {
  requests: ReadRequest[];
  left: string[];
} {
  const requests: ReadRequest[] = [];
  const left: string[] = [];
  if (!Array.isArray(raw)) return { requests, left };
  for (const [index, entry] of raw.entries()) {
    const where = `reads 的第 ${index + 1} 项`;
    if (requests.length >= MAX_READS) {
      left.push(`${where}：一次最多读 ${MAX_READS} 行，这一项和后面的都没有读`);
      break;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      left.push(`${where}：不是一项读的要求`);
      continue;
    }
    const one = entry as Record<string, unknown>;
    const item = READ_ITEMS.find((name) => name === one.item);
    const terminalSession =
      typeof one.terminal_session === 'string'
        ? one.terminal_session.trim()
        : '';
    const command = typeof one.command === 'string' ? one.command.trim() : '';
    const device = typeof one.device === 'string' ? one.device.trim() : '';
    const expect = typeof one.expect === 'string' ? one.expect.trim() : '';
    if (!item) {
      left.push(`${where}：item 不是能读的一项（${READ_ITEMS.join('、')}）`);
    } else if (!terminalSession || !command) {
      left.push(`${where}：要写 terminal_session 和 command`);
    } else if (item === 'residual_config' && !device) {
      left.push(`${where}：读设备上留下的配置要写 device（那台设备的名字）`);
    } else {
      requests.push({
        item,
        ...(item === 'residual_config' ? { device } : {}),
        terminalSession,
        command,
        ...(expect && item !== 'residual_config'
          ? { expect: expect.slice(0, 500) }
          : {}),
      });
    }
  }
  return { requests, left };
}

const CONTROL = /[\x00-\x1f\x7f]/;
const oneLine = (line: string): string | undefined =>
  !line.trim()
    ? '是空的'
    : CONTROL.test(line)
      ? '带换行或控制字符，不是一条命令'
      : line.length > 300
        ? '太长了'
        : undefined;

/** Whether Circle's own rules class a line as a view (read-only) line, and if not, why it is not typed. */
export type LineVerdict = { ok: true } | { ok: false; why: string };

/**
 * A line for a shell (the jump host) is typed only where the rules that judge the `execute` tool class it as read-only: the
 * approval classifier's read-only pattern, and the verifier that proves it only reads. A line they do not class, or cannot,
 * is not typed.
 */
export function classifyShellLine(line: string): LineVerdict {
  const problem = oneLine(line);
  if (problem) return { ok: false, why: problem };
  const found = classifyCommand(line, DEFAULT_CREDENTIAL_FILES, 0, 'linux');
  if (found.verdict === 'DENY')
    return {
      ok: false,
      why: `被 Circle 的审批规则拒绝（${found.reason}）`,
    };
  if (found.verdict === 'ASK_FORCED' || found.pattern !== 'read-only')
    return {
      ok: false,
      why: 'Circle 的审批规则不把它算作只读的命令（算的有 ls、cat、head、tail、wc、grep、rg、git 的只读用法这一类）',
    };
  if (!readOnlyExecution(line, 'linux', DEFAULT_CREDENTIAL_FILES))
    return {
      ok: false,
      why: 'Circle 证明不了它只读（用到了它不认的选项或写法）',
    };
  return { ok: true };
}

// The words a device's command line starts a view with, and what a view line is made of: no pipe, redirect, quote or question
// mark, which a device takes for something else than a view
const VIEW_VERBS = ['show', 'display'];
const VIEW_WORD = /^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/;

/**
 * A line for a device console is typed only where it is a view command: it starts with a view verb, is made of plain words,
 * and carries no word that can wipe what a device holds (Circle's generic list and the ones its saved profile names).
 */
export function classifyDeviceLine(
  line: string,
  extraWords: readonly string[] = [],
): LineVerdict {
  const problem = oneLine(line);
  if (problem) return { ok: false, why: problem };
  const words = collapse(line).split(' ');
  if (!VIEW_VERBS.includes(words[0]!.toLowerCase()))
    return {
      ok: false,
      why: `不是查看命令（要以 ${VIEW_VERBS.join(' 或 ')} 开头）`,
    };
  if (words.length < 2 || words.some((word) => !VIEW_WORD.test(word)))
    return {
      ok: false,
      why: '里面有查看命令不会有的写法（管道、重定向、引号、问号这类），Circle 分不清设备会拿它做什么',
    };
  const lower = collapse(line).toLowerCase();
  const word =
    GENERIC_DESTRUCTIVE_WORDS.find((one) => standsIn(lower, one)) ??
    extraWords.find(
      (one) => one.trim() && standsIn(lower, one.trim().toLowerCase()),
    );
  return word
    ? { ok: false, why: `带着「${word}」这类会改设备状态的词` }
    : { ok: true };
}

/** A line the program itself printed to say what went wrong, not what it was asked for: `ls: cannot access…`. */
const diagnosticOf = (head: string, printed: string): boolean =>
  printed.startsWith(head + ': ');

const cut = (text: string): string =>
  text.length > TOLD_WIDTH ? text.slice(0, TOLD_WIDTH) + '…' : text;

export interface ReadingContext {
  terminal: TerminalPort | undefined;
  conversation: string;
  signal: AbortSignal;
  /** The jump host's address as the saved profile or the call gives it; none where there is none. */
  jumpHost: string | undefined;
  profiles: TerminalProfile[];
  secrets: Record<string, string>;
}

interface Part {
  request: ReadRequest;
  told: ReadTold;
  reading?: PrecheckReading;
  /** What the console printed, whole. */
  printed?: string[];
}

async function readOne(
  request: ReadRequest,
  ctx: ReadingContext,
): Promise<Part> {
  const redact = (text: string): string => redactSecrets(text, ctx.secrets);
  const told = (
    outcome: ReadTold['outcome'],
    typed: boolean,
    why?: string,
  ): ReadTold => ({
    item: request.item,
    ...(request.device ? { device: request.device } : {}),
    terminal_session: request.terminalSession,
    line: redact(request.command),
    typed,
    outcome,
    ...(why ? { why: redact(why) } : {}),
  });
  const notTyped = (why: string): Part => ({
    request,
    told: told('unread', false, why + '，没有发到终端上'),
  });
  const session = request.terminalSession;
  if (isLocalTerminal(session))
    return notTyped(
      '终端 ' + session + ' 是他自己的终端标签页，不是跳板机或设备的终端',
    );
  const terminal = ctx.terminal;
  if (!terminal) return notTyped('这个界面里没有设备终端');
  // Which host the console sits on: a read of another one says nothing of this item
  let host: string | undefined;
  try {
    host = (
      await terminal.request(
        ctx.conversation,
        'read',
        { session, lines: 1 },
        ctx.signal,
      )
    ).host?.toLowerCase();
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return notTyped(
      '终端 ' +
        session +
        ' 用不了：' +
        (error instanceof Error ? error.message : String(error)),
    );
  }
  if (!host)
    return notTyped(
      '终端 ' + session + ' 没有说它连的是哪个地址，不能确定它是不是要读的那台',
    );
  const device = request.item === 'residual_config';
  const profile = device
    ? findProfile(ctx.profiles, request.device ?? '')
    : undefined;
  if (device) {
    // The device is the one its own saved profile names: the address the call gives for it is no address to go by
    const same = consoleOfDevice(
      request.device ?? '',
      host,
      undefined,
      ctx.profiles,
    );
    if (!profile)
      return notTyped(
        'Circle 没有存着名叫 ' +
          request.device +
          ' 的设备配置，不知道凭哪个地址去认它的终端',
      );
    if (!same.same)
      return notTyped(
        '终端 ' +
          session +
          '（' +
          host +
          '）不是设备 ' +
          request.device +
          ' 的终端：它在 ' +
          same.known.join(' 或 '),
      );
  } else {
    if (!ctx.jumpHost)
      return notTyped(
        '没有跳板机的地址（没有叫 jump-host 的设备配置，调用里也没有 jump_host），不能确定终端 ' +
          session +
          ' 是不是它的',
      );
    if (!endpointTargets(ctx.jumpHost).includes(host))
      return notTyped(
        '终端 ' + session + ' 连的是 ' + host + '，不是跳板机 ' + ctx.jumpHost,
      );
  }
  // A condition the line itself already holds is met by the echo of the line, and proves nothing of what it reads
  if (
    request.expect &&
    collapse(request.command).includes(collapse(request.expect))
  )
    return notTyped(
      '要读出的内容「' +
        redact(request.expect) +
        '」就写在这一行里，设备回显这一行它就在了，证明不了什么：要换成只有读出的内容里才有的文字',
    );
  // Circle's own rules say whether the line only reads, for the kind of console it is typed to
  const verdict = device
    ? classifyDeviceLine(request.command, profile?.destructiveWords ?? [])
    : classifyShellLine(request.command);
  if (!verdict.ok)
    return notTyped(
      '调用里写的「' + redact(request.command) + '」' + verdict.why,
    );
  let read: Awaited<ReturnType<typeof readThroughConsole>>;
  try {
    read = await readThroughConsole(
      terminal,
      ctx.conversation,
      session,
      request.command,
      ctx.signal,
      { allowEmpty: device },
    );
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return {
      request,
      told: told(
        'unread',
        true,
        '读的时候出错：' +
          (error instanceof Error ? error.message : String(error)),
      ),
    };
  }
  if ('unknown' in read)
    return {
      request,
      told: told(
        'unread',
        true,
        '终端 ' +
          session +
          ' 上的「' +
          redact(request.command) +
          '」没有读全：' +
          read.unknown,
      ),
    };
  const printed = read.printed.map(redact);
  const head = request.command.trim().split(/\s+/)[0] ?? '';
  const diagnostics = device
    ? []
    : printed.filter((line) => diagnosticOf(head, line));
  const contains = (text: string): boolean =>
    collapse(printed.join(' ')).includes(collapse(text));
  const met = device
    ? printed.length === 0
    : printed.length > 0 &&
      diagnostics.length === 0 &&
      (!request.expect || contains(request.expect));
  return {
    request,
    printed,
    told: told(met ? 'met' : 'not_met', true),
    reading: {
      console: session + '（' + host + '）',
      line: redact(request.command),
      printed: printed.slice(0, TOLD_LINES).map(cut),
      printed_lines: printed.length,
      ...(request.expect ? { expect: redact(request.expect) } : {}),
      met,
      status: '未确认',
    },
  };
}

/**
 * Types the lines a call asked for, one after another, and gathers what each item came to. A line is typed only where its
 * console is the one of the jump host or the device and Circle's own rules class it as a view line; a read that was not
 * whole is not a reading. An item with more than one line is fine only when every line was read and met its condition.
 */
export async function takeReadings(
  requests: readonly ReadRequest[],
  ctx: ReadingContext,
): Promise<{ readings: ItemReadingInput[]; told: ReadTold[] }> {
  const groups = new Map<string, Part[]>();
  for (const request of requests) {
    const key = request.item + '|' + (request.device ?? '').toLowerCase();
    const part = await readOne(request, ctx);
    groups.set(key, [...(groups.get(key) ?? []), part]);
  }
  const readings: ItemReadingInput[] = [];
  for (const parts of groups.values()) {
    const first = parts[0]!.request;
    const unread = parts.filter((part) => part.told.outcome === 'unread');
    const notMet = parts.filter((part) => part.told.outcome === 'not_met');
    const leftovers =
      first.item === 'residual_config'
        ? parts.flatMap((part) => part.printed ?? []).slice(0, MAX_LEFTOVERS)
        : undefined;
    readings.push({
      key: first.item,
      ...(first.device ? { device: first.device } : {}),
      outcome: notMet.length ? 'not_met' : unread.length ? 'unread' : 'met',
      ...(unread.length
        ? { why: unread.map((part) => part.told.why ?? '').join('；') }
        : {}),
      readings: parts.flatMap((part) => (part.reading ? [part.reading] : [])),
      ...(leftovers?.length ? { leftovers } : {}),
    });
  }
  return {
    readings,
    told: [...groups.values()].flat().map((part) => part.told),
  };
}

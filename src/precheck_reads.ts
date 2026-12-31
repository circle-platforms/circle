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
import type {
  ItemReadingInput,
  PrecheckChecklist,
  PrecheckReading,
} from './env_precheck.js';
import { readOnlyExecution } from './read_only_command.js';
import { redactSecrets, standsIn } from './secrets.js';
import type { TerminalProfile } from './terminal/profiles.js';
import { findProfile } from './terminal/profiles.js';
import { isLocalTerminal } from './terminal/protocol.js';
import {
  GENERIC_DESTRUCTIVE_WORDS,
  type TerminalPort,
} from './terminal/tools.js';

export type ReadItem = string;
export type ReadItemScope = 'jump_host' | 'device';

/** Builds the map of readable items from the active pack checklist, always including `residual_config -> device`. */
export function readableItemsFromChecklist(
  checklist?: PrecheckChecklist,
): Map<string, ReadItemScope> {
  const allowed = new Map<string, ReadItemScope>([
    ['residual_config', 'device'],
  ]);
  if (!checklist) return allowed;
  const layered = new Set<string>();
  for (const keys of Object.values(checklist.layers)) {
    for (const key of keys) layered.add(key);
  }
  for (const [key, item] of Object.entries(checklist.items)) {
    if (key === 'residual_config') {
      allowed.set(key, 'device');
      continue;
    }
    if (item.read_scope) {
      allowed.set(key, item.read_scope);
    } else if (layered.has(key) && item.auto_fix) {
      allowed.set(key, 'jump_host');
    }
  }
  return allowed;
}

/** One line a call asks Circle to type to a console to read an item. */
export interface ReadRequest {
  item: ReadItem;
  /** The device a device-scoped reading is of: the name of its saved profile. */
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

/** The lines of `reads` that can be read as requests, and what was left out and why. */
export function parseReads(
  raw: unknown,
  allowedItems?: ReadonlyMap<string, ReadItemScope>,
): {
  requests: ReadRequest[];
  left: string[];
} {
  const allowed = allowedItems ?? readableItemsFromChecklist();
  const allowedKeys = [...allowed.keys()];
  const requests: ReadRequest[] = [];
  const left: string[] = [];
  if (!Array.isArray(raw)) return { requests, left };
  for (const [index, entry] of raw.entries()) {
    const where = `reads[${index}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      left.push(`${where}: not a read request object`);
      continue;
    }
    const one = entry as Record<string, unknown>;
    const item = typeof one.item === 'string' ? one.item.trim() : '';
    const scope = item && allowed.has(item) ? allowed.get(item) : undefined;
    const terminalSession =
      typeof one.terminal_session === 'string'
        ? one.terminal_session.trim()
        : '';
    const command = typeof one.command === 'string' ? one.command.trim() : '';
    const device = typeof one.device === 'string' ? one.device.trim() : '';
    const expect = typeof one.expect === 'string' ? one.expect.trim() : '';
    if (!scope) {
      left.push(`${where}: item is not readable (${allowedKeys.join(', ')})`);
    } else if (!terminalSession || !command) {
      left.push(`${where}: requires terminal_session and command`);
    } else if (scope === 'device' && !device) {
      left.push(
        `${where}: ${item} requires device (the saved device profile name)`,
      );
    } else {
      requests.push({
        item,
        ...(scope === 'device' ? { device } : {}),
        terminalSession,
        command,
        ...(expect && item !== 'residual_config' ? { expect } : {}),
      });
    }
  }
  return { requests, left };
}

const CONTROL = /[\x00-\x1f\x7f]/;
const oneLine = (line: string): string | undefined =>
  !line.trim()
    ? 'is empty'
    : CONTROL.test(line)
      ? 'contains a newline or control character, not a single command'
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
      why: `rejected by Circle approval rules (${found.reason})`,
    };
  if (found.verdict === 'ASK_FORCED' || found.pattern !== 'read-only')
    return {
      ok: false,
      why: 'not classified as read-only by Circle approval rules (allowed forms include read-only ls, cat, head, tail, wc, grep, rg, git)',
    };
  if (!readOnlyExecution(line, 'linux', DEFAULT_CREDENTIAL_FILES))
    return {
      ok: false,
      why: 'cannot be proven read-only by Circle (uses unrecognized options or syntax)',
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
      why: `is not a view command (must start with ${VIEW_VERBS.join(' or ')})`,
    };
  if (words.length < 2 || words.some((word) => !VIEW_WORD.test(word)))
    return {
      ok: false,
      why: 'contains syntax a view command does not use (pipe, redirect, quote, question mark), so Circle cannot tell what the device will do with it',
    };
  const lower = collapse(line).toLowerCase();
  const word =
    GENERIC_DESTRUCTIVE_WORDS.find((one) => standsIn(lower, one)) ??
    extraWords.find(
      (one) => one.trim() && standsIn(lower, one.trim().toLowerCase()),
    );
  return word
    ? { ok: false, why: `contains state-changing word "${word}"` }
    : { ok: true };
}

/** A line the program itself printed to say what went wrong, not what it was asked for: `ls: cannot access…`. */
const diagnosticOf = (head: string, printed: string): boolean =>
  printed.startsWith(head + ': ');

export interface ReadingContext {
  terminal: TerminalPort | undefined;
  conversation: string;
  signal: AbortSignal;
  /** The jump host's address as the saved profile or the call gives it; none where there is none. */
  jumpHost: string | undefined;
  profiles: TerminalProfile[];
  secrets: Record<string, string>;
  /** Allowed item -> scope map from the active pack checklist. Defaults to `readableItemsFromChecklist()`. */
  allowedItems?: ReadonlyMap<string, ReadItemScope>;
}

interface Part {
  request: ReadRequest;
  told: ReadTold;
  reading?: PrecheckReading;
  /** What the console printed, whole. */
  printed?: string[];
}

interface TargetCheck {
  ok: true;
  verdict: LineVerdict;
  allowEmpty: boolean;
  isResidual: boolean;
}

function readDevice(
  request: ReadRequest,
  host: string,
  ctx: ReadingContext,
): TargetCheck | { ok: false; why: string } {
  const profile = findProfile(ctx.profiles, request.device ?? '');
  if (!profile) {
    return {
      ok: false,
      why: `Circle has no saved device profile named ${request.device}, so it cannot verify which host belongs to it`,
    };
  }
  const same = consoleOfDevice(
    request.device ?? '',
    host,
    undefined,
    ctx.profiles,
  );
  if (!same.same) {
    return {
      ok: false,
      why: `terminal ${request.terminalSession} (${host}) is not the console for device ${request.device} (expected ${same.known.join(' or ')})`,
    };
  }
  return {
    ok: true,
    verdict: classifyDeviceLine(
      request.command,
      profile.destructiveWords ?? [],
    ),
    allowEmpty: request.item === 'residual_config',
    isResidual: request.item === 'residual_config',
  };
}

function readJumpHost(
  request: ReadRequest,
  host: string,
  ctx: ReadingContext,
): TargetCheck | { ok: false; why: string } {
  if (!ctx.jumpHost) {
    return {
      ok: false,
      why: `no jump host address is configured (no jump-host profile and no jump_host argument), so Circle cannot verify terminal ${request.terminalSession}`,
    };
  }
  if (!endpointTargets(ctx.jumpHost).includes(host)) {
    return {
      ok: false,
      why: `terminal ${request.terminalSession} is connected to ${host}, not jump host ${ctx.jumpHost}`,
    };
  }
  return {
    ok: true,
    verdict: classifyShellLine(request.command),
    allowEmpty: false,
    isResidual: false,
  };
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
    told: told('unread', false, `${why}; not sent to terminal`),
  });
  const allowed = ctx.allowedItems ?? readableItemsFromChecklist();
  const scope = allowed.has(request.item)
    ? allowed.get(request.item)
    : undefined;
  if (!scope) {
    return notTyped(
      `item "${request.item}" is not declared readable by the active checklist`,
    );
  }
  const session = request.terminalSession;
  if (isLocalTerminal(session)) {
    return notTyped(
      `terminal ${session} is the user's own terminal tab, not a jump host or device console`,
    );
  }
  const terminal = ctx.terminal;
  if (!terminal) {
    return notTyped('no device terminals are available in this interface');
  }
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
      `terminal ${session} is unavailable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!host) {
    return notTyped(
      `terminal ${session} did not report which host it is connected to`,
    );
  }

  const target =
    scope === 'device'
      ? readDevice(request, host, ctx)
      : readJumpHost(request, host, ctx);
  if (!target.ok) return notTyped(target.why);

  if (
    request.expect &&
    collapse(request.command).includes(collapse(request.expect))
  ) {
    return notTyped(
      `expected text "${redact(request.expect)}" already appears in the command line itself and would be matched by echo; use text that only appears in the output`,
    );
  }
  if (!target.verdict.ok) {
    return notTyped(
      `command "${redact(request.command)}" ${target.verdict.why}`,
    );
  }

  let read: Awaited<ReturnType<typeof readThroughConsole>>;
  try {
    read = await readThroughConsole(
      terminal,
      ctx.conversation,
      session,
      request.command,
      ctx.signal,
      { allowEmpty: target.allowEmpty },
    );
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    return {
      request,
      told: told(
        'unread',
        true,
        `read error: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  if ('unknown' in read) {
    return {
      request,
      told: told(
        'unread',
        true,
        `did not read the full output of "${redact(request.command)}" on terminal ${session}: ${read.unknown}`,
      ),
    };
  }
  const printed = read.printed;
  const head = request.command.trim().split(/\s+/)[0] ?? '';
  const diagnostics =
    scope === 'device'
      ? []
      : printed.filter((line) => diagnosticOf(head, line));
  const contains = (text: string): boolean =>
    collapse(printed.join(' ')).includes(collapse(text));
  const met = target.isResidual
    ? printed.length === 0
    : printed.length > 0 &&
      diagnostics.length === 0 &&
      (!request.expect || contains(request.expect));
  return {
    request,
    printed,
    told: told(met ? 'met' : 'not_met', true),
    reading: {
      console: `${session} (${host})`,
      line: redact(request.command),
      printed,
      printed_lines: printed.length,
      ...(request.expect ? { expect: redact(request.expect) } : {}),
      met,
      status: 'unconfirmed',
    },
  };
}

/**
 * Types the lines a call asked for, one after another, and gathers what each item came to. A line is typed only where its
 * console matches the item's scope (`jump_host` or `device`) and Circle's own rules class it as a view line; a read that was
 * not whole is not a reading. An item with more than one line is fine only when every line was read and met its condition.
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
        ? parts.flatMap((part) => part.printed ?? [])
        : undefined;
    readings.push({
      key: first.item,
      ...(first.device ? { device: first.device } : {}),
      outcome: notMet.length ? 'not_met' : unread.length ? 'unread' : 'met',
      ...(unread.length
        ? { why: unread.map((part) => part.told.why ?? '').join('; ') }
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

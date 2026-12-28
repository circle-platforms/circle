import { createHash, randomUUID } from 'node:crypto';
import type { Message } from '../types.js';
import { lastBeforeInstructions } from '../tool_history.js';
import { envFlag } from '../model_guard.js';
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, ordered(value)]),
    );
  return value;
}
const fingerprint = (name: string, args: unknown): string =>
  createHash('sha1')
    .update(name + '::' + JSON.stringify(ordered(args)))
    .digest('hex')
    .slice(0, 16);
const empty = (content: string): boolean => {
  const low = content.trim().toLowerCase();
  return (
    !low ||
    (low.length <= 200 &&
      [
        '(no matches)',
        'no matches',
        'not found',
        'file empty',
        '(empty)',
        'no files found',
        'no results',
        // What grep answers of the one file or folder it was given and did not look in
        'not searched: ',
      ].some((marker) => low.includes(marker)))
  );
};
const integer = (name: string, fallback: number): number => {
  const value = Number(process.env[name] || fallback);
  return Number.isInteger(value) ? value : fallback;
};
export interface LoopStats {
  toolCalls: number;
  duplicate: number;
  emptyRounds: number;
  loose: number;
}
const READ_PAGE_KEYS = new Set([
  'offset',
  'limit',
  'head_limit',
  'page',
  'page_size',
  'start_line',
  'end_line',
  'char_offset',
  'char_limit',
]);

/** The agent's own tools that change files. What a shell command, a server's tool or a subagent changes is not known here. */
const MUTATING_FILE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'delete',
  'apply_patch',
]);

function lastRealUserIndex(messages: Message[]): number {
  return messages.findLastIndex(
    (message) =>
      message.role === 'user' &&
      !message.internal &&
      !message.content.trimStart().startsWith('<system-reminder'),
  );
}

function finiteNumber(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value || 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

export function analyze(messages: Message[], window = 8): LoopStats {
  const lastUser = Math.max(0, lastRealUserIndex(messages));
  const slice = messages.slice(lastUser);
  const failedCallIds = new Set<string>();
  for (const message of slice)
    if (
      message.role === 'tool' &&
      message.status === 'error' &&
      message.tool_call_id
    )
      failedCallIds.add(message.tool_call_id);
  const calls: string[] = [];
  const loose: { key: string; offset: number; charOffset: number }[] = [];
  // The changes of files so far. After one, the same call can say something new: two calls are
  // the same only with no change between them
  let changes = 0;
  const rounds: boolean[][] = [];
  for (const message of slice) {
    if (message.tool_calls?.length) rounds.push([]);
    for (const call of message.tool_calls ?? []) {
      const mutates = MUTATING_FILE_TOOLS.has(call.name);
      calls.push(
        fingerprint(call.name, {
          ...call.args,
          // Arguments that broke off are stored as none, and what was written of them here
          __raw: call.raw_args,
          // The same change made again is itself the repetition
          ...(mutates ? {} : { __rev: changes }),
        }),
      );
      if (call.name.toLowerCase().includes('read')) {
        const args = Object.fromEntries(
          Object.entries(call.args).filter(([key]) => !READ_PAGE_KEYS.has(key)),
        );
        loose.push({
          key: fingerprint('loose::' + call.name, { ...args, __rev: changes }),
          offset: finiteNumber(
            call.args.offset || call.args.page || call.args.start_line || 0,
          ),
          charOffset: finiteNumber(call.args.char_offset || 0),
        });
      } else loose.push({ key: '', offset: 0, charOffset: 0 });
      if (mutates && !failedCallIds.has(call.id)) changes++;
    }
    if (message.role === 'tool' && rounds.length)
      rounds.at(-1)!.push(empty(message.content));
  }
  const counts = new Map<string, number>();
  for (const key of calls.slice(-window))
    counts.set(key, (counts.get(key) ?? 0) + 1);
  const groups = new Map<string, { offset: number; charOffset: number }[]>();
  for (const call of loose.slice(-16))
    if (call.key)
      groups.set(call.key, [
        ...(groups.get(call.key) ?? []),
        { offset: call.offset, charOffset: call.charOffset },
      ]);
  // Reading on is no repetition, in however many parts. What counts is each read that starts
  // where the one before it started, or above that, and the first of them with these
  let looseCount = 0;
  for (const positions of groups.values()) {
    const back = positions
      .slice(1)
      .filter(
        (pos, index) =>
          pos.offset < positions[index]!.offset ||
          (pos.offset === positions[index]!.offset &&
            pos.charOffset <= positions[index]!.charOffset),
      ).length;
    if (back) looseCount = Math.max(looseCount, back + 1);
  }
  let emptyRounds = 0;
  for (const round of rounds.reverse()) {
    if (!round.length) continue;
    if (!round.every(Boolean)) break;
    emptyRounds++;
  }
  return {
    toolCalls: calls.length,
    duplicate: Math.max(0, ...counts.values()),
    emptyRounds,
    loose: looseCount,
  };
}
export function loopReminder(
  messages: Message[],
  subagent = false,
): Message | undefined {
  if (
    !envFlag('CIRCLE_LOOP_GUARD') ||
    lastBeforeInstructions(messages)?.role !== 'tool'
  )
    return undefined;
  const window = integer('CIRCLE_LOOP_WINDOW', 8);
  const lastUser = lastRealUserIndex(messages);
  const previous = messages.findLastIndex(
    (message) => message.internal === 'loop-guard',
  );
  const sinceReminder = previous > lastUser;
  if (
    sinceReminder &&
    messages
      .slice(previous + 1)
      .filter((message) => message.role === 'assistant').length < window
  )
    return undefined;
  const stats = analyze(
    sinceReminder ? messages.slice(previous + 1) : messages,
    window,
  );
  const repeated =
    stats.duplicate >= integer('CIRCLE_LOOP_DUP_THRESHOLD', 3) ||
    stats.emptyRounds >= integer('CIRCLE_LOOP_EMPTY_THRESHOLD', 4) ||
    stats.loose >= 6;
  if (
    !repeated &&
    (sinceReminder || stats.toolCalls < integer('CIRCLE_LOOP_SOFT_BUDGET', 25))
  )
    return undefined;
  const content = repeated
    ? `You appear to be going in circles: ${stats.duplicate} duplicate calls, ${stats.emptyRounds} empty rounds, ${stats.loose} unordered reads. Retrying the same thing will not change the outcome. Answer from what you have, search differently or ${subagent ? 'say in your answer what information is missing' : 'ask the user for the missing information'}.`
    : `This turn has made ${stats.toolCalls} tool calls without repeated or empty calls. This is not a request to stop. Carry on while each call brings new information.`;
  return {
    id: randomUUID(),
    role: 'user',
    content:
      '<system-reminder data-source="loop-guard">\n' +
      content +
      '\n</system-reminder>',
    internal: 'loop-guard',
  };
}

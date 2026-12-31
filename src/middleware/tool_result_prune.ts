import type { Message } from '../types.js';
import type { ContextState } from '../checkpoint_store.js';
import { envFlag } from '../model_guard.js';
import { isRecord } from '../settings.js';
import { characterCount, firstCharacters } from '../characters.js';

/**
 * A token for each CJK character and one for every four others. Every step of a turn counts the
 * whole conversation with it, so it reads code units and makes no string of each character.
 */
export function tokenLen(text: string): number {
  let cjk = 0;
  let pairs = 0;
  for (let at = 0; at < text.length; at++) {
    const unit = text.charCodeAt(at);
    if (unit < 0x3400) continue;
    if (unit <= 0x9fff) {
      if (unit <= 0x4dbf || unit >= 0x4e00) cjk++;
    } else if (unit >= 0xd800 && unit <= 0xdbff) {
      const code = text.codePointAt(at)!;
      if (code <= 0xffff) continue;
      pairs++;
      at++;
      if (code >= 0x20000 && code <= 0x2a6df) cjk++;
    } else if (unit >= 0xf900 && unit <= 0xfaff) cjk++;
  }
  return cjk + Math.ceil((text.length - pairs - cjk) / 4);
}

export function completeJson(text: string): boolean {
  if (!/^\s*[{[]/.test(text)) return false;
  // A log's `[12] …` ends otherwise, and a parse that fails is slow
  if (!/[}\]]/.test(text.trimEnd().slice(-1))) return false;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) || Array.isArray(value);
  } catch {
    return false;
  }
}

export interface PruneOptions {
  protectTokens?: number;
  minimumTokens?: number;
  enabled?: boolean;
  inputLimit?: number;
  /** The endpoint still holds the conversation as it was last sent: nothing more is cut. */
  cacheWarm?: boolean;
}

export const PRUNE_PROTECT_FLOOR = 40000;
export const PRUNE_BATCH_FLOOR = PRUNE_PROTECT_FLOOR / 2;

export function pruneProtectTokens(inputLimit?: number): number {
  const input =
    typeof inputLimit === 'number' && Number.isFinite(inputLimit)
      ? inputLimit
      : 0;
  return Math.max(PRUNE_PROTECT_FLOOR, Math.floor(input / 4));
}

// A batch invalidates prompt cache back to the oldest pruned message, so require at least half the protect window.
export function pruneBatchTokens(protect: number): number {
  return Math.max(PRUNE_BATCH_FLOOR, Math.floor(protect / 2));
}

export function nextPruneState(
  messages: Message[],
  state: ContextState,
  options: PruneOptions = {},
): ContextState {
  if (!(options.enabled ?? envFlag('CIRCLE_PRUNE_TOOL_OUTPUTS'))) return state;
  // A batch makes the endpoint count everything after its first message again, at the
  // full price: more than it saves while the cache holds, and compaction makes the room.
  if (options.cacheWarm) return state;
  const configured = process.env.CIRCLE_PRUNE_PROTECT_TOKENS;
  const fromEnv = configured ? Number(configured) : NaN;
  const protect =
    options.protectTokens ??
    (Number.isFinite(fromEnv)
      ? fromEnv
      : pruneProtectTokens(options.inputLimit));
  const old = new Set(state.prunedIds);
  const callNames = new Map(
    messages
      .flatMap((message) => message.tool_calls ?? [])
      .map((call) => [call.id, call.name]),
  );
  const latestTodos = messages
    .filter(
      (message) =>
        message.role === 'tool' &&
        (message.name || callNames.get(message.tool_call_id!)) ===
          'write_todos',
    )
    .at(-1);
  let accumulated = 0;
  const candidates: { id: string; tokens: number }[] = [];
  for (const message of [...messages].reverse()) {
    const name = message.name || callNames.get(message.tool_call_id!) || '';
    if (
      message.role !== 'tool' ||
      old.has(message.id) ||
      Boolean(message.attachments?.length) ||
      state.droppedMedia?.includes(message.id) ||
      ['question', 'skill'].includes(name) ||
      message === latestTodos ||
      completeJson(message.content)
    )
      continue;
    const size = tokenLen(message.content);
    accumulated += size;
    if (accumulated > protect)
      candidates.push({ id: message.id, tokens: size });
  }
  if (
    candidates.reduce((sum, item) => sum + item.tokens, 0) <
    (options.minimumTokens ?? pruneBatchTokens(protect))
  )
    return state;
  const newIds = candidates.reverse().map((item) => item.id);
  const newSet = new Set(newIds);
  const first = messages.findIndex((message) => newSet.has(message.id));
  const strip = messages
    .slice(first + 1)
    .filter((message) => message.role === 'assistant')
    .map((message) => message.id);
  return {
    ...state,
    prunedIds: [...state.prunedIds, ...newIds],
    stripThinkingIds: [...new Set([...state.stripThinkingIds, ...strip])],
  };
}

export function pruneMessages(
  messages: Message[],
  state: ContextState,
): Message[] {
  const pruned = new Set(state.prunedIds);
  const stripped = new Set(state.stripThinkingIds);
  return messages.map((message) => {
    if (message.role === 'tool' && pruned.has(message.id)) {
      const saved = state.offloaded?.[message.id];
      const recover = saved
        ? `Full text saved at ${saved}. Use read_file with offset and limit to recover it, or search it with grep. Only these tools know that path: a command finds no such file.`
        : 'Call the tool again if you need the full text.';
      return {
        ...message,
        attachments: undefined,
        content: `${firstCharacters(message.content, 160)}\n…[older tool output pruned to free context: ${characterCount(message.content)} characters originally. ${recover}]`,
      };
    }
    if (message.role === 'assistant' && stripped.has(message.id))
      return {
        ...message,
        // A signature or a ciphertext belongs to the history it was made in, and goes with the
        // text it stands for. Reasoning that is text alone belongs to its answer: an endpoint
        // that is sent it back asks for the whole answer, whatever became of older tool output.
        ...(message.provider_content || message.reasoning_items
          ? { thinking: undefined }
          : {}),
        reasoning_items: undefined,
        provider_content: message.provider_content?.filter(
          (block) =>
            !isRecord(block) ||
            !['thinking', 'redacted_thinking'].includes(String(block.type)),
        ),
      };
    return message;
  });
}

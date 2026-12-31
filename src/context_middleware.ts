import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatModel, Message, ModelNotice, Tool, Usage } from './types.js';
import { CheckpointStore, type ContextState } from './checkpoint_store.js';
import type { Todo } from './tools.js';
import {
  nextPruneState,
  pruneMessages,
  type PruneOptions,
} from './middleware/tool_result_prune.js';
import { planReminder } from './middleware/plan_tail.js';
import {
  AUTO_COMPACT_SHARE,
  atContextNoticeThreshold,
  compactionPoint,
  contextReminder,
} from './middleware/context_notice.js';
import { isRecord } from './settings.js';
import { firstCharacters, lastCharacters, longerThan } from './characters.js';
import type { CompactionEvent } from './compaction.js';
import {
  runningJobReminder,
  pollingJobReminder,
} from './middleware/job_notice.js';
import type { Job } from './jobs.js';
import {
  messageTokenEstimate,
  requestBudget,
  resolveBudget,
  recallInputReceipts,
  BudgetExceeded,
  cachedAnswer,
  PROMPT_CACHE_LIFETIME_MS,
  type RequestBudgetSnapshot,
} from './request_budget.js';
import { CompactionEngine, type CompactionFrame } from './compaction_engine.js';
import {
  endsGivenBack,
  laterRestoredOnly,
  restoredLeftOut,
} from './compaction_restore.js';
import { leaveOutRepetition } from './text_repetition.js';
// When a request would carry more images and PDFs than MEDIA_LIMIT, the older ones are left
// out down to the newest that fit MEDIA_KEEP, all in one go, so the requests after stay the
// same (and cached) until they fill up again. The newest message keeps its own whatever size.
export const MEDIA_LIMIT = { count: 8, bytes: 16 * 1024 * 1024 };
export const MEDIA_KEEP = { count: 3, bytes: 8 * 1024 * 1024 };
export function nextMediaState(
  messages: Message[],
  state: ContextState,
): ContextState {
  const dropped = new Set(state.droppedMedia ?? []);
  const carrying = messages.filter(
    (message) => message.attachments?.length && !dropped.has(message.id),
  );
  const bytesOf = (message: Message) =>
    message.attachments!.reduce((sum, item) => sum + item.data.length, 0);
  const count = carrying.reduce(
    (sum, message) => sum + message.attachments!.length,
    0,
  );
  const bytes = carrying.reduce((sum, message) => sum + bytesOf(message), 0);
  if (count <= MEDIA_LIMIT.count && bytes <= MEDIA_LIMIT.bytes) return state;
  let keptCount = 0;
  let keptBytes = 0;
  let full = false;
  const before = dropped.size;
  for (const message of [...carrying].reverse()) {
    const size = bytesOf(message);
    full ||=
      keptCount > 0 &&
      (keptCount + message.attachments!.length > MEDIA_KEEP.count ||
        keptBytes + size > MEDIA_KEEP.bytes);
    if (full) dropped.add(message.id);
    else {
      keptCount += message.attachments!.length;
      keptBytes += size;
    }
  }
  // Over the limit with the newest message alone: nothing to leave out, nothing to store
  if (dropped.size === before) return state;
  return { ...state, droppedMedia: [...dropped] };
}
/**
 * What a request carries of a tool's answer too large for it: its start, and its end, which for a command says how it
 * ended and where its output goes on. In characters.
 */
const SHOWN_START = 1600;
const SHOWN_END = 800;
export interface ContextOptions {
  readOnly?: () => boolean;
  runningJobs?: (sessionId: string) => Job[];
  contextWindow?: number;
  autoCompact?: boolean;
  offloadChars?: number;
  prune?: PruneOptions;
  notice?: (event: ModelNotice) => void;
  progress?: (event: CompactionEvent) => void;
  priceUsage?: (
    model: string,
    usage: Usage,
  ) => import('./pricing.js').PriceReceipt;
  /** Hooks around a compaction: before it, which can stop it or add to what the summary keeps, and after it. */
  compactHooks?: {
    before: (
      sessionId: string,
      trigger: 'manual' | 'auto',
      hint: string,
      signal: AbortSignal,
    ) => Promise<{ blocked?: string; instructions: string }>;
    after: (
      sessionId: string,
      trigger: 'manual' | 'auto',
      summary: string,
    ) => Promise<void>;
  };
  /**
   * A summary took the place of a conversation's earlier messages. Told before the hooks after a
   * compaction run, and with or without hooks.
   */
  compacted?: (sessionId: string) => void | Promise<void>;
  /**
   * What the model is to be told in a conversation's next request, if anything: asked for before
   * the request is measured, and again after a summary, which may have taken it away.
   */
  note?: (sessionId: string) => Message | undefined;
  /**
   * The system prompt and tools a conversation's next request has now, for a caller whose prompt
   * `compacted` can change: the request is measured again with them. Without it, or for a
   * conversation it knows nothing of, the ones `prepare` was given are measured.
   */
  currentFrame?: (
    sessionId: string,
  ) => { system: string; tools: Tool[] } | undefined;
}
export function restoredTodos(messages: Message[]): Todo[] {
  const completed = new Set(
    messages
      .filter(
        (message) => message.role === 'tool' && message.status !== 'error',
      )
      .map((message) => message.tool_call_id),
  );
  for (const message of [...messages].reverse())
    for (const call of [...(message.tool_calls ?? [])].reverse())
      if (
        call.name === 'write_todos' &&
        completed.has(call.id) &&
        Array.isArray(call.args.todos)
      ) {
        return call.args.todos
          .filter(isRecord)
          .filter(
            (todo) =>
              typeof todo.content === 'string' &&
              ['pending', 'in_progress', 'completed'].includes(
                String(todo.status),
              ),
          )
          .map((todo) => ({
            content: String(todo.content),
            status: todo.status as Todo['status'],
          }));
      }
  return [];
}
export function restoredPlanMode(messages: Message[]): boolean {
  for (const message of [...messages].reverse())
    if (message.role === 'user' && message.internal === 'mode-boundary') {
      const match = /^\[Circle system\] Plan mode is now (ON|OFF)\./.exec(
        message.content,
      );
      if (match) return match[1] === 'ON';
    }
  return false;
}
export class ContextManager {
  readonly compactor: CompactionEngine;
  constructor(
    readonly store: CheckpointStore,
    readonly root: string,
    readonly options: ContextOptions = {},
  ) {
    this.compactor = new CompactionEngine(
      store,
      root,
      (id) => this.project(id),
      options,
    );
  }
  private recoverArtifacts(
    sessionId: string,
    raw: Message[],
    state: ContextState,
  ): void {
    const restore = (virtual: string, body: string): void => {
      if (
        !/^\/(large_tool_results|conversation_history)\/[a-f0-9]{24}\.(txt|jsonl)$/.test(
          virtual,
        )
      )
        throw new Error('invalid context artifact path');
      const path = join(this.root, virtual.slice(1));
      if (existsSync(path)) {
        if (!readFileSync(path).equals(Buffer.from(body)))
          throw new Error('context artifact does not match raw history');
        return;
      }
      mkdirSync(join(this.root, virtual.split('/')[1]!), { recursive: true });
      writeFileSync(path, body, { mode: 0o600, flag: 'wx' });
    };
    for (const message of raw) {
      const path = state.offloaded[message.id];
      if (path) restore(path, message.content);
    }
    if (state.summary?.historyPath) {
      const cutoff = this.store.summaryCutoffIndex(sessionId, state.summary);
      if (cutoff >= 0)
        restore(
          state.summary.historyPath,
          raw
            .slice(0, cutoff + 1)
            .map((message) => JSON.stringify(message))
            .join('\n') + '\n',
        );
    }
  }
  private saveOffloaded(sessionId: string, message: Message): string {
    const name =
      createHash('sha256')
        .update(sessionId + ':' + message.id)
        .digest('hex')
        .slice(0, 24) + '.txt';
    const folder = join(this.root, 'large_tool_results');
    mkdirSync(folder, { recursive: true });
    const path = join(folder, name);
    if (existsSync(path)) {
      if (!readFileSync(path).equals(Buffer.from(message.content)))
        throw new Error('offloaded tool output does not match raw history');
    } else writeFileSync(path, message.content, { mode: 0o600, flag: 'wx' });
    return '/large_tool_results/' + name;
  }
  private offload(
    messages: Message[],
    state: ContextState,
    sessionId: string,
  ): ContextState {
    let next = state;
    const changed: string[] = [];
    for (const message of messages) {
      if (
        message.role !== 'tool' ||
        ['question', 'skill'].includes(message.name || '') ||
        state.offloaded[message.id] ||
        !longerThan(message.content, this.options.offloadChars ?? 80000)
      )
        continue;
      const virtual = this.saveOffloaded(sessionId, message);
      if (next === state) next = structuredClone(state);
      next.offloaded[message.id] = virtual;
      changed.push(message.id);
    }
    if (changed.length) {
      const first = messages.findIndex((message) =>
        changed.includes(message.id),
      );
      next.stripThinkingIds = [
        ...new Set([
          ...next.stripThinkingIds,
          ...messages
            .slice(first + 1)
            .filter((message) => message.role === 'assistant')
            .map((message) => message.id),
        ]),
      ];
    }
    return next;
  }
  private offloadPruned(
    messages: Message[],
    state: ContextState,
    sessionId: string,
  ): ContextState {
    const pruned = new Set(state.prunedIds);
    let next = state;
    for (const message of messages) {
      if (
        message.role !== 'tool' ||
        !pruned.has(message.id) ||
        next.offloaded[message.id]
      )
        continue;
      const virtual = this.saveOffloaded(sessionId, message);
      if (next === state) next = structuredClone(state);
      next.offloaded[message.id] = virtual;
    }
    return next;
  }
  /**
   * Whether cutting old tool output now would throw away a prefix the endpoint reads from
   * its cache. Without automatic compaction nothing else makes room, so the cut is not held.
   */
  private cacheWarm(
    sessionId: string,
    model: ChatModel,
    raw: readonly Message[],
  ): boolean {
    if (!(this.options.autoCompact ?? true)) return false;
    const answer = cachedAnswer(model, raw, this.options.contextWindow);
    if (!answer) return false;
    const answered = this.store
      .tree(sessionId)
      .findLast((checkpoint) => checkpoint.message.id === answer.id)?.created;
    return (
      answered !== undefined && Date.now() - answered < PROMPT_CACHE_LIFETIME_MS
    );
  }
  project(sessionId: string): Message[] {
    const state = this.store.contextState(sessionId);
    return this.projectWith(this.store.projectedMessages(sessionId), state);
  }
  private projectWith(messages: Message[], state: ContextState): Message[] {
    const droppedMedia = new Set(state.droppedMedia ?? []);
    const pruned = new Set(state.prunedIds);
    // What a summary gave back holds until the next summary gives it back again: an earlier
    // one that the next summary kept in the conversation's last messages keeps its place, one
    // message for one, and says nothing more
    return pruneMessages(
      laterRestoredOnly(messages).map((message) => {
        message = leaveOutRepetition(message);
        if (droppedMedia.has(message.id) && message.attachments?.length)
          message = {
            ...message,
            attachments: undefined,
            content: `${message.content}\n\n[${message.attachments.map((item) => item.filename).join(', ')} left out of this request to make room for newer images. Read the file or call the tool again if you need to see it.]`,
          };
        const path = state.offloaded[message.id];
        if (message.role !== 'tool' || !path || pruned.has(message.id))
          return message;
        const start = firstCharacters(message.content, SHOWN_START);
        const end = lastCharacters(
          message.content.slice(start.length),
          SHOWN_END,
        );
        return {
          ...message,
          content: `Tool output is too large to include here. Full output saved at ${path}. Use read_file with offset and limit to recover it, or search it with grep. Only these tools know that path: a command finds no such file. Its start and its end:\n\n${start}\n…\n${end}`,
        };
      }),
      state,
    );
  }
  async prepare(
    sessionId: string,
    model: ChatModel,
    system: string,
    tools: Tool[],
    signal: AbortSignal,
    subagent = false,
    effort?: string,
    newTurn = false,
  ): Promise<Message[]> {
    signal.throwIfAborted();
    const raw = this.store.messages(sessionId);
    recallInputReceipts(model, raw, this.options.contextWindow);
    const visible = this.store.projectedMessages(sessionId);
    const reminders = [
      planReminder(raw, visible, restoredTodos(raw), subagent),
      ...(!subagent
        ? [pollingJobReminder(this.options.runningJobs?.(sessionId) ?? [], raw)]
        : []),
    ].filter((message): message is Message => message !== undefined);
    if (reminders.length) this.store.append(sessionId, reminders);
    const tell = (): boolean => {
      const note = this.options.note?.(sessionId);
      if (note) this.store.append(sessionId, [note]);
      return note !== undefined;
    };
    tell();
    let state = this.store.contextState(sessionId);
    const messages = this.store.projectedMessages(sessionId);
    this.recoverArtifacts(sessionId, this.store.messages(sessionId), state);
    const offloaded = this.offload(messages, state, sessionId);
    const prune: PruneOptions = {
      // What a request can carry, which is less than the window of a model with a smaller input limit
      inputLimit: resolveBudget(model, this.options.contextWindow).inputLimit,
      cacheWarm: this.cacheWarm(sessionId, model, raw),
      ...this.options.prune,
    };
    const pruned = this.offloadPruned(
      messages,
      nextPruneState(this.projectWith(messages, offloaded), offloaded, prune),
      sessionId,
    );
    const next = nextMediaState(this.projectWith(messages, pruned), pruned);
    if (next !== state) {
      this.store.setContextState(sessionId, next);
      state = next;
    }
    let projected!: Message[];
    let budget!: RequestBudgetSnapshot;
    const measure = (): void => {
      projected = this.project(sessionId);
      budget = requestBudget(
        model,
        { system, tools, messages: projected },
        this.options.contextWindow,
      );
      if (budget.fits || !endsGivenBack(projected)) return;
      // The endpoint takes less than was believed when a summary gave files and skills back, or
      // the model is told something after them: these go before anything that the user said
      this.store.append(sessionId, [restoredLeftOut(randomUUID())]);
      measure();
    };
    measure();
    const autoCompact = this.options.autoCompact ?? true;
    const full = (): boolean =>
      budget.input >= budget.window * AUTO_COMPACT_SHARE;
    if (autoCompact && (full() || !budget.fits)) {
      const summarize = async (): Promise<boolean> => {
        await this.compact(sessionId, model, signal, '', {
          system,
          tools,
          ...(effort ? { effort } : {}),
          ...(newTurn ? { newTurn } : {}),
          trigger: full() ? 'auto' : 'overflow',
        });
        // What the request will be sent with, when the compaction changed it
        const frame = this.options.currentFrame?.(sessionId);
        if (frame) ({ system, tools } = frame);
        const told = tell();
        measure();
        return told;
      };
      // What the model is told again can take the room that was made: the next summary reckons with it
      if ((await summarize()) && !budget.fits) await summarize();
      // The compaction made no room (a hook stopped it, or nothing was left to summarize):
      // old tool output goes now, whatever the endpoint holds of the conversation.
      if (!budget.fits && prune.cacheWarm) {
        const held = this.store.contextState(sessionId);
        const currentMessages = this.store.projectedMessages(sessionId);
        const cut = this.offloadPruned(
          currentMessages,
          nextPruneState(this.projectWith(currentMessages, held), held, {
            ...prune,
            cacheWarm: false,
          }),
          sessionId,
        );
        if (cut !== held) {
          this.store.setContextState(sessionId, cut);
          projected = this.project(sessionId);
          budget = requestBudget(
            model,
            { system, tools, messages: projected },
            this.options.contextWindow,
          );
        }
      }
      if (!budget.fits) throw new BudgetExceeded(budget);
    }
    // Told once per context, while there is still room to keep what matters; without
    // automatic compaction there is no point to tell of. A request with no room for the
    // notice itself goes without it: the next one is summarized.
    const notice = autoCompact
      ? contextReminder(
          projected,
          budget,
          this.store.contextState(sessionId).summary?.cutoffMessageId ??
            'start',
          !subagent,
        )
      : undefined;
    const told =
      notice &&
      requestBudget(
        model,
        { system, tools, messages: [...projected, notice] },
        this.options.contextWindow,
      );
    if (notice && told && told.fits && told.input < compactionPoint(told)) {
      this.store.append(sessionId, [notice]);
      projected = this.project(sessionId);
    }
    if (!subagent && this.store.contextState(sessionId).summary) {
      const reminder = runningJobReminder(
        this.options.runningJobs?.(sessionId) ?? [],
        projected,
      );
      if (reminder) {
        this.store.append(sessionId, [reminder]);
        projected = this.project(sessionId);
      }
    }
    return projected;
  }
  /**
   * Whether a conversation's next request, with these messages after what it has now, stays
   * short of the point at which the model is told that its context fills: what a summary gives
   * back may not have a summary asked for again at once. With `nearer`, short of nine tenths of
   * the point at which it is summarized: hooks and the next step need room too.
   */
  fitsBeforeNotice(
    sessionId: string,
    model: ChatModel,
    frame: { system: string; tools: Tool[] },
    extra: Message[],
    nearer = false,
  ): boolean {
    const budget = requestBudget(
      model,
      {
        system: frame.system,
        tools: frame.tools,
        // A give-back among them makes an earlier one the short one it will be
        messages: laterRestoredOnly([...this.project(sessionId), ...extra]),
      },
      this.options.contextWindow,
    );
    return (
      budget.fits &&
      (nearer
        ? budget.input < compactionPoint(budget) * 0.9
        : !atContextNoticeThreshold(budget))
    );
  }
  async compact(
    sessionId: string,
    model: ChatModel,
    signal: AbortSignal,
    hint = '',
    frame: CompactionFrame = {},
  ): Promise<string> {
    const hooks = this.options.compactHooks;
    const prior = this.store.contextState(sessionId).summary?.cutoffMessageId;
    if (!hooks) {
      const result = await this.compactor.compact(
        sessionId,
        model,
        signal,
        hint,
        frame,
      );
      const summary = this.store.contextState(sessionId).summary;
      if (summary && summary.cutoffMessageId !== prior)
        await this.options.compacted?.(sessionId);
      return result;
    }
    const trigger =
      frame.hookTrigger ??
      (frame.trigger === 'auto' || frame.trigger === 'overflow'
        ? 'auto'
        : 'manual');
    // A blocked compaction does not happen: a request that needed the room then fails as it would have
    const before = await hooks.before(sessionId, trigger, hint, signal);
    if (before.blocked !== undefined)
      return `Compaction blocked by a hook: ${before.blocked}`;
    const result = await this.compactor.compact(
      sessionId,
      model,
      signal,
      [hint, before.instructions].filter(Boolean).join('\n\n'),
      frame,
    );
    const summary = this.store.contextState(sessionId).summary;
    if (summary && summary.cutoffMessageId !== prior) {
      await this.options.compacted?.(sessionId);
      await hooks.after(sessionId, trigger, summary.text);
    }
    return result;
  }
}

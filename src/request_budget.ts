import { createHash } from 'node:crypto';
import type { ChatModel, Message, ModelRequest, Usage } from './types.js';
import { tokenLen } from './middleware/tool_result_prune.js';
import { ModelCompletionFailure } from './model_completion.js';

export type RequestFrame = Pick<
  ModelRequest,
  'system' | 'messages' | 'tools' | 'maxTokens' | 'effort'
>;
export interface BudgetLimits {
  model: string;
  identity: string;
  window: number;
  inputLimit: number;
  outputLimit?: number;
  windowKnown: boolean;
  output: number;
  margin: number;
}
export interface RequestBudgetSnapshot extends BudgetLimits {
  estimate: number;
  input: number;
  factor: number;
  availableInput: number;
  fits: boolean;
  /**
   * The receipt `input` is counted from: what the endpoint reported for the newest answer
   * still in the frame, and Circle's estimate of the frame that answer was given to.
   */
  anchor?: { input: number; estimate: number };
  /** The reasoning of finished turns that the request sends back, and whether `estimate` holds it. */
  finished?: FinishedReasoning;
}
export interface FinishedReasoning {
  tokens: number;
  counted: boolean;
}
/** What Circle's estimate is multiplied by until the connection has reported a request's input. */
export const UNMEASURED_ESTIMATE_FACTOR = 1.5;
/**
 * The least share of Circle's estimate a usage receipt is believed at. The estimate counts a
 * token for each CJK character and for every four other characters, which a tokenizer does
 * not undercut by two thirds; a receipt below that is a gateway's placeholder, not a count.
 */
export const LEAST_BELIEVED_RECEIPT = 0.35;
/** How many receipts a connection keeps, and how far above the largest of them the factor stays. */
const RECEIPTS_KEPT = 32;
const RECEIPT_HEADROOM = 1.1;

export interface InputReceipt {
  estimate: number;
  ratio: number;
  /** False for a count that may leave out what the endpoint read from its cache. */
  whole: boolean;
}
/**
 * Whether a usage counts what the endpoint read from its cache beside its input, not in it.
 * Chat Completions and Responses count it in; a relay that passes a Messages count through
 * unchanged counts it beside, and shows that by reading more from cache than its input holds.
 */
export const cacheBesideInput = (usage: Usage): boolean =>
  usage.cache_read_tokens > usage.input_tokens;
/** The whole request as a usage counts it, on a connection that counts its cache `beside` or in. */
export const wholeInput = (usage: Usage, beside: boolean): number =>
  beside || cacheBesideInput(usage)
    ? usage.input_tokens +
      usage.cache_read_tokens +
      (usage.cache_write_tokens ?? 0)
    : usage.input_tokens;
/**
 * The model's own reasoning that a Chat Completions request sends back for turns that are over:
 * before the last message of the user. Many endpoints give the model none of it and count none.
 */
export function finishedReasoning(messages: unknown): number {
  if (!Array.isArray(messages)) return 0;
  const rows = messages as Record<string, unknown>[];
  return rows
    .slice(
      0,
      Math.max(
        0,
        rows.findLastIndex((row) => row.role === 'user'),
      ),
    )
    .flatMap((row) => [row.reasoning_content, row.reasoning])
    .reduce<number>(
      (sum, text) => sum + (typeof text === 'string' ? tokenLen(text) : 0),
      0,
    );
}
/**
 * Keep a believable receipt, newest last. A receipt of an endpoint that did not say what it
 * read from its cache is not `whole`: it may have counted only what it did not read there.
 */
export function keepInputReceipt(
  receipts: InputReceipt[],
  estimate: number,
  input: number,
  whole = true,
): void {
  if (!(estimate > 0) || !(input > 0)) return;
  const ratio = input / estimate;
  if (!Number.isFinite(ratio) || ratio < LEAST_BELIEVED_RECEIPT) return;
  receipts.push({ estimate, ratio, whole });
  if (receipts.length > RECEIPTS_KEPT) receipts.shift();
}
/**
 * The factor the receipts give a request of this estimate: the largest ratio among requests
 * at least a quarter its size, since an endpoint's fixed overhead dominates the ratio of a
 * small request (a title, a subagent's first step) and says little about a long conversation.
 * With no request of that size, every receipt counts. A receipt that is not whole can raise
 * the factor and cannot bring it under the unmeasured one.
 */
export function receiptFactor(
  receipts: readonly InputReceipt[],
  estimate: number,
): number | undefined {
  if (!receipts.length) return undefined;
  const comparable = receipts.filter((item) => item.estimate * 4 >= estimate);
  const pool = comparable.length ? comparable : receipts;
  const factor = Math.max(...pool.map((item) => item.ratio)) * RECEIPT_HEADROOM;
  return pool.some((item) => !item.whole)
    ? Math.max(factor, UNMEASURED_ESTIMATE_FACTOR)
    : factor;
}
/**
 * A connection that has measured nothing yet (a reopened session, a restart) learns from the
 * receipts the session stored for the same connection and model, so a long conversation is
 * not measured at the unmeasured factor again. A stopped step's usage is itself an estimate.
 */
export function recallInputReceipts(
  model: ChatModel,
  messages: readonly Message[],
  windowOverride?: number,
): void {
  if (!model.noteInputReceipt || model.inputEstimateFactor !== undefined)
    return;
  const identity = resolveBudget(model, windowOverride).identity;
  const beside = countsCacheBeside(messages, model.model, identity);
  const found: StoredReceipt[] = [];
  for (let i = messages.length - 1; i >= 0 && found.length < 8; i--) {
    const receipt = storedReceipt(messages[i]!, model.model, identity, beside);
    if (receipt) found.push(receipt);
  }
  for (const { estimate, input, whole, finished } of found.reverse())
    model.noteInputReceipt(estimate, input, whole, finished);
}
interface StoredReceipt {
  input: number;
  estimate: number;
  whole: boolean;
  finished?: FinishedReasoning;
}
/** Whether a stored answer is one this connection gave to a request Circle estimated. */
const fromConnection = (
  message: Message,
  model: string,
  identity: string,
): boolean =>
  message.role === 'assistant' &&
  !message.interrupted &&
  message.request_model === model &&
  message.request_budget?.identity === identity;
/** Whether any answer of this connection shows it counting its cache beside its input. */
const countsCacheBeside = (
  messages: readonly Message[],
  model: string,
  identity: string,
): boolean =>
  messages.some(
    (message) =>
      message.usage !== undefined &&
      fromConnection(message, model, identity) &&
      cacheBesideInput(message.usage),
  );
/**
 * How long an endpoint is taken to keep a prompt prefix that nothing reads: the longest of
 * the documented lifetimes, an hour (Anthropic's long breakpoints, OpenAI in quiet hours).
 */
export const PROMPT_CACHE_LIFETIME_MS = 60 * 60_000;
/** How many of a connection's latest answers say whether its endpoint holds the conversation in its cache. */
const CACHE_RECEIPTS = 4;
/** A request most of which its endpoint read from the prompt cache, or wrote there for the next one to read. */
const mostlyCached = (usage: Usage): boolean => {
  const whole = wholeInput(usage, false);
  return (
    whole > 0 &&
    (usage.cache_read_tokens + (usage.cache_write_tokens ?? 0)) * 2 >= whole
  );
};
/**
 * The conversation's latest answer, when its endpoint may still hold what was sent for it:
 * this connection gave the answer, and its latest answers do not show an endpoint that keeps
 * little or nothing of a conversation in its cache. A single answer shows nothing either
 * way, since a conversation's first request has nothing to read. The caller adds the
 * answer's age. A stopped step's counts are estimates and say nothing.
 */
export function cachedAnswer(
  model: ChatModel,
  messages: readonly Message[],
  windowOverride?: number,
): Message | undefined {
  const identity = resolveBudget(model, windowOverride).identity;
  const answers: Message[] = [];
  for (
    let i = messages.length - 1;
    i >= 0 && answers.length < CACHE_RECEIPTS;
    i--
  ) {
    const message = messages[i]!;
    if (message.role !== 'assistant' || !message.usage || message.interrupted)
      continue;
    // Another connection's answer: its endpoint's cache is not the one the next request reads.
    if (!fromConnection(message, model.model, identity)) break;
    answers.push(message);
  }
  return answers.length > 1 &&
    !answers.some((answer) => mostlyCached(answer.usage!))
    ? undefined
    : answers[0];
}
/** What this connection's endpoint counted for the request a stored answer was given to. */
function storedReceipt(
  message: Message,
  model: string,
  identity: string,
  beside: boolean,
): StoredReceipt | undefined {
  const estimate = message.request_budget?.estimate;
  if (
    !message.usage ||
    estimate === undefined ||
    !(estimate > 0) ||
    !fromConnection(message, model, identity)
  )
    return undefined;
  const input = wholeInput(message.usage, beside);
  const finished = message.request_budget?.finished;
  // The endpoint may have left out what the estimate holds of finished turns
  const least = estimate - (finished?.counted ? finished.tokens : 0);
  return input >= least * LEAST_BELIEVED_RECEIPT
    ? { input, estimate, whole: message.cache_reported !== false, finished }
    : undefined;
}
/**
 * The receipt a frame is counted from: that of the newest answer in it whose endpoint said
 * what it read from its cache, for a frame that has only grown since. Then the endpoint has
 * counted everything before that answer and only what was added is an estimate. A frame
 * smaller than the one the receipt measured has been summarized or pruned since, and is
 * estimated whole. So is every frame of an endpoint that names no cache: its count may be
 * of what it did not read there alone, and a frame counted from it would come out too small.
 */
export function receiptAnchor(
  model: ChatModel,
  identity: string,
  messages: readonly Message[],
  estimate: number,
): { input: number; estimate: number } | undefined {
  const beside = countsCacheBeside(messages, model.model, identity);
  for (let i = messages.length - 1; i >= 0; i--) {
    const receipt = storedReceipt(messages[i]!, model.model, identity, beside);
    if (receipt?.whole)
      return receipt.estimate <= estimate
        ? { input: receipt.input, estimate: receipt.estimate }
        : undefined;
  }
  return undefined;
}

const positive = (value?: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

export function resolveBudget(
  model: ChatModel,
  windowOverride?: number,
): BudgetLimits {
  const facts = model.modelFacts;
  const fallback = Number(process.env.CIRCLE_CONTEXT_WINDOW || 128000);
  const window = positive(windowOverride)
    ? Math.min(
        windowOverride,
        positive(model.contextWindow) ? model.contextWindow : Infinity,
      )
    : positive(model.contextWindow)
      ? model.contextWindow
      : positive(fallback)
        ? fallback
        : 128000;
  const inputLimit = Math.min(
    window,
    model.inputLimit ?? facts?.inputLimit ?? window,
  );
  const outputLimit = model.outputLimit ?? facts?.outputLimit;
  const output = Math.max(
    1,
    Math.min(
      model.outputBudget ?? (positive(outputLimit) ? 32000 : 4096),
      Math.floor(window / 4),
      outputLimit ?? Infinity,
    ),
  );
  return {
    model: model.model,
    identity: model.budgetIdentity ?? model.model,
    window,
    inputLimit,
    outputLimit,
    windowKnown:
      positive(windowOverride) ||
      (facts?.windowKnown ?? positive(model.contextWindow)),
    output,
    margin: Math.min(16384, Math.max(256, Math.ceil(inputLimit * 0.1))),
  };
}

/** One representation of each message, never both provider blocks and tool_calls. */
export function messageTokenEstimate(messages: Message[]): number {
  return messages.reduce(
    (sum, message) =>
      sum +
      4 +
      (message.provider_content
        ? tokenLen(JSON.stringify(message.provider_content))
        : tokenLen(message.content + (message.thinking ?? '')) +
          tokenLen(JSON.stringify(message.tool_calls ?? [])) +
          // Replayed encrypted reasoning is input too; its text overstates it, safely.
          (message.reasoning_items
            ? tokenLen(JSON.stringify(message.reasoning_items))
            : 0)) +
      (message.attachments ?? []).reduce(
        (n, item) =>
          n +
          (item.kind === 'image'
            ? 2048
            : Math.max(8192, Math.ceil(item.data.length / 4))),
        0,
      ),
    0,
  );
}

/** Count the serialized provider frame, replacing opaque binary media with its estimate. */
export function providerInputEstimate(frame: unknown): number {
  let media = 0;
  const walk = (value: unknown, mediaAllowed = false): unknown => {
    if (typeof value === 'function') return undefined;
    if (Array.isArray(value))
      return value.map((item) => walk(item, mediaAllowed));
    if (!value || typeof value !== 'object') return value;
    const part = value as Record<string, unknown>;
    if (mediaAllowed) {
      if (part.type === 'image' && part.source) {
        media += 2048;
        return { type: 'image' };
      }
      if (part.type === 'document' && part.source) {
        const source = part.source as { data?: string };
        media += Math.max(8192, Math.ceil((source.data?.length ?? 0) / 4));
        return { type: 'document' };
      }
      if (part.type === 'image_url' && part.image_url) {
        media += 2048;
        return { type: 'image_url' };
      }
      if (part.type === 'file' && part.file) {
        const file = part.file as { file_data?: string };
        media += Math.max(8192, Math.ceil((file.file_data?.length ?? 0) / 4));
        return { type: 'file' };
      }
    }
    return Object.fromEntries(
      Object.entries(part).map(([key, item]) => [
        key,
        // A tool's JSON can itself contain objects named "image". It is data,
        // not a provider media block; never replace it by a fixed media estimate.
        part.type === 'tool_use' && key === 'input'
          ? item
          : walk(
              item,
              key === 'content' &&
                (typeof part.role === 'string' || part.type === 'tool_result'),
            ),
      ]),
    );
  };
  return tokenLen(JSON.stringify(walk(frame)) ?? '') + media;
}

export function requestBudget(
  model: ChatModel,
  request: RequestFrame,
  windowOverride?: number,
): RequestBudgetSnapshot {
  const limits = resolveBudget(model, windowOverride);
  const output = request.maxTokens ?? limits.output;
  const estimate = model.estimateInput
    ? model.estimateInput(request)
    : tokenLen(request.system) +
      providerInputEstimate(request.tools) +
      messageTokenEstimate(request.messages);
  return budgetForEstimate(model, limits, estimate, output, request.messages);
}

export function budgetForEstimate(
  model: ChatModel,
  limits: BudgetLimits,
  estimate: number,
  output = limits.output,
  messages?: readonly Message[],
): RequestBudgetSnapshot {
  const reportedFactor =
    model.estimateFactorFor?.(estimate) ?? model.inputEstimateFactor;
  const factor =
    reportedFactor !== undefined &&
    Number.isFinite(reportedFactor) &&
    reportedFactor > 0
      ? reportedFactor
      : UNMEASURED_ESTIMATE_FACTOR;
  const anchor =
    messages && receiptAnchor(model, limits.identity, messages, estimate);
  // What was added since the receipt has no count yet: it keeps the unmeasured factor at least.
  const input = Math.ceil(
    anchor
      ? anchor.input +
          (estimate - anchor.estimate) *
            Math.max(factor, UNMEASURED_ESTIMATE_FACTOR)
      : estimate * factor,
  );
  const availableInput =
    Math.min(limits.inputLimit, limits.window - output) - limits.margin;
  return {
    ...limits,
    output,
    estimate,
    input,
    factor,
    availableInput,
    ...(anchor ? { anchor } : {}),
    fits:
      output > 0 &&
      output <= (limits.outputLimit ?? Infinity) &&
      input <= availableInput,
  };
}

export class BudgetExceeded extends ModelCompletionFailure {
  constructor(readonly budget: RequestBudgetSnapshot) {
    super(
      budget.output > (budget.outputLimit ?? Infinity)
        ? 'output_limit'
        : 'context_limit',
    );
    this.message =
      this.code === 'output_limit'
        ? 'requested output exceeds the model output limit'
        : 'request does not fit the model context budget';
  }
}

/** A bounded recovery allowance shared by the compactor and transport guard. */
export class RecoveryBudget {
  used = 0;
  constructor(
    readonly limit = 8,
    private readonly changed?: (used: number) => void,
  ) {}
  take(): void {
    if (this.used >= this.limit)
      throw new Error('compaction recovery budget exhausted');
    this.used++;
    this.changed?.(this.used);
  }
}

export const contentHash = (value: unknown): string =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');

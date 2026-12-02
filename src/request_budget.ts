import { createHash } from 'node:crypto';
import type { ChatModel, Message, ModelRequest } from './types.js';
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
}
/** Keep a believable receipt, newest last. */
export function keepInputReceipt(
  receipts: InputReceipt[],
  estimate: number,
  input: number,
): void {
  if (!(estimate > 0) || !(input > 0)) return;
  const ratio = input / estimate;
  if (!Number.isFinite(ratio) || ratio < LEAST_BELIEVED_RECEIPT) return;
  receipts.push({ estimate, ratio });
  if (receipts.length > RECEIPTS_KEPT) receipts.shift();
}
/**
 * The factor the receipts give a request of this estimate: the largest ratio among requests
 * at least a quarter its size, since an endpoint's fixed overhead dominates the ratio of a
 * small request (a title, a subagent's first step) and says little about a long conversation.
 * With no request of that size, every receipt counts.
 */
export function receiptFactor(
  receipts: readonly InputReceipt[],
  estimate: number,
): number | undefined {
  if (!receipts.length) return undefined;
  const comparable = receipts.filter((item) => item.estimate * 4 >= estimate);
  const pool = comparable.length ? comparable : receipts;
  return Math.max(...pool.map((item) => item.ratio)) * RECEIPT_HEADROOM;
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
  const found: { input: number; estimate: number }[] = [];
  for (let i = messages.length - 1; i >= 0 && found.length < 8; i--) {
    const receipt = storedReceipt(messages[i]!, model.model, identity);
    if (receipt) found.push(receipt);
  }
  for (const { estimate, input } of found.reverse())
    model.noteInputReceipt(estimate, input);
}
/** What this connection's endpoint counted for the request a stored answer was given to. */
function storedReceipt(
  message: Message,
  model: string,
  identity: string,
): { input: number; estimate: number } | undefined {
  const input = message.usage?.input_tokens;
  const estimate = message.request_budget?.estimate;
  return message.role === 'assistant' &&
    !message.interrupted &&
    message.request_model === model &&
    message.request_budget?.identity === identity &&
    input !== undefined &&
    estimate !== undefined &&
    estimate > 0 &&
    input >= estimate * LEAST_BELIEVED_RECEIPT
    ? { input, estimate }
    : undefined;
}
/**
 * The receipt a frame is counted from: that of the newest answer in it, for a frame that has
 * only grown since. Then the endpoint has counted everything before that answer and only what
 * was added is an estimate. A frame smaller than the one the receipt measured has been
 * summarized or pruned since, and is estimated whole.
 */
export function receiptAnchor(
  model: ChatModel,
  identity: string,
  messages: readonly Message[],
  estimate: number,
): { input: number; estimate: number } | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const receipt = storedReceipt(messages[i]!, model.model, identity);
    if (receipt) return receipt.estimate <= estimate ? receipt : undefined;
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

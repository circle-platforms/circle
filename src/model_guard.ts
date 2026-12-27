import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import type { ModelRequest, ModelResponse, ModelNotice } from './types.js';
import { RepetitionMonitor } from './text_repetition.js';
import { isRecord } from './settings.js';
import { isCertificateError } from './net.js';
import { isContextLimitError } from './model_completion.js';
import { isQuotaFailureText } from './model_error.js';
export type RetryKind =
  'rate_limit' | 'server' | 'network' | 'timeout' | 'inband';
export interface RetryBudget {
  maxRetries: number;
  /** No retry starts this long after the first request; 0 for no such limit. */
  deadlineMs: number;
  initialMs: number;
  capMs: number;
  jitter: number;
}
const DEFAULT_RETRIES = 10;
const MAX_RETRIES = 15;

/** One limit on additional sends, including changes of protocol or failure kind. */
export function modelRetryLimit(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.CIRCLE_MAX_RETRIES ?? env.CLAUDE_CODE_MAX_RETRIES)?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_RETRIES;
  return Math.min(MAX_RETRIES, Number(raw));
}

export const BUDGETS: Record<RetryKind, RetryBudget> = {
  rate_limit: {
    maxRetries: DEFAULT_RETRIES,
    deadlineMs: 600000,
    initialMs: 2000,
    capMs: 120000,
    jitter: 0.1,
  },
  server: {
    maxRetries: DEFAULT_RETRIES,
    deadlineMs: 300000,
    initialMs: 2000,
    capMs: 30000,
    jitter: 0.1,
  },
  network: {
    maxRetries: DEFAULT_RETRIES,
    deadlineMs: 300000,
    initialMs: 3000,
    capMs: 30000,
    jitter: 0,
  },
  // Timeouts allow the next send to wait longer for a first answer and for content.
  timeout: {
    maxRetries: DEFAULT_RETRIES,
    deadlineMs: 0,
    initialMs: 2000,
    capMs: 30000,
    jitter: 0.1,
  },
  inband: {
    maxRetries: 3,
    deadlineMs: 120000,
    initialMs: 2000,
    capMs: 30000,
    jitter: 0.1,
  },
};
export function rateLimitBudget(
  env: Record<string, string | undefined> = process.env,
): RetryBudget {
  const usual = BUDGETS.rate_limit;
  const patience = Number(env.CIRCLE_RATE_LIMIT_PATIENCE_MS);
  if (!Number.isSafeInteger(patience) || patience <= usual.deadlineMs)
    return usual;
  return {
    ...usual,
    deadlineMs: patience,
  };
}
const WORKFLOW_PATIENCE_MS = 2 * 60 * 60_000;
/**
 * How long a request of a workflow's agent waits out an outage. Nobody sits before a workflow that runs for
 * hours, and an agent that ends takes its work with it. `0` keeps the limits of any other request.
 */
export function workflowPatienceMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.CIRCLE_WORKFLOW_PATIENCE_MS?.trim();
  return raw && /^\d{1,10}$/.test(raw) ? Number(raw) : WORKFLOW_PATIENCE_MS;
}
/** An endpoint that says it is overloaded; 529 is Anthropic's. */
const OVERLOADED = [503, 529];
// When the newest request was sent that a service has answered in full.
const answeredSend = new Map<string, number>();
export function envFlag(name: string): boolean {
  return !['0', 'false', 'off', 'no'].includes(
    (process.env[name] || '1').trim().toLowerCase(),
  );
}
/** The request and stall timeouts grow this many times at most over the timeout retries. */
export const TIMEOUT_GROWTH = 8;
// A terminal model error has already gone through the provider policy. A job
// notice must not start the entire turn again with a fresh retry allowance.
const terminalFailures = new WeakSet<object>();
export function markModelFailure(error: unknown): void {
  if (error instanceof Error) terminalFailures.add(error);
}
export function isModelFailure(error: unknown): boolean {
  return (
    error instanceof RetriesExhausted ||
    (error instanceof Error && terminalFailures.has(error))
  );
}
/** A model request that ran out of retries: the last error, and how many were made. */
export class RetriesExhausted extends Error {
  constructor(
    readonly last: unknown,
    readonly retries: number,
  ) {
    super(
      `${last instanceof Error ? last.message : String(last)} (gave up after ${retries} ${retries === 1 ? 'retry' : 'retries'})`,
      { cause: last },
    );
    this.name = 'RetriesExhausted';
  }
}
export class StreamStalled extends Error {
  constructor(milliseconds: number) {
    super(`no content from the model for ${Math.round(milliseconds / 1000)}s`);
    this.name = 'StreamStalled';
  }
}
export class TextRepetitionLoop extends Error {
  constructor(
    readonly period: number,
    readonly answered: boolean,
  ) {
    super(`model output is looping on a ${period}-token block`);
    this.name = 'TextRepetitionLoop';
  }
}
export class MissingFinish extends Error {
  constructor(
    readonly partial: ModelResponse,
    readonly output: boolean,
  ) {
    super('model stream ended without a finish signal');
    this.name = 'MissingFinish';
  }
}
function record(error: unknown): Record<string, unknown> {
  return error !== null && typeof error === 'object'
    ? (error as Record<string, unknown>)
    : {};
}
function statusOf(error: unknown): number | undefined {
  const item = record(error);
  const value = item.status ?? item.status_code;
  return typeof value === 'number' ? value : undefined;
}
/** The HTTP status an error carries, or the first one in its causes. */
export function httpStatus(error: unknown): number | undefined {
  const seen = new Set<unknown>();
  for (
    let current = error;
    current && !seen.has(current);
    current = record(current).cause
  ) {
    seen.add(current);
    const status = statusOf(current);
    if (status !== undefined) return status;
  }
  return undefined;
}
function bodies(error: unknown): Record<string, unknown>[] {
  const item = record(error);
  const result: Record<string, unknown>[] = [item];
  for (const root of ['error', 'body'])
    if (isRecord(item[root])) {
      const value = item[root];
      result.push(value);
      if (isRecord(value.error)) result.push(value.error);
    }
  return result;
}
// The SDKs' errors keep the name `Error`: their class is in the constructor's name
const TIMEOUT_NAMES =
  /^(?:APIConnectionTimeoutError|APITimeoutError|TimeoutError|ConnectTimeout|ReadTimeout|WriteTimeout|PoolTimeout|TimeoutException|ConnectTimeoutError|HeadersTimeoutError|BodyTimeoutError)$/;
// Both SDKs use the same class names, so a bundle renames one SDK's classes: the class itself
// still tells what its name was
const SDK_ERRORS = new Map<unknown, string>(
  [OpenAI, Anthropic].flatMap((sdk): [unknown, string][] => [
    [sdk.APIConnectionTimeoutError, 'APIConnectionTimeoutError'],
    [sdk.APIConnectionError, 'APIConnectionError'],
    [sdk.APIError, 'APIError'],
  ]),
);
const TIMEOUT_CODES = [
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
];
const NETWORK_CODES = [
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'UND_ERR_SOCKET',
];
function tlsFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (
    let current: unknown = error;
    current && !seen.has(current);
    current = record(current).cause
  ) {
    seen.add(current);
    if (/^ERR_(?:SSL|TLS)_/.test(String(record(current).code ?? '')))
      return true;
  }
  return false;
}
/**
 * ChatGPT plan errors that a repeat cannot fix: a usage limit, an ineligible account, a
 * request the route does not take, or a grant that does not cover it. The plan route's
 * temporary 503s (`…_usage_unavailable`, `…_user_unavailable`) still retry.
 */
const STOPPING_PLAN_CODES = [
  'subscription_sharing_usage_limit_exceeded',
  'subscription_sharing_user_not_eligible',
  'subscription_sharing_unsupported_capability',
  'subscription_sharing_route_not_supported',
  'subscription_sharing_invalid_user',
  'chatpass_v2_',
];
/** The registered `code` and `type` fields of an error and of the bodies inside it, lower-cased. */
export function errorCodes(error: unknown): string[] {
  return [
    ...new Set(
      bodies(error)
        .flatMap((item) => [item.code, item.type])
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.toLowerCase()),
    ),
  ];
}
/**
 * A refusal for a limit of the plan that is used up, as the service's own account of the plan says:
 * sending the request again before the limit resets changes nothing. `resetsAt` is that time in
 * milliseconds, where the service names it.
 */
export class PlanLimitReached extends Error {
  constructor(
    message: string,
    cause: unknown,
    readonly resetsAt?: number,
  ) {
    super(message, { cause });
    this.name = 'PlanLimitReached';
  }
}
export function errorKind(error: unknown): RetryKind | undefined {
  if (error instanceof PlanLimitReached) return undefined;
  if (isContextLimitError(error)) return undefined;
  if (error instanceof StreamStalled) return 'timeout';
  if (error instanceof TextRepetitionLoop || error instanceof MissingFinish)
    return undefined;
  // A certificate the system does not trust, or TLS spoken to a plain HTTP port, fails the
  // same way every time
  if (isCertificateError(error) || tlsFailure(error)) return undefined;
  const status = statusOf(error);
  const codes = errorCodes(error);
  if (
    isQuotaFailureText(
      String(record(error).message ?? ''),
      status,
      codes,
      bodies(error)
        .map((item) => item.message)
        .filter((value): value is string => typeof value === 'string'),
    ) ||
    codes.some((code) =>
      STOPPING_PLAN_CODES.some((plan) => code.startsWith(plan)),
    )
  )
    return undefined;
  if (status === 429) return 'rate_limit';
  // 524 is Cloudflare's: the origin took too long
  if (status === 408 || status === 504 || status === 524) return 'timeout';
  if (status === 409 || (status !== undefined && status >= 500))
    return 'server';
  if (status === 400 && codes.includes('bad_response_status_code'))
    return 'server';
  if (status !== undefined && status !== 200) return undefined;
  // The error and its causes: a timeout anywhere in them makes it one
  const chain: { names: string[]; code: string }[] = [];
  const seen = new Set<unknown>();
  for (
    let current: unknown = error;
    current && !seen.has(current);
    current = record(current).cause
  ) {
    seen.add(current);
    const item = record(current);
    const type = (current as object).constructor;
    chain.push({
      names: [
        String(item.name ?? ''),
        String(type?.name ?? ''),
        SDK_ERRORS.get(type) ?? '',
      ],
      code: String(item.code ?? ''),
    });
  }
  if (
    chain.some(
      (item) =>
        item.names.some((name) => TIMEOUT_NAMES.test(name)) ||
        TIMEOUT_CODES.includes(item.code),
    )
  )
    return 'timeout';
  if (
    chain.some(
      (item) =>
        item.names.includes('APIConnectionError') ||
        NETWORK_CODES.includes(item.code),
    )
  )
    return 'network';
  if (
    chain[0]?.names.includes('APIError') &&
    (status === undefined || status === 200)
  )
    return 'inband';
  return undefined;
}
/** Whether a request ended for an endpoint that took too long, also when its retries ran out on it. */
export function isTimeoutFailure(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (
    let current = error;
    current && !seen.has(current);
    current = record(current).cause
  ) {
    seen.add(current);
    if (errorKind(current) === 'timeout') return true;
  }
  return false;
}
export function retryAfterMs(
  error: unknown,
  now = Date.now(),
): number | undefined {
  const item = record(error);
  const headers = item.headers ?? record(item.response).headers;
  const get = (name: string): string | undefined => {
    if (headers instanceof Headers) return headers.get(name) ?? undefined;
    if (isRecord(headers)) {
      const value = headers[name] ?? headers[name.toLowerCase()];
      return value === undefined ? undefined : String(value);
    }
    return undefined;
  };
  const ms = get('retry-after-ms');
  if (ms !== undefined && Number.isFinite(Number(ms)))
    return Math.max(100, Number(ms));
  const raw = get('retry-after');
  if (raw !== undefined) {
    if (Number.isFinite(Number(raw))) return Math.max(100, Number(raw) * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date) && date > now) return Math.max(100, date - now);
  }
  const match = String(item.message || error).match(
    /(?:try again|retry(?:ing)?)(?: in| after)\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|seconds?|m|minutes?)/i,
  );
  if (!match) return undefined;
  const unit = match[2]!.toLowerCase();
  return Math.max(
    100,
    Number(match[1]) *
      (unit === 'ms' || unit.startsWith('milli')
        ? 1
        : unit === 'm' || unit.startsWith('minute')
          ? 60000
          : 1000),
  );
}
export function backoffMs(
  kind: RetryKind,
  attempt: number,
  error?: unknown,
  random = Math.random,
  budgets = BUDGETS,
): number {
  const budget = budgets[kind];
  const hinted = retryAfterMs(error);
  if (hinted !== undefined) return Math.min(budget.capMs, hinted);
  const base = Math.min(
    budget.capMs,
    budget.initialMs * 2 ** Math.max(0, attempt),
  );
  return Math.max(
    100,
    Math.min(budget.capMs, base * (1 + (random() * 2 - 1) * budget.jitter)),
  );
}
/** A rejected historical block is not an unsupported thinking setting. */
export function isThinkingSignatureError(error: unknown): boolean {
  if (statusOf(error) !== 400) return false;
  const text = String(record(error).message || error);
  return /invalid\s+[`'"]?signature[`'"]?\s+in\s+[`'"]?(?:redacted_)?thinking[`'"]?\s+block/i.test(
    text,
  );
}
/** A Responses endpoint that cannot read replayed encrypted reasoning, such as another account's. */
export function isEncryptedReasoningError(error: unknown): boolean {
  if (statusOf(error) !== 400) return false;
  const codes = bodies(error).map((item) => String(item.code ?? ''));
  return (
    codes.includes('invalid_encrypted_content') ||
    /encrypted[_ ]content/i.test(String(record(error).message || error))
  );
}
/** Gemini refusing a step whose first call came back without its thought signature. */
export function isMissingThoughtSignatureError(error: unknown): boolean {
  if (statusOf(error) !== 400) return false;
  return /missing\s+a\s+thought_signature/i.test(
    String(record(error).message || error),
  );
}
/** An endpoint that will not take a tool call's `extra_content` back. */
export function isExtraContentError(error: unknown): boolean {
  if (![400, 422].includes(statusOf(error) ?? 0)) return false;
  return /\bextra_content\b/i.test(String(record(error).message || error));
}
/** Words with which an endpoint refuses a field that it was sent, and never asks for one. */
const REFUSES_FIELD =
  /\b(?:extra_forbidden|unknown|unsupported|unexpected|unrecognized)\b|\bnot (?:permitted|allowed|accepted|supported)\b|\badditional ?propert/i;
/**
 * An endpoint that wants the reasoning of its model's earlier answers back and found one
 * without it, as after a change of model. DeepSeek names `reasoning_content`,
 * `content[].thinking` or `reasoning_text`, by protocol, and says that it "must be passed back
 * to the API". A refusal of the field can hold such words too, of another field or quoted.
 */
export function isMissingReasoningError(error: unknown): boolean {
  if (![400, 422].includes(statusOf(error) ?? 0)) return false;
  const text = String(record(error).message || error);
  return (
    !REFUSES_FIELD.test(text) &&
    /\breasoning_(?:content|text)\b|\bcontent\[\d*\]\.thinking\b/i.test(text) &&
    /\bmust be (?:passed|provided|included)\b|\bmissing\b|\brequired\b/i.test(
      text,
    )
  );
}
/**
 * An endpoint that will not take a response's reasoning back, in `reasoning_content` or in the
 * `reasoning` of a message. That name alone may be about the depth: it counts where the text
 * points into a message, or where a message was `sent` with it.
 */
export function isReasoningContentError(
  error: unknown,
  sent?: ReadonlySet<string>,
): boolean {
  if (![400, 422].includes(statusOf(error) ?? 0)) return false;
  const text = String(record(error).message || error);
  if (isMissingReasoningError(error)) return false;
  if (/\breasoning_content\b/i.test(text)) return true;
  const named = /\breasoning\b(?![._ ]?(?:effort|summary)\b)/i.test(text);
  return (
    named &&
    (sent?.has('reasoning')
      ? REFUSES_FIELD.test(text)
      : /\bmessages?(?:\.|\[)\d[^]*['"`.]reasoning\b/i.test(text))
  );
}
/** A refusal as malformed that names nothing Circle can mend: no missing field, no parameter, no length. */
export const isUnexplainedRefusal = (error: unknown): boolean =>
  [400, 422].includes(statusOf(error) ?? 0) &&
  !isContextLimitError(error) &&
  !isMissingReasoningError(error) &&
  !isMissingThoughtSignatureError(error) &&
  !isExtraContentError(error) &&
  !rejectedParameters(error).length;
export function rejectedParameters(error: unknown): string[] {
  if (
    isThinkingSignatureError(error) ||
    isEncryptedReasoningError(error) ||
    isMissingThoughtSignatureError(error) ||
    isExtraContentError(error) ||
    isMissingReasoningError(error) ||
    isReasoningContentError(error)
  )
    return [];
  if (![400, 422].includes(statusOf(error) ?? 0)) return [];
  const text = String(record(error).message || error).toLowerCase();
  // A cache breakpoint makes the system prompt a list of blocks. A gateway that reads only
  // a string there names `system` and the type it wanted, not the breakpoint.
  if (
    /\bsystem\b/.test(text) &&
    /\b(?:valid string|(?:must|should) be a string|expected (?:a )?string|str type expected|string_type)\b/.test(
      text,
    )
  )
    return ['cache_control'];
  if (
    ![
      'invalid',
      'not permitted',
      'unknown parameter',
      'unsupported',
      'unexpected',
      'allowed:',
      'unrecognized',
      'supported values',
      'not supported',
    ].some((marker) => text.includes(marker))
  )
    return [];
  const explicit = bodies(error)
    .map((item) => item.param)
    .find((value) => typeof value === 'string' && value.trim());
  const parameter =
    typeof explicit === 'string' ? explicit.trim().toLowerCase() : undefined;
  const display = /\bthinking(?:\.(?:adaptive|enabled))?\.display\b/;
  // A precise nested rejection can refine a coarse parent parameter, while an
  // explicit rejection of another field remains authoritative.
  if (
    (parameter !== undefined && display.test(parameter)) ||
    ((parameter === undefined || parameter === 'thinking') &&
      display.test(text))
  )
    return ['thinking.display'];
  if (parameter) return [parameter];
  const match = text.match(
    /\bthe\s+([a-z_][a-z0-9_.-]*)\s+(?:parameter|argument)\b/,
  );
  if (match) return [match[1]!];
  return [
    // Before `thinking`: a breakpoint's place may name the block it sits on.
    'cache_control',
    'prompt_cache_key',
    'preserve_thinking',
    'betas',
    'anthropic-beta',
    'reasoning_effort',
    'output_config',
    'effort',
    'reasoning',
    'thinking',
    'budget_tokens',
    'stream_options',
    'parallel_tool_calls',
  ].filter((name) => text.includes(name));
}
export interface GuardOptions {
  budgets?: Record<RetryKind, RetryBudget>;
  retryLimit?: number;
  wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  random?: () => number;
  stallMs?: number;
  /** For an `unattended` request, instead of `CIRCLE_WORKFLOW_PATIENCE_MS`. */
  patienceMs?: number;
  /** Names the service, whose answers to other requests show that it is up. */
  service?: string;
}
const REPEAT_REMINDERS = [
  'You have been repeating the same text without progress. Stop and take a different approach: produce a small useful piece, call the intended tool now, or state the blocker. Do not repeat the text.',
  'You are still repeating yourself. Abandon the current plan. State what you were trying to produce and why you could not start, then do the smallest useful piece.',
];
export class ModelGuard {
  readonly downgrades = new Map<string, string>();
  constructor(
    readonly dropParameter: (parameter: string) => boolean,
    readonly options: GuardOptions = {},
  ) {}
  async execute(
    request: ModelRequest,
    handler: (
      request: ModelRequest,
      retrySend: (failure: unknown) => void,
    ) => Promise<ModelResponse>,
  ): Promise<ModelResponse> {
    const configured = this.options.retryLimit ?? modelRetryLimit();
    const limit =
      Number.isSafeInteger(configured) && configured >= 0
        ? Math.min(MAX_RETRIES, configured)
        : DEFAULT_RETRIES;
    let retries = 0;
    // Of them, those since the limits began to count: an outage that is waited out starts them again.
    let tries = 0;
    let timeouts = 0;
    const exhausted = (error: unknown) =>
      retries ? new RetriesExhausted(error, retries) : error;
    const patience =
      request.unattended && limit > 0
        ? (this.options.patienceMs ?? workflowPatienceMs())
        : 0;
    const service = this.options.service ?? '';
    // A provider can resend the request with compatibility fields removed. Count
    // that physical send here too, without counting it again in the outer loop.
    const retrySend = (error: unknown) => {
      request.signal.throwIfAborted();
      if (tries >= limit) throw exhausted(error);
      // What a summary may repeat is no measure for an outage that is waited out
      if (!patience)
        try {
          request.recovery?.take();
        } catch {
          // What failed tells whether it passes: that the allowance is used up does not
          throw exhausted(error);
        }
      retries++;
      tries++;
    };
    const now = this.options.now ?? Date.now;
    let since = now();
    let failedAt: number | undefined;
    let othersAnswered = false;
    const budgets = this.options.budgets ?? {
      ...BUDGETS,
      rate_limit: rateLimitBudget(),
    };
    let drops = 0;
    let repeats = 0;
    let current = request;
    const notice = (event: ModelNotice): void => {
      try {
        request.notice?.(event);
      } catch {
        /* A display subscriber cannot stop recovery. */
      }
    };
    while (true) {
      request.signal.throwIfAborted();
      const sentAt = now();
      const controller = new AbortController();
      const signal = AbortSignal.any([request.signal, controller.signal]);
      let yielded = false;
      let answered = false;
      const monitor = envFlag('CIRCLE_LLM_REPEAT_GUARD')
        ? new RepetitionMonitor()
        : undefined;
      const fromEnv =
        Number(process.env.CIRCLE_LLM_STALL_TIMEOUT || 180) * 1000;
      // A stream silent after a timeout gets longer too: a model that thinks without
      // streaming it, behind a gateway that sends keep-alives, may need it
      const stallMs =
        (this.options.stallMs ??
          (Number.isFinite(fromEnv) ? fromEnv : 180000)) *
        (current.timeoutScale ?? 1);
      let timer: NodeJS.Timeout | undefined;
      const arm = (): void => {
        if (timer) clearTimeout(timer);
        if (stallMs > 0)
          timer = setTimeout(
            () => controller.abort(new StreamStalled(stallMs)),
            stallMs,
          );
      };
      const guarded: ModelRequest = {
        ...current,
        signal,
        progress: (kind) => {
          if (kind === 'connected') {
            arm();
            current.progress?.(kind);
            return;
          }
          yielded = true;
          if (kind !== 'keepalive') {
            if (kind === 'tool' || kind === 'text') answered = true;
            arm();
          }
          current.progress?.(kind);
        },
        token: (text, thinking) => {
          yielded = true;
          if (text) {
            answered ||= !thinking;
            arm();
          }
          const period = monitor?.feed(text);
          if (period) throw new TextRepetitionLoop(period, answered);
          current.token(text, thinking);
        },
      };
      try {
        const response = await handler(guarded, retrySend);
        answeredSend.set(
          service,
          Math.max(sentAt, answeredSend.get(service) ?? sentAt),
        );
        return response;
      } catch (original) {
        request.signal.throwIfAborted();
        if (original instanceof RetriesExhausted) throw original;
        const error = controller.signal.aborted
          ? controller.signal.reason
          : original;
        if (error instanceof TextRepetitionLoop) {
          if (error.answered || repeats >= 2) throw error;
          retrySend(error);
          current = {
            ...current,
            messages: [
              ...current.messages,
              {
                id: randomUUID(),
                role: 'user',
                content:
                  '<system-reminder>\n' +
                  REPEAT_REMINDERS[repeats++] +
                  '\n</system-reminder>',
                internal: 'model-retry',
              },
            ],
          };
          notice({
            event: 'repeat_retry',
            attempt: repeats,
            period: error.period,
          });
          continue;
        }
        if (error instanceof MissingFinish) {
          // A completed transport with no provider finish is evidence for the
          // harness to classify, not a network retry or a successful answer.
          notice({ event: 'missing_finish', truncated: error.output });
          return error.partial;
        }
        // The end of a plan's limit is waited for where nobody sits before the request, or a person has
        // set how long: whoever watches is told at once.
        const lifts =
          error instanceof PlanLimitReached &&
          (patience ||
            budgets.rate_limit.deadlineMs > BUDGETS.rate_limit.deadlineMs)
            ? error.resetsAt
            : undefined;
        const kind = lifts === undefined ? errorKind(error) : 'rate_limit';
        // A timeout or a dropped connection is sent again even after part of the answer
        // came (a proxy's own timeout drops it): nothing of that part is kept
        if (
          yielded &&
          kind !== 'timeout' &&
          kind !== 'network' &&
          kind !== 'inband'
        )
          throw error;
        // An answer that had begun ran as long as it ran: the time to give up in counts from its failure.
        if (yielded) since = now();
        failedAt ??= now();
        if (
          patience &&
          !othersAnswered &&
          (answeredSend.get(service) ?? failedAt) > failedAt
        ) {
          othersAnswered = true;
          since = now();
          tries = 0;
        }
        if (!yielded && drops < 4 && tries < limit) {
          let dropped = false;
          for (const parameter of rejectedParameters(error))
            if (this.dropParameter(parameter)) {
              retrySend(error);
              drops++;
              this.downgrades.set(
                parameter,
                `rejected by the endpoint (${statusOf(error)})`,
              );
              notice({
                event: 'param_dropped',
                param: parameter,
                status: statusOf(error),
              });
              dropped = true;
              break;
            }
          if (dropped) continue;
        }
        if (!kind) throw error;
        const budget = budgets[kind];
        const max =
          this.options.budgets || kind === 'inband'
            ? Math.min(limit, budget.maxRetries)
            : limit;
        // The endpoint said when to come back, and that is after this request's last try: asking again before then
        // only delays its answer. A monthly quota that reset sixteen days later kept each agent silent for ten minutes.
        const comeBackMs =
          lifts !== undefined
            ? Math.max(0, lifts - now()) + 1000
            : kind === 'rate_limit'
              ? retryAfterMs(error)
              : undefined;
        const waitMs =
          comeBackMs ??
          backoffMs(kind, retries, error, this.options.random, budgets);
        const spent =
          tries >= max ||
          (budget.deadlineMs > 0 &&
            (now() - since >= budget.deadlineMs ||
              now() - since + waitMs > budget.deadlineMs));
        // A limit lifts, and a network comes back. Another failure may be of this request alone: it is taken
        // for an outage while the service answers no request sent after it. An answer had begun: no outage.
        const waitsOut =
          !yielded &&
          now() - failedAt + waitMs <= patience &&
          (kind === 'rate_limit' ||
            kind === 'network' ||
            OVERLOADED.includes(httpStatus(error) ?? 0) ||
            !othersAnswered);
        // A long Retry-After is a single wait. A timer larger than Node accepts
        // would wake immediately and retry before the endpoint allows it.
        if (waitMs > 2_147_483_647 || (spent && !waitsOut))
          throw exhausted(error);
        if (spent) tries = 0;
        // Each timeout doubles how long the next request waits for the answer to start
        if (kind === 'timeout')
          current = {
            ...current,
            timeoutScale: Math.min(TIMEOUT_GROWTH, 2 ** ++timeouts),
          };
        notice({
          event: 'retry',
          kind,
          attempt: tries + 1,
          max,
          wait_ms: waitMs,
        });
        try {
          if (timer) clearTimeout(timer);
          request.retryWait?.(true);
          await (
            this.options.wait ??
            (async (milliseconds, signal) => {
              await delay(milliseconds, undefined, { signal });
            })
          )(waitMs, request.signal);
          request.signal.throwIfAborted();
          if (spent) since = now();
          if (budget.deadlineMs > 0 && now() - since > budget.deadlineMs)
            throw exhausted(error);
          retrySend(error);
          request.retryWait?.(false);
        } catch (error) {
          request.signal.throwIfAborted();
          throw error;
        }
      } finally {
        if (timer) clearTimeout(timer);
        controller.abort();
      }
    }
  }
}

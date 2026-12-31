import { createHash, createHmac, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import type {
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
  ChatCompletionCreateParamsStreaming,
} from 'openai/resources/chat/completions';
import type {
  ResponseCreateParamsStreaming,
  ResponseInputItem,
  ResponseReasoningItem,
  ResponseStreamEvent,
} from 'openai/resources/responses/responses';
import type {
  CacheControlEphemeral,
  ContentBlockParam,
  MessageParam,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/messages';
import type {
  ChatModel,
  Message,
  ModelRequest,
  ModelResponse,
  ModelCompletion,
  ToolCall,
} from './types.js';
import { emptyUsage, sortTools, UNSIGNED_GEMINI_CALL } from './types.js';
import { commandExecutionModelContent } from './command_process.js';
import { loadCredentials, type CircleSettings } from './settings.js';
import {
  errorCodes,
  httpStatus,
  ModelGuard,
  MissingFinish,
  PlanLimitReached,
  retryAfterMs,
  TextRepetitionLoop,
  type GuardOptions,
  isThinkingSignatureError,
  isEncryptedReasoningError,
  isMissingThoughtSignatureError,
  isExtraContentError,
  isMissingReasoningError,
  isReasoningContentError,
  isUnexplainedRefusal,
} from './model_guard.js';
import {
  apiFamily,
  CHATGPT_PROTOCOL,
  OPENCODE_PROTOCOL,
  speaksResponses,
} from './protocols.js';
import {
  OPENCODE_APIS,
  OpenCodeError,
  openCodeApiName,
  openCodeFailure,
  usualPath,
  type OpenCodeModel,
  type ReachedLimit,
} from './opencode.js';
import { USER_AGENT } from './version.js';
import { zstdCompressSync } from 'node:zlib';
import {
  chatgptAccessToken,
  chatgptIdentityIfSignedIn,
  ChatGPTSignInError,
  planFailureMessage,
} from './chatgpt_plan.js';
import { parseToolInput } from './tool_call_compat.js';
import { isRecord } from './settings.js';
import { desktopText } from './locale.js';
import { circleHome } from './paths.js';
import { isClaude, ModelCatalog, type ModelFacts } from './model_catalog.js';
import { isModelStudio } from './providers.js';
import {
  modelProfile,
  fitEffort,
  THINKING_BUDGET,
  supportsThinkingDisplay,
} from './model_profiles.js';
import { priceCall } from './pricing.js';
import { isNetworkFailure, networkError, networkErrorReason } from './net.js';
import {
  checkRequestMedia,
  endpointRefusesImages,
  leaveOutImages,
  openAIContent,
  anthropicContent,
  responsesContent,
} from './model_media.js';
import { orderModeToolResults } from './tool_history.js';
import {
  budgetForEstimate,
  BudgetExceeded,
  providerInputEstimate,
  resolveBudget,
  keepInputReceipt,
  receiptFactor,
  finishedReasoning,
  LEAST_BELIEVED_RECEIPT,
  wholeInput,
  type FinishedReasoning,
  type InputReceipt,
  type RequestFrame,
} from './request_budget.js';
import {
  isContextLimitError,
  ModelCompletionFailure,
  providerErrorRecords,
} from './model_completion.js';
// What a Chat Completions tool row says when the tool returned no text. Strict
// gateways such as DashScope reject a message whose content is empty.
const EMPTY_TOOL_RESULT = '(no output)';
import { EFFORT_LEVELS, supportedEffort } from './effort.js';
export { EFFORT_LEVELS };
function completion(
  protocol: 'openai' | 'anthropic' | 'responses',
  finish: string | null | undefined,
  outputLimit?: number,
  repetition = false,
): ModelCompletion {
  const reasons: Record<string, ModelCompletion['reason']> =
    protocol === 'anthropic'
      ? {
          end_turn: 'stop',
          stop_sequence: 'stop',
          tool_use: 'tool_calls',
          max_tokens: 'length',
          model_context_window_exceeded: 'length',
          refusal: 'filter',
          pause_turn: 'pause',
        }
      : protocol === 'responses'
        ? {
            completed: 'stop',
            max_output_tokens: 'length',
            content_filter: 'filter',
          }
        : {
            stop: 'stop',
            tool_calls: 'tool_calls',
            function_call: 'tool_calls',
            length: 'length',
            content_filter: 'filter',
          };
  return {
    reason: finish
      ? Object.hasOwn(reasons, finish)
        ? reasons[finish]!
        : 'unknown'
      : 'missing',
    ...(finish ? { provider_reason: finish } : {}),
    ...(outputLimit !== undefined ? { output_limit: outputLimit } : {}),
    ...(repetition ? { client_stop: 'repetition' as const } : {}),
  };
}
/**
 * Depth when the user has not chosen one: the one that the model's own list starts at (`start`),
 * else the protocol's. Anthropic used to fall back to `xhigh`.
 */
export function defaultEffort(
  protocol: string,
  saved = '',
  env = process.env.CIRCLE_REASONING_EFFORT || '',
  start = '',
): string {
  const fallback = start || (protocol === 'anthropic' ? 'medium' : '');
  const chosen = (env || saved || fallback).trim();
  if (chosen && !(EFFORT_LEVELS as readonly string[]).includes(chosen))
    return fallback;
  return chosen;
}
/**
 * The SDKs add the lines of these variables to every request. A person sets them for the gateway of
 * another service: what they hold, such as its key, is not for OpenCode, whose key it would replace.
 */
function withoutHeaderVariables(make: () => void): void {
  const names = ['ANTHROPIC_CUSTOM_HEADERS', 'OPENAI_CUSTOM_HEADERS'];
  const kept = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  try {
    make();
  } finally {
    for (const [name, value] of kept)
      if (value !== undefined) process.env[name] = value;
  }
}
/**
 * What stands for the reasoning of an earlier answer that has none to send, where the endpoint
 * asks for it. Not an empty text: DeepSeek's Responses route takes that for a missing one.
 */
const NO_REASONING = ' ';
/**
 * The models that Alibaba Cloud Model Studio gives the reasoning of earlier responses that is
 * sent back to it, unless a request says otherwise: `preserve_thinking` is true by default for
 * them. For another model of its table the parameter is false by default. As its page of Chat
 * Completions parameters had it on 2026-12-23:
 * https://help.aliyun.com/en/model-studio/qwen-api-via-openai-chat-completions
 */
const MODEL_STUDIO_KEEPS = new Set([
  'qwen4-max',
  'qwen3.8-max',
  'qwen3.8-max-0902',
  'qwen3.8-flash',
  'qwen3.8-omni-flash',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi/kimi-k2.7-code',
  'kimi/kimi-k2.7-code-highspeed',
]);
/**
 * The one of them of which the page does not say that it takes an earlier response without its
 * reasoning while the parameter is on, as it says of the others.
 */
const MODEL_STUDIO_WANTS_REASONING = 'qwen3.8-omni-flash';
/**
 * Hybrid thinking models on Alibaba Cloud Model Studio whose `enable_thinking` parameter defaults
 * to `false`. As its Kimi API page had it on 2026-12-31:
 * https://www.alibabacloud.com/help/en/model-studio/kimi-api
 */
const MODEL_STUDIO_ENABLE_THINKING = new Set(['kimi-k2.5', 'kimi-k2.6']);
const INTERNAL_REMINDERS = new Set([
  'loop-guard',
  'plan-reminder',
  'context_reminder',
  'job_reminder',
  'job_poll_reminder',
  'hook_notice',
  'hook_context',
  'instructions',
  'restored',
  'mode-boundary',
  'workspace-folder',
  'goal-note',
  'model-retry',
  'skill',
  'turn_limit',
]);

function isInternalReminder(message: Message): boolean {
  return (
    message.role === 'user' &&
    Boolean(message.internal && INTERNAL_REMINDERS.has(message.internal)) &&
    !message.attachments?.length &&
    !message.shell
  );
}

const RESULT_NOTICES = new Set([
  'job_notice',
  'repetition-guard',
  'output-limit',
]);

/**
 * The notice of a background job that ended. With nothing of the model's or the person's between
 * a tool result and the notice, as when the job ended while a turn ran, the notice is sent as
 * part of that result on every protocol: it holds what a process printed, and travels with the
 * tools' output. Any other, as the one that wakes an idle conversation, stays a message of its
 * own: the request ends with it, and many endpoints take a request that ends with the user's
 * turn and no other.
 *
 * The note after a response stopped for repeating itself, or cut at the output limit, is sent
 * the same way: with the results of the calls that response made and that were not run, or, when
 * it said something and made none, as the message the request ends with.
 */
function isResultNotice(message: Message): boolean {
  return (
    message.role === 'user' &&
    Boolean(message.internal && RESULT_NOTICES.has(message.internal))
  );
}

/** The line a failed result starts with where the interface has no field for it. */
const FAILED_LINE = /^Failed(?: \(exit code -?\d+\))?(?=\r?\n|$)/;

/**
 * The text of a tool result for an interface whose results have no field that says the call
 * failed (Chat Completions, the Responses API): a failed one starts with a line that says so, with
 * the exit code that a command's answer ends with (`commandAnswer`). It is made for each request
 * from what is stored, so an endpoint's cache finds the same text every time, and neither the
 * history nor the screen has it.
 */
function toolResultText(message: Message): string {
  const text = commandExecutionModelContent(message) || EMPTY_TOOL_RESULT;
  if (message.status !== 'error' || FAILED_LINE.test(text)) return text;
  const code = [
    ...message.content.matchAll(/^Exit code: (?:(-?\d+)|none)$/gm),
  ].at(-1)?.[1];
  return `Failed${code === undefined ? '' : ` (exit code ${code})`}\n${text}`;
}

function appendTextToChatContent(
  existing: string | ChatCompletionContentPart[],
  note: string,
): string | ChatCompletionContentPart[] {
  if (typeof existing === 'string')
    return existing ? `${existing}\n\n${note}` : note;
  return [...existing, { type: 'text' as const, text: note }];
}

function prependNotesToChatContent(
  notes: string[],
  content: string | ChatCompletionContentPart[],
): string | ChatCompletionContentPart[] {
  if (!notes.length) return content;
  if (typeof content === 'string')
    return [...notes, ...(content ? [content] : [])].join('\n\n');
  return [
    ...notes.map((text) => ({ type: 'text' as const, text })),
    ...content,
  ];
}

/** The answer of a read that others share, or the end of waiting for it when this request is stopped. */
function unlessStopped<T>(read: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    void read
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop));
  });
}

export class GatewayModel implements ChatModel {
  readonly model: string;
  /** A title request may call `complete` while a turn is in flight. */
  readonly sideRequests = true;
  readonly reportsAttempts = true;
  private openai?: OpenAI;
  private anthropic?: Anthropic;
  /** The connection speaks the Responses API through the OpenAI client. */
  private responsesApi = false;
  /** OpenCode: the API and its address are the model's, by the service's list. */
  private readonly openCode: boolean;
  /**
   * The list's entry that this client began with. A list read later moves no conversation to
   * another API; the next start or change of model goes by it.
   */
  private listed?: OpenCodeModel;
  /** The API the requests are made for, and its address; none while the model is not known to the list. */
  private wire?: { protocol: string; baseUrl: string };
  private readonly credential: {
    apiKey: string | (() => Promise<string>);
    identity: string;
  };
  /** A ChatGPT plan: OAuth tokens and the plan route's request rules. */
  private readonly planRoute: boolean;
  /** Alibaba Cloud Model Studio itself, whichever of its addresses is saved. */
  private readonly modelStudio: boolean;
  // How long a request waits for the answer to start (`CIRCLE_LLM_TIMEOUT`)
  private readonly timeout: number;
  effort: string;
  private readonly dropped = new Set<string>();
  /**
   * The current physical attempt's parameters, scoped to this asynchronous request.
   * Titles and parallel summaries must not replace each other's rejection evidence.
   */
  private readonly sentParameters = new AsyncLocalStorage<Set<string>>();
  private thinkingScope = '';
  private readonly rejectedThinking = new Set<string>();
  /** Gemini refused a step with no thought signature: such steps get Google's skip value. */
  private signUnsignedSteps = false;
  /** The endpoint refused a call's `extra_content`: none is sent from then on. */
  private omitExtraContent = false;
  /** The fields in which the endpoint refused a response's reasoning: none is sent in them from then on. */
  private readonly omitReasoning = new Set<string>();
  /** The endpoint asked for reasoning that an earlier answer has not got: such an answer gets `NO_REASONING`. */
  private fillReasoning = false;
  /** The endpoint has answered a request that sent reasoning back. */
  private takesReasoning = false;
  private observedContextLimit?: number;
  private observedInputLimit?: number;
  private observedOutputLimit?: number;
  /** What this connection reported for the requests Circle estimated, newest last. */
  private readonly inputReceipts: InputReceipt[] = [];
  /** The sticky-routing token an endpoint gave a conversation's turn under way, by conversation. */
  private readonly turnRouting = new Map<
    string,
    { turn: string; state: string }
  >();
  /** Where each conversation's previous Anthropic request ended, to keep a second message cache breakpoint there. */
  private readonly lastCacheEnd = new Map<
    string,
    {
      previous?: { at: number; index: number; hash: string };
      latest: { at: number; index: number; hash: string };
    }
  >();
  private readonly guard: ModelGuard;
  readonly catalog: ModelCatalog;
  private readonly searchConnection?: import('./native_websearch.js').NativeSearchConnection;
  /**
   * A snapshot of the same connection used by the main model client. Never persisted.
   * A ChatGPT plan and OpenCode have none: hosted search is not part of what they offer.
   */
  webSearchConnection():
    import('./native_websearch.js').NativeSearchConnection | undefined {
    return this.searchConnection && { ...this.searchConnection };
  }
  constructor(
    readonly settings: CircleSettings,
    home?: string,
    modelOverride?: string,
    guardOptions: GuardOptions = {},
    catalog?: ModelCatalog,
    suppliedKey?: string,
  ) {
    this.model = modelOverride || settings.auth.model;
    this.catalog = catalog ?? new ModelCatalog(circleHome(home));
    if (!this.model)
      throw new Error('no model name in settings; re-run circle --init');
    this.planRoute = settings.auth.protocol === CHATGPT_PROTOCOL;
    this.openCode = settings.auth.protocol === OPENCODE_PROTOCOL;
    this.modelStudio = isModelStudio(settings.auth.base_url);
    let apiKey: string | (() => Promise<string>);
    let identity: string;
    if (this.planRoute) {
      const signedIn = home ?? circleHome();
      // The account, never its rotating token, names whose reasoning history holds.
      // Signed out, the connection still starts: its first request says to sign in.
      identity = chatgptIdentityIfSignedIn(signedIn) ?? 'chatgpt signed out';
      apiKey = () => chatgptAccessToken(signedIn);
    } else {
      const credentials =
        suppliedKey === undefined ? loadCredentials(home) : {};
      const key =
        suppliedKey ??
        (credentials[settings.auth.api_key_ref] || credentials.api_key);
      if (!key)
        throw new Error(desktopText('missing API key; re-run circle --init'));
      apiKey = identity = key;
      if (suppliedKey === undefined && !this.openCode)
        this.searchConnection = Object.freeze({
          baseUrl: settings.auth.base_url,
          protocol:
            settings.auth.protocol === 'anthropic' ? 'anthropic' : 'openai',
          model: this.model,
          apiKey: key,
        });
    }
    this.credential = { apiKey, identity };
    // Whole milliseconds: the SDKs refuse a fractional per-request timeout
    this.timeout = Math.max(
      5000,
      Math.round((Number(process.env.CIRCLE_LLM_TIMEOUT) || 45) * 1000),
    );
    if (this.openCode) {
      this.listed = this.catalog.openCode.model(
        settings.auth.base_url,
        this.model,
      );
      if (this.listed) this.connectListed(this.listed);
    } else
      this.connect({
        protocol: settings.auth.protocol,
        baseUrl: settings.auth.base_url,
      });
    this.effort = this.startEffort(settings.default_thinking);
    this.guard = new ModelGuard((parameter) => this.dropParameter(parameter), {
      service: `${settings.auth.base_url} ${this.model}`,
      ...guardOptions,
    });
  }
  private connectListed(listed: OpenCodeModel): void {
    withoutHeaderVariables(() => this.connect(this.listedWire(listed)));
  }
  private listedWire(listed: OpenCodeModel): {
    protocol: string;
    baseUrl: string;
  } {
    return {
      protocol: listed.protocol,
      baseUrl: this.settings.auth.base_url.replace(/\/+$/, '') + listed.path,
    };
  }
  /**
   * Whose reasoning an answer holds. Keyed identity lets saved history detect account/endpoint/model
   * changes without storing a key or endpoint in the transcript. Rotation conservatively drops replay.
   */
  private scopeOf(wire: { protocol: string; baseUrl: string }): string {
    return createHmac('sha256', this.credential.identity)
      .update(
        JSON.stringify([
          wire.protocol,
          wire.baseUrl.replace(/\/+$/, ''),
          this.model,
        ]),
      )
      .digest('hex');
  }
  /** Make the client for the API that the requests are sent through. */
  private connect(wire: { protocol: string; baseUrl: string }): void {
    this.wire = wire;
    this.responsesApi = speaksResponses(wire.protocol);
    const { apiKey } = this.credential;
    this.thinkingScope = this.scopeOf(wire);
    const options = {
      baseURL: wire.baseUrl,
      timeout: this.timeout,
      maxRetries: 0,
      defaultHeaders: { 'User-Agent': USER_AGENT },
      // The conversation is for this address alone, and an account set for OpenAI's own is not meant
      ...(this.openCode
        ? { fetchOptions: { redirect: 'error' as const } }
        : {}),
    };
    if (wire.protocol === 'anthropic')
      this.anthropic = new Anthropic({
        ...options,
        // OpenCode reads its key as a bearer token on every path
        ...(this.openCode
          ? { apiKey: null, authToken: apiKey as string }
          : { apiKey: apiKey as string }),
      });
    else
      this.openai = new OpenAI({
        ...options,
        apiKey,
        ...(this.openCode ? { organization: null, project: null } : {}),
        // The plan route takes compressed bodies and refuses large plain ones.
        ...(this.planRoute ? { fetch: compressedFetch } : {}),
      });
  }
  /** The depth in use while the user has chosen none: `saved` is the choice. */
  startEffort(saved = ''): string {
    return defaultEffort(
      this.wire?.protocol ?? 'openai',
      saved,
      undefined,
      this.listed?.startEffort,
    );
  }
  /** Have the service's model list read again when the kept one is a day old. */
  refreshModelList(): void {
    if (this.openCode && !process.env.CIRCLE_NO_MODELS_REFRESH)
      this.catalog.openCode.refreshIfStale(
        this.settings.auth.base_url,
        this.credential.apiKey as string,
      );
  }
  /**
   * A model that the kept list did not have when this client was made: the service is asked before
   * the first request is measured. A service that is away for a moment is asked again, twice.
   */
  async ready(signal: AbortSignal): Promise<void> {
    for (let tries = 0; this.openCode && !this.wire; tries++)
      try {
        const listed = await unlessStopped(
          this.catalog.openCode.find(
            this.settings.auth.base_url,
            this.model,
            this.credential.apiKey as string,
          ),
          signal,
        );
        if (this.wire) return; // another request of this client was quicker
        this.listed = listed;
        this.connectListed(listed);
        this.effort ||= this.startEffort();
      } catch (error) {
        signal.throwIfAborted();
        const status = error instanceof OpenCodeError ? error.status : 0;
        // Refused, or not in the list: the next answer is the same one
        if (tries >= 2 || status === undefined || [401, 403].includes(status))
          throw error;
        await delay(1000 * (tries + 1), undefined, { signal });
      }
  }
  /** Said once to a conversation whose newest answer of this model has reasoning over another API: it is not sent back. */
  private tellChangedApi(request: ModelRequest): void {
    const { listed } = this;
    if (!listed || !request.notice) return;
    const newest = request.messages.findLast(
      (message) =>
        message.role === 'assistant' && message.request_model === this.model,
    );
    const written = newest?.thinking_scope;
    if (!written || written === this.thinkingScope) return;
    if (
      !newest.thinking?.trim() &&
      !newest.reasoning_items?.length &&
      !newest.tool_calls?.some((call) => call.extra_content)
    )
      return;
    const conversation = this.conversationOf(request);
    if (this.toldOfApi.has(conversation)) return;
    const root = this.settings.auth.base_url.replace(/\/+$/, '');
    const was = OPENCODE_APIS.find(
      (api) =>
        api !== listed.protocol &&
        this.scopeOf({ protocol: api, baseUrl: root + usualPath(api) }) ===
          written,
    );
    if (!was) return;
    this.toldOfApi.add(conversation);
    request.notice({
      event: 'model_api_changed',
      model: listed.id,
      api: openCodeApiName(listed.protocol),
      was: openCodeApiName(was),
    });
  }
  private readonly toldOfApi = new Set<string>();
  private conversationOf(request: ModelRequest): string {
    return request.conversation ?? request.cacheKey ?? this.unnamed;
  }
  /** What OpenCode is told beside a request: the conversation it belongs to, the same for all its requests. */
  private conversationHeaders(request: ModelRequest): Record<string, string> {
    if (!this.openCode) return {};
    const id = this.conversationOf(request);
    return {
      'x-opencode-session': HEADER_VALUE.test(id)
        ? id
        : createHash('sha256').update(id).digest('hex'),
    };
  }
  /** Names the requests of a caller that names no conversation. */
  private readonly unnamed = randomUUID();
  /** One try of a request. A 429 of OpenCode's plan is held against the plan's own account of its limits. */
  private async send(
    request: ModelRequest,
    retrySend: (failure: unknown) => void,
    seen: { refusals: number },
  ): Promise<ModelResponse> {
    try {
      return await (this.anthropic
        ? this.completeAnthropic(request, retrySend)
        : this.responsesApi
          ? this.completeResponses(request, retrySend)
          : this.completeOpenAI(request, retrySend));
    } catch (error) {
      if (
        !this.openCode ||
        request.signal.aborted ||
        (httpStatus(error) !== 429 &&
          !errorCodes(error).some((code) => /(?:rate|usage).?limit/.test(code)))
      )
        throw error;
      const limit = await this.limitInTheWay(request);
      // Past a limit the service goes on where a balance pays, and refuses a request for a moment as
      // it always does: one that names a time before the reset, or that names nothing and is the
      // first. Refused ten times, it is the limit.
      const again = retryAfterMs(error);
      const short =
        !errorCodes(error).some((code) => /usage.?limit/.test(code)) &&
        seen.refusals < (again === undefined ? 1 : 10) &&
        Date.now() + (again ?? 0) < (limit?.resetsAt ?? Infinity) - 60_000;
      seen.refusals++;
      throw limit && !short ? this.planLimit(limit, error) : error;
    }
  }
  private planLimit(limit: ReachedLimit, error: unknown): PlanLimitReached {
    const again = retryAfterMs(error);
    return new PlanLimitReached(
      limit.said,
      error,
      limit.resetsAt ?? (again === undefined ? undefined : Date.now() + again),
    );
  }
  /** The limit of the plan that is used up, as the service says now; none for a model that costs nothing. */
  private limitInTheWay(
    request: ModelRequest,
  ): Promise<ReachedLimit | undefined> {
    return this.listed?.free
      ? Promise.resolve(undefined)
      : unlessStopped(
          this.catalog.openCode.limitInTheWay(
            this.settings.auth.base_url,
            this.credential.apiKey as string,
          ),
          request.signal,
        );
  }
  async complete(request: ModelRequest): Promise<ModelResponse> {
    if (this.openCode) {
      await this.ready(request.signal);
      this.tellChangedApi(request);
    }
    request = {
      ...request,
      messages: leaveOutImages(
        orderModeToolResults(request.messages),
        this.imageInput === false,
      ),
    };
    checkRequestMedia(request.messages);
    let response: ModelResponse;
    const seen = { refusals: 0 };
    const hadImages = request.messages.some((message) =>
      (message.attachments ?? []).some((item) => item.kind === 'image'),
    );
    try {
      response = await this.sentParameters.run(new Set<string>(), () =>
        this.guard.execute(request, (current, retrySend) =>
          this.send(current, retrySend, seen),
        ),
      );
    } catch (error) {
      if (request.signal.aborted) throw error;
      // Also where the guard gave up on one, or on short refusals while a limit is used up
      for (
        let cause: unknown = error;
        cause;
        cause = (cause as { cause?: unknown }).cause
      )
        if (cause instanceof PlanLimitReached) throw cause;
      if (this.openCode && httpStatus(error) === 429) {
        const limit = await this.limitInTheWay(request);
        if (limit) throw this.planLimit(limit, error);
      }
      const records = providerErrorRecords(error);
      if (this.openCode) {
        const refused = openCodeFailure(
          records,
          httpStatus(error),
          this.settings.auth.base_url,
          this.model,
        );
        if (refused) throw new Error(refused, { cause: error });
      }
      if (this.planRoute) {
        // A sign-in that has ended says so itself, not as the SDK's key failure.
        for (
          let cause: unknown = error;
          cause;
          cause = (cause as { cause?: unknown }).cause
        )
          if (cause instanceof ChatGPTSignInError) throw cause;
        const plan = planFailureMessage(
          records,
          (error as { status?: number }).status,
        );
        if (plan) throw new Error(plan, { cause: error });
      }
      const limit = (name: string) =>
        records
          .map((row) => row[name])
          .find(
            (value) =>
              typeof value === 'number' &&
              Number.isSafeInteger(value) &&
              value > 0,
          ) as number | undefined;
      const output = limit('max_output_tokens');
      if (output !== undefined)
        this.observedOutputLimit = Math.min(
          this.observedOutputLimit ?? Infinity,
          output,
        );
      if (isContextLimitError(error)) {
        const detail = error as {
          error?: { max_context_tokens?: number; max_input_tokens?: number };
          message?: string;
        };
        const context =
          limit('max_context_tokens') ??
          Number(
            detail.message?.match(/maximum context length is\s+(\d+)/i)?.[1],
          );
        const input = limit('max_input_tokens');
        if (Number.isSafeInteger(context) && context > 0)
          this.observedContextLimit = Math.min(
            this.observedContextLimit ?? Infinity,
            context,
          );
        if (input !== undefined && Number.isSafeInteger(input) && input > 0)
          this.observedInputLimit = Math.min(
            this.observedInputLimit ?? Infinity,
            input,
          );
        if (error instanceof ModelCompletionFailure) throw error;
        const failure = new ModelCompletionFailure('context_limit');
        failure.providerError = {
          code: records
            .map((row) => row.code)
            .find((code) => typeof code === 'string') as string | undefined,
          message: detail.message ?? String(error),
          contextLimit:
            Number.isSafeInteger(context) && context > 0 ? context : undefined,
          inputLimit: input,
          outputLimit: output,
        };
        throw failure;
      }
      if (
        output !== undefined &&
        request.maxTokens &&
        request.maxTokens > output
      ) {
        const failure = new ModelCompletionFailure('output_limit');
        failure.message = 'requested output exceeds the endpoint limit';
        failure.providerError = {
          message: error instanceof Error ? error.message : String(error),
          outputLimit: output,
        };
        throw failure;
      }
      // A model Circle does not know may not read images; the endpoint says so as a 400
      // the field-dropping guard cannot fix, so say which part of the request that was
      const status =
        (error as { status?: number; statusCode?: number }).status ??
        (error as { status?: number; statusCode?: number }).statusCode;
      const reason = networkErrorReason(error);
      // Only an endpoint that says the model takes no pictures marks it: an error that
      // merely mentions them (too large, too many) is the endpoint's to explain
      if (
        hadImages &&
        this.imageInput === undefined &&
        [400, 415, 422].includes(Number(status)) &&
        endpointRefusesImages(reason)
      ) {
        this.catalog.reportUnknownImage(this.model);
        throw new Error(
          `the endpoint refused the request's pictures (${reason}): ${this.model} does not read images. Until Circle quits, this conversation gives it the pictures' paths instead; send the message again. Set "models": {"${this.model}": {"images": false}} in settings.json to keep it so, or /models lists what this endpoint offers.`,
          { cause: error },
        );
      }
      if (!isNetworkFailure(error)) throw error;
      throw networkError(error, this.settings.auth.base_url);
    }
    response.message.cost = priceCall(
      this.catalog.facts(
        response.message.model || this.model,
        this.settings,
        modelProfile(this.profileProtocol, this.model)?.max_input_tokens,
      ),
      response.usage,
    );
    const effort = this.sentEffort(request);
    if (effort) response.message.request_effort = effort;
    return response;
  }
  /** Model profiles are kept per API family; a Responses connection reads OpenAI's. */
  private get profileProtocol(): string {
    return apiFamily(this.wire?.protocol ?? this.settings.auth.protocol);
  }
  get modelFacts(): ModelFacts {
    const facts = this.catalog.facts(
      this.model,
      this.settings,
      modelProfile(this.profileProtocol, this.model)?.max_input_tokens,
      this.listed,
    );
    return this.observedContextLimit === undefined ||
      this.observedContextLimit >= facts.contextWindow
      ? facts
      : {
          ...facts,
          contextWindow: Math.min(
            facts.contextWindow,
            this.observedContextLimit,
          ),
          windowKnown: true,
          windowSource: 'provider',
        };
  }
  /**
   * The endpoint refused a request this size as too long without saying its limit, as
   * OpenAI's "Your input exceeds the context window of this model" does: the context is
   * no larger than the refused request. Measured as Circle measures a request, so the
   * next one that size compacts first.
   */
  noteContextRefusal(input: number): void {
    if (!Number.isSafeInteger(input) || input <= 0) return;
    this.observedContextLimit = Math.min(
      this.observedContextLimit ?? Infinity,
      input,
    );
  }
  get contextWindow(): number {
    return Math.min(
      this.modelFacts.contextWindow,
      this.observedContextLimit ?? Infinity,
    );
  }
  get inputLimit(): number | undefined {
    const limit = Math.min(
      this.modelFacts.inputLimit ?? Infinity,
      this.observedInputLimit ?? Infinity,
    );
    return Number.isFinite(limit) ? limit : undefined;
  }
  get outputLimit(): number | undefined {
    const limit = Math.min(
      this.modelFacts.outputLimit ??
        modelProfile(this.profileProtocol, this.model)?.max_output_tokens ??
        Infinity,
      this.observedOutputLimit ?? Infinity,
    );
    return Number.isFinite(limit) ? limit : undefined;
  }
  get budgetIdentity(): string {
    return createHash('sha256')
      .update(
        JSON.stringify([
          this.thinkingScope,
          this.effort,
          [...this.dropped].sort(),
          this.settings.models[this.model],
        ]),
      )
      .digest('hex');
  }
  get inputEstimateFactor(): number | undefined {
    return receiptFactor(this.inputReceipts, 0);
  }
  estimateFactorFor(estimate: number): number | undefined {
    return receiptFactor(this.inputReceipts, estimate);
  }
  /**
   * What the endpoint counts of a token of the estimate, by its last request that sent back
   * little or no reasoning of finished turns.
   */
  private countedShare = 1;
  /** Its counts show that it leaves that reasoning out: it is sent, and not reckoned with. */
  private leavesFinishedOut = false;
  noteInputReceipt(
    estimate: number,
    input: number,
    whole = true,
    finished?: FinishedReasoning,
  ): void {
    const tokens = finished?.tokens ?? 0;
    const all = estimate + (finished?.counted === false ? tokens : 0);
    const rest = all - tokens;
    if (input >= rest * LEAST_BELIEVED_RECEIPT) {
      if (tokens * 10 < all) this.countedShare = input / rest;
      // Nearer to what the rest alone comes to than to the whole
      else
        this.leavesFinishedOut =
          input < this.countedShare * (rest + tokens / 2);
    }
    keepInputReceipt(
      this.inputReceipts,
      this.leavesFinishedOut ? rest : all,
      input,
      whole,
    );
  }
  /** The estimate of a request's input, and what it sends back of the reasoning of finished turns. */
  private measured(frame: {
    system: unknown;
    messages: unknown;
    tools: unknown;
  }): { estimate: number; finished?: FinishedReasoning } {
    const all = providerInputEstimate(frame);
    const tokens = finishedReasoning(frame.messages);
    if (!tokens) return { estimate: all };
    const counted = !this.leavesFinishedOut;
    return {
      estimate: counted ? all : all - tokens,
      finished: { tokens, counted },
    };
  }
  estimateInput(request: RequestFrame): number {
    const full = {
      ...request,
      signal: new AbortController().signal,
      token: () => {},
    };
    const projected = {
      ...full,
      messages: leaveOutImages(
        orderModeToolResults(full.messages),
        this.imageInput === false,
      ),
    };
    if (this.responsesApi) {
      const body = this.responsesBody(projected);
      return providerInputEstimate({
        system: body.instructions,
        messages: body.input,
        tools: body.tools,
      });
    }
    const body = this.anthropic
      ? this.anthropicBody(this.projectThinking(projected))
      : this.openAIBody(projected);
    return this.measured({
      system: 'system' in body ? body.system : undefined,
      messages: body.messages,
      tools: body.tools,
    }).estimate;
  }
  private observeRequest(
    request: ModelRequest,
    body: {
      messages: unknown;
      tools?: unknown;
      system?: unknown;
      max_tokens?: number | null;
      max_completion_tokens?: number | null;
    },
  ) {
    const { estimate, finished } = this.measured({
      system: body.system,
      messages: body.messages,
      tools: body.tools,
    });
    const budget = budgetForEstimate(
      this,
      resolveBudget(this),
      estimate,
      body.max_completion_tokens ??
        body.max_tokens ??
        resolveBudget(this).output,
      request.messages,
    );
    if (finished) budget.finished = finished;
    if (request.enforceBudget && !budget.fits) throw new BudgetExceeded(budget);
    const id = randomUUID();
    const report = (
      phase: 'start' | 'usage' | 'end',
      usage?: import('./types.js').Usage,
      finish?: ModelCompletion,
      cacheReported = true,
    ) => {
      // Once a request, from its final receipt: a stream's earlier counts are partial. A question
      // without thinking says nothing of the turns: an endpoint can leave their reasoning out of it.
      if (phase === 'end' && usage && !(finished && request.effort === ''))
        this.noteInputReceipt(
          estimate,
          wholeInput(usage, false),
          cacheReported,
          finished,
        );
      request.observeAttempt?.({
        id,
        phase,
        budget,
        usage,
        ...(usage ? { cacheReported } : {}),
        completion: finish,
      });
    };
    report('start');
    return Object.assign(report, { budget });
  }
  // How long this try waits for the answer to start: longer after a timeout, but no more
  // than the 5 minutes Node.js's fetch waits for an answer anyway
  private requestTimeout(request: ModelRequest): number {
    return Math.min(
      Math.max(this.timeout, 300_000),
      this.timeout * (request.timeoutScale ?? 1),
    );
  }
  get imageInput(): boolean | undefined {
    return (
      this.modelFacts.imageInput ??
      modelProfile(this.profileProtocol, this.model)?.image_inputs
    );
  }
  /** An older Claude model thinks within a number of tokens, not to a depth it is told by name. */
  get thinkingBudget(): number | undefined {
    if (!this.anthropic || !this.effort) return undefined;
    const profile = modelProfile('anthropic', this.model);
    return profile &&
      !profile.reasoning_effort_levels?.length &&
      isClaude(this.model)
      ? (THINKING_BUDGET[this.effort] ?? 16000)
      : undefined;
  }
  get outputBudget(): number | undefined {
    if (!this.anthropic)
      return Math.max(
        1,
        Math.min(
          this.outputLimit ?? 4096,
          32000,
          Math.floor(this.contextWindow / 4),
        ),
      );
    const thinking = this.thinkingBudget;
    // What another vendor's model thinks counts toward this limit, and nothing else bounds it: at
    // 32,000 its answer can break off
    const unbounded =
      !isClaude(this.model) &&
      (this.openCode || this.modelFacts.thinkingSwitch);
    const desired =
      thinking !== undefined
        ? thinking + 8192
        : unbounded
          ? (this.outputLimit ?? 64000)
          : 32000;
    return Math.max(
      1,
      Math.min(
        desired,
        Math.floor(this.contextWindow / 4),
        this.outputLimit ?? Infinity,
      ),
    );
  }
  get effectiveEffort(): string {
    const facts = this.modelFacts;
    return supportedEffort(
      this.effort,
      facts.effortLevels,
      facts.connectionProvider,
    );
  }
  private effortFor(request: ModelRequest): string {
    const chosen = request.effort ?? this.effort;
    const { effortLevels, canDisableThinking, connectionProvider, offEffort } =
      this.modelFacts;
    if (request.effort === '' && !this.anthropic && offEffort) return offEffort;
    if (request.effort === '' && canDisableThinking === false)
      return effortLevels?.[0] ?? '';
    return supportedEffort(
      chosen && !(EFFORT_LEVELS as readonly string[]).includes(chosen)
        ? this.effort
        : chosen,
      effortLevels,
      connectionProvider,
    );
  }
  /** The thinking depth that the last request carried; none where the endpoint takes none. */
  private sentEffort(request: ModelRequest): string {
    const roots = this.anthropic
      ? ['output_config', 'thinking']
      : [this.responsesApi ? 'reasoning' : 'reasoning_effort'];
    return roots.every((root) => this.dropped.has(root))
      ? ''
      : this.effortFor(request);
  }
  private sent(parameter: string): boolean {
    return this.sentParameters.getStore()?.has(parameter) ?? false;
  }
  get downgrades(): Record<string, string> {
    return Object.fromEntries(this.guard.downgrades);
  }
  private dropParameter(parameter: string): boolean {
    if (parameter === 'thinking.display') {
      if (!this.anthropic || !this.sent(parameter)) return false;
      this.dropped.add(parameter);
      return true;
    }
    // An endpoint names a refused breakpoint by its place (`system.0.cache_control`):
    // one refused, they all go.
    let root = parameter.includes('cache_control')
      ? 'cache_control'
      : parameter.split('.')[0]!;
    if (root === 'effort')
      root = this.anthropic
        ? 'output_config'
        : this.responsesApi
          ? 'reasoning'
          : 'reasoning_effort';
    if (root === 'budget_tokens') root = 'thinking';
    if (
      ![
        'reasoning_effort',
        'reasoning',
        'output_config',
        'thinking',
        'stream_options',
        'parallel_tool_calls',
        'betas',
        'include',
        'cache_control',
        'prompt_cache_key',
        'preserve_thinking',
      ].includes(root) ||
      !this.sent(root)
    )
      return false;
    this.dropped.add(root);
    return true;
  }
  private configureBody(body: Record<string, unknown>): void {
    for (const field of this.dropped) {
      if (field === 'thinking.display') {
        if (isRecord(body.thinking)) delete body.thinking.display;
      } else delete body[field];
    }
    const sent = new Set(Object.keys(body));
    if (isRecord(body.thinking) && body.thinking.display !== undefined)
      sent.add('thinking.display');
    const current = this.sentParameters.getStore();
    current?.clear();
    for (const parameter of sent) current?.add(parameter);
  }
  private openAIBody(
    request: ModelRequest,
  ): ChatCompletionCreateParamsStreaming {
    const messages: ChatCompletionMessageParam[] = [
      { role: 'system', content: request.system },
    ];
    const toolMedia: import('./types.js').MediaAttachment[] = [];
    const pendingNotes: string[] = [];
    const attachNote = (note: string, allowUser = true): boolean => {
      const last = messages.at(-1);
      if (last?.role === 'tool') {
        last.content =
          typeof last.content === 'string' && last.content
            ? `${last.content}\n\n${note}`
            : note;
        return true;
      }
      if (allowUser && last?.role === 'user') {
        last.content = appendTextToChatContent(last.content, note);
        return true;
      }
      return false;
    };
    const flushPendingNotes = (): void => {
      if (!pendingNotes.length) return;
      const note = pendingNotes.splice(0).join('\n\n');
      if (!attachNote(note)) messages.push({ role: 'system', content: note });
    };
    const flushToolMedia = (): void => {
      if (!toolMedia.length) return;
      messages.push({
        role: 'user',
        content: openAIContent(
          'Attachments returned by the preceding tools:',
          toolMedia,
        ),
      });
      toolMedia.length = 0;
    };
    for (const message of request.messages) {
      if (isInternalReminder(message)) {
        const content = commandExecutionModelContent(message);
        if (!content.trim()) continue;
        if (!attachNote(content, !toolMedia.length)) pendingNotes.push(content);
        continue;
      }
      if (isResultNotice(message) && messages.at(-1)?.role === 'tool') {
        const content = commandExecutionModelContent(message);
        if (content.trim()) attachNote(content, false);
        continue;
      }
      // Chat Completions allows media only in user content. Keep the complete
      // tool-result batch together, then project its media into a user item.
      if (message.role !== 'tool') flushToolMedia();
      if (message.role === 'system') {
        flushPendingNotes();
        if (message.content.trim())
          messages.push({ role: 'system', content: message.content });
      } else if (message.role === 'tool') {
        flushPendingNotes();
        messages.push({
          role: 'tool',
          content: toolResultText(message),
          tool_call_id: message.tool_call_id!,
        });
        toolMedia.push(...(message.attachments ?? []));
      } else if (message.role === 'assistant') {
        // A thinking-only/interrupted turn has no Chat Completions content.
        // Preserve it in history, but do not send it: there is nothing to say.
        if (!message.content?.trim() && !message.tool_calls?.length) continue;
        flushPendingNotes();
        // Content is a string on every row, '' beside tool calls. OpenAI takes
        // '' as it takes null; strict gateways such as DashScope reject null
        // ("The content field is a required field") and accept ''.
        messages.push({
          role: 'assistant',
          content: message.content || '',
          ...this.sentReasoning(message),
          ...(message.tool_calls?.length
            ? {
                tool_calls: message.tool_calls.map((call, index) => {
                  const extra = this.sentExtra(message, index);
                  return {
                    id: call.id,
                    type: 'function' as const,
                    function: {
                      name: call.name,
                      arguments: JSON.stringify(call.args),
                    },
                    ...(extra ? { extra_content: extra } : {}),
                  };
                }),
              }
            : {}),
        });
      } else {
        const text = commandExecutionModelContent(message);
        // An empty prompt says nothing, and strict gateways reject it.
        if (!message.attachments?.length && !text.trim()) continue;
        const notes = pendingNotes.splice(0);
        messages.push({
          role: 'user',
          content: prependNotesToChatContent(
            notes,
            message.attachments?.length
              ? openAIContent(text, message.attachments)
              : text,
          ),
        });
      }
    }
    flushToolMedia();
    flushPendingNotes();
    const tools: ChatCompletionCreateParamsStreaming['tools'] = sortTools(
      request.tools,
    ).map((tool) => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    const body: ChatCompletionCreateParamsStreaming = {
      model: this.model,
      ...(tools.length ? { tools } : {}),
      messages,
      stream: true,
      stream_options: { include_usage: true },
      // See `responsesBody`: the conversation's steps reach the machine that cached it.
      ...(request.cacheKey ? { prompt_cache_key: request.cacheKey } : {}),
    };
    if (this.modelStudio) {
      const model = this.model.toLowerCase();
      const answers = messages.filter(
        (message) => message.role === 'assistant',
      );
      const reasoned = answers.filter(
        (message) => 'reasoning_content' in message,
      );
      // On OpenAI-compatible connections, `this.effort === ''` is the default ("no explicit depth
      // override"; see `defaultEffort('openai', '') === ''`). Only `request.effort === ''` disables
      // thinking for a call (e.g. title generation), matching lines 1107, 1343, and 2343.
      if (MODEL_STUDIO_ENABLE_THINKING.has(model))
        Object.assign(body, { enable_thinking: request.effort !== '' });
      // A model that Model Studio does not give earlier reasoning by default would be sent it
      // back for nothing: a request that has some asks for it to be read.
      if (reasoned.length && !MODEL_STUDIO_KEEPS.has(model))
        Object.assign(body, { preserve_thinking: true });
      else if (
        model === MODEL_STUDIO_WANTS_REASONING &&
        reasoned.length < answers.length
      )
        Object.assign(body, { preserve_thinking: false });
    }
    const effort = this.effortFor(request);
    if (effort)
      body.reasoning_effort =
        effort as ChatCompletionCreateParamsStreaming['reasoning_effort'];
    else if (
      request.effort === '' &&
      this.modelFacts.connectionProvider === 'deepseek' &&
      this.modelFacts.canDisableThinking
    )
      Object.assign(body, { thinking: { type: 'disabled' } });
    const output =
      request.maxTokens ??
      (request.enforceBudget ? this.outputBudget : undefined);
    if (output !== undefined) {
      const field = this.settings.models[this.model]?.output_parameter;
      if (
        field === 'max_completion_tokens' ||
        (field !== 'max_tokens' &&
          /^(?:o[1-9](?:-|$)|gpt-(?:5|6)(?:[.-]|$))/i.test(
            this.model.split('/').at(-1) ?? '',
          ))
      )
        body.max_completion_tokens = output;
      else body.max_tokens = output;
    }
    return body;
  }
  /** The breakpoint this run's `prompt_cache` setting asks for, or none. */
  private cacheBreakpoint(): CacheControlEphemeral | undefined {
    const mode = this.settings.prompt_cache;
    if (mode === 'off' || this.dropped.has('cache_control')) return undefined;
    // The five minutes are the endpoint's default, sent without a `ttl` so a gateway that
    // knows only the plain marker takes it.
    return mode === '1h'
      ? { type: 'ephemeral', ttl: '1h' }
      : { type: 'ephemeral' };
  }
  /**
   * A Claude model behind an OpenAI-format endpoint (OpenRouter, a relay) caches only where
   * the request says, as on Anthropic's own endpoint; every other model there caches by
   * itself. The breakpoints go where such endpoints read them: on the text of the system
   * prompt, the last user message, and the last message whatever its role, plus one at the
   * top of the request, which the endpoint moves to the end of the conversation.
   */
  private markChatCache(body: ChatCompletionCreateParamsStreaming): void {
    const cache = this.cacheBreakpoint();
    if (!cache || !/claude/i.test(this.model)) return;
    const mark = (message: ChatCompletionMessageParam | undefined): void => {
      if (!message || !message.content) return;
      const parts =
        typeof message.content === 'string'
          ? message.content.trim()
            ? [{ type: 'text' as const, text: message.content }]
            : []
          : [...message.content];
      const last = parts.findLastIndex((part) => part.type === 'text');
      if (last < 0) return;
      parts[last] = { ...parts[last]!, cache_control: cache } as never;
      message.content = parts as never;
    };
    const first = body.messages[0];
    mark(first);
    const lastUser = body.messages.findLast(
      (message) => message.role === 'user',
    );
    if (lastUser !== first) mark(lastUser);
    const last = body.messages.at(-1);
    if (last !== first && last !== lastUser) mark(last);
    (body as unknown as Record<string, unknown>).cache_control = cache;
  }
  /**
   * What a stored response sends back of its reasoning on Chat Completions, in the field it came
   * in: what this connection wrote, and nothing of another model's or endpoint's. Without it a
   * model that calls tools works out before each call what it had worked out before the last.
   * It is no field of the OpenAI API, and the model's `replay_reasoning` setting turns it off.
   */
  private sentReasoning(
    message: Message,
    { omitted, filled } = this.reasoningRules(),
  ): Record<string, string> {
    const field = message.thinking_field ?? 'reasoning_content';
    if (
      this.settings.models[this.model]?.replay_reasoning !== false &&
      !this.leavesReasoningOut &&
      !omitted.has(field) &&
      message.thinking_scope === this.thinkingScope &&
      message.thinking?.trim()
    )
      return { [field]: message.thinking };
    return filled && !omitted.has('reasoning_content')
      ? { reasoning_content: NO_REASONING }
      : {};
  }
  /** What the connection knows now. A request keeps what it was built with: another may learn more meanwhile. */
  private reasoningRules() {
    return { omitted: new Set(this.omitReasoning), filled: this.fillReasoning };
  }
  /** Model Studio gives a model none of it that does not take the request to: see `MODEL_STUDIO_KEEPS`. */
  private get leavesReasoningOut(): boolean {
    return (
      this.modelStudio &&
      this.dropped.has('preserve_thinking') &&
      !MODEL_STUDIO_KEEPS.has(this.model.toLowerCase())
    );
  }
  /**
   * Whether the refusal of a request asks for reasoning that an earlier answer has not got:
   * another model wrote the answer, or none was kept. From then on such an answer goes with
   * `NO_REASONING`. A request that was `filled` already is not sent again for it.
   */
  private asksForReasoning(error: unknown, filled: boolean): boolean {
    if (filled || !isMissingReasoningError(error)) return false;
    this.fillReasoning = true;
    return true;
  }
  /**
   * What a stored call sends back in `extra_content`: its own, to the connection that
   * wrote it. Gemini checks the first call of each step, so once it has refused an unsigned
   * one, such a call gets Google's value for a call its API did not write.
   */
  private sentExtra(
    message: Message,
    index: number,
  ): Record<string, unknown> | undefined {
    if (this.omitExtraContent) return undefined;
    const extra = message.tool_calls?.[index]?.extra_content;
    if (extra && message.thinking_scope === this.thinkingScope) return extra;
    return this.signUnsignedSteps && index === 0
      ? { google: { thought_signature: UNSIGNED_GEMINI_CALL } }
      : undefined;
  }
  private async completeOpenAI(
    request: ModelRequest,
    retrySend: (failure: unknown) => void,
  ): Promise<ModelResponse> {
    const rules = this.reasoningRules();
    const sent = new Set(
      request.messages
        .filter((message) => message.role === 'assistant')
        .flatMap((message) => Object.keys(this.sentReasoning(message, rules))),
    );
    try {
      const response = await this.sendOpenAI(request);
      if (sent.size) this.takesReasoning = true;
      return response;
    } catch (error) {
      request.signal.throwIfAborted();
      const steps = request.messages.filter(
        (message) => message.role === 'assistant' && message.tool_calls?.length,
      );
      if (
        isMissingThoughtSignatureError(error) &&
        !this.signUnsignedSteps &&
        !this.omitExtraContent &&
        steps.some((message) => !this.sentExtra(message, 0))
      )
        // A step from another connection, or from before signatures were kept.
        this.signUnsignedSteps = true;
      else if (
        isExtraContentError(error) &&
        !this.omitExtraContent &&
        steps.some((message) =>
          message.tool_calls!.some((_call, index) =>
            this.sentExtra(message, index),
          ),
        )
      )
        this.omitExtraContent = true;
      else if (sent.size && isReasoningContentError(error, sent)) {
        // The refused value may be quoted too, with the other name in it
        const named = ['reasoning_content', 'reasoning'].find(
          (field) =>
            sent.has(field) &&
            new RegExp(`\\b${field}\\b`, 'i').test(String(error)),
        );
        for (const field of named ? [named] : sent)
          this.omitReasoning.add(field);
      } else if (this.asksForReasoning(error, rules.filled)) {
        /* The gaps are filled from now on. */
      } else if (
        sent.size &&
        !this.takesReasoning &&
        isUnexplainedRefusal(error)
      ) {
        // An endpoint that does not say what it refuses, and has not yet taken any reasoning
        retrySend(error);
        for (const field of sent) this.omitReasoning.add(field);
        try {
          return await this.completeOpenAI(request, retrySend);
        } catch {
          request.signal.throwIfAborted();
          for (const field of sent) this.omitReasoning.delete(field);
          throw error;
        }
      } else throw error;
      retrySend(error);
      try {
        request.notice?.({ event: 'thinking_signature_retry' });
      } catch {
        /* Display subscribers cannot stop recovery. */
      }
      // Each time something else is left out or filled in, so this ends
      return this.completeOpenAI(request, retrySend);
    }
  }
  private async sendOpenAI(request: ModelRequest): Promise<ModelResponse> {
    const body = this.openAIBody(request);
    this.markChatCache(body);
    this.configureBody(body as unknown as Record<string, unknown>);
    const observe = this.observeRequest(request, body);
    const stream = await this.openai!.chat.completions.create(body, {
      signal: request.signal,
      timeout: this.requestTimeout(request),
      headers: this.conversationHeaders(request),
    });
    const stopStream = () => {
      try {
        stream.controller.abort();
      } catch {
        /* The body is already closed. */
      }
    };
    request.signal.addEventListener('abort', stopStream, { once: true });
    request.progress?.('connected');
    let content = '';
    let thinking = '';
    // Whether the reasoning came as `reasoning_content`
    let named = false;
    let finish = '';
    let servedModel = this.model;
    const calls = new Map<string, StreamedCall>();
    let latest: string | undefined;
    const usage = emptyUsage();
    let usageReported = false;
    let inputReported = false;
    let outputReported = false;
    let cacheReported = false;
    let guardedStop = false;
    try {
      for await (const chunk of stream) {
        if (request.signal.aborted) break;
        if (chunk.model) servedModel = chunk.model;
        if (chunk.usage) {
          inputReported ||= Number.isFinite(chunk.usage.prompt_tokens);
          outputReported ||= Number.isFinite(chunk.usage.completion_tokens);
          usageReported = inputReported && outputReported;
          usage.input_tokens = Math.max(
            usage.input_tokens,
            chunk.usage.prompt_tokens || 0,
          );
          usage.output_tokens = Math.max(
            usage.output_tokens,
            chunk.usage.completion_tokens || 0,
          );
          const cached = chunk.usage.prompt_tokens_details?.cached_tokens;
          if (typeof cached === 'number') {
            cacheReported = true;
            usage.cache_read_tokens = Math.max(usage.cache_read_tokens, cached);
          }
          request.progress?.('usage');
          observe('usage', { ...usage }, undefined, cacheReported);
        }
        const choice = chunk.choices[0];
        if (!choice) continue;
        if (choice.finish_reason) finish = choice.finish_reason;
        const delta = choice.delta;
        request.progress?.(
          delta.content
            ? 'text'
            : delta.tool_calls?.length
              ? 'tool'
              : 'keepalive',
        );
        if (delta.content) {
          content += delta.content;
          request.token(delta.content);
        }
        const extra = delta as unknown as Record<string, unknown>;
        const reasoning = extra.reasoning_content || extra.reasoning;
        if (typeof reasoning === 'string') {
          named ||= Boolean(extra.reasoning_content);
          thinking += reasoning;
          request.token(reasoning, true);
        }
        for (const part of delta.tool_calls ?? []) {
          // Gemini's compatible route sends no index: a part continues the latest
          // call unless it plainly starts another one.
          const last = latest && calls.get(latest);
          const key =
            typeof part.index === 'number'
              ? `index ${part.index}`
              : latest && last && !startsCall(part, last)
                ? latest
                : `call ${calls.size}`;
          latest = key;
          const call = calls.get(key) ?? { id: '', name: '', args: '' };
          if (part.id) call.id = part.id;
          if (part.function?.name) call.name += part.function.name;
          if (part.function?.arguments) call.args += part.function.arguments;
          const extra = (part as { extra_content?: unknown }).extra_content;
          if (isRecord(extra)) call.extra = mergedExtra(call.extra, extra);
          calls.set(key, call);
        }
      }
    } catch (error) {
      if (error instanceof TextRepetitionLoop && error.answered) {
        guardedStop = true;
        request.notice?.({ event: 'repetition_stopped', period: error.period });
      } else throw error;
    } finally {
      request.signal.removeEventListener('abort', stopStream);
      stream.controller.abort();
    }
    request.signal.throwIfAborted();
    const tool_calls = finishedToolCalls([...calls.values()]);
    const response: ModelResponse = {
      message: {
        id: randomUUID(),
        role: 'assistant',
        model: servedModel,
        content,
        thinking,
        ...(thinking.trim() && !named
          ? { thinking_field: 'reasoning' as const }
          : {}),
        tool_calls,
        // Whose reasoning and signed calls these are: sent back to this connection only
        ...(thinking.trim() || tool_calls.some((call) => call.extra_content)
          ? { thinking_scope: this.thinkingScope }
          : {}),
        ...(cacheReported ? {} : { cache_reported: false }),
        completion: completion(
          'openai',
          finish,
          body.max_completion_tokens ?? body.max_tokens ?? undefined,
          guardedStop,
        ),
        ...(request.enforceBudget ? { request_budget: observe.budget } : {}),
        ...(guardedStop || !finish || finish === 'length'
          ? { truncated: true }
          : {}),
      },
      usage,
      ...(usageReported ? {} : { usageReported: false }),
    };
    observe(
      'end',
      usageReported ? response.usage : undefined,
      response.message.completion,
      response.message.cache_reported !== false,
    );
    if (!finish && !guardedStop)
      throw new MissingFinish(
        response,
        Boolean(content || thinking || calls.size),
      );
    if (finish === 'length' && !content && !calls.size)
      request.notice?.({
        event: 'output_budget_exhausted',
        finish_reason: finish,
      });
    return response;
  }
  /** Encrypted reasoning goes back only to the connection that wrote it, and not after a rejection. */
  private replaysReasoning(message: Message): boolean {
    return (
      Boolean(message.reasoning_items?.length) &&
      // A reasoning item must be followed by what it produced; a stopped,
      // thinking-only turn has nothing after it.
      Boolean(message.content?.trim() || message.tool_calls?.length) &&
      message.thinking_scope === this.thinkingScope &&
      !this.rejectedThinking.has(thinkingIdentity(message))
    );
  }
  /** Plain reasoning text goes back as `reasoning_text` only to the connection that wrote it. */
  private replaysPlainReasoning(
    message: Message,
    { omitted } = this.reasoningRules(),
  ): boolean {
    return (
      this.settings.models[this.model]?.replay_reasoning !== false &&
      !omitted.has('reasoning_text') &&
      Boolean(message.thinking?.trim()) &&
      Boolean(message.content?.trim() || message.tool_calls?.length) &&
      message.thinking_scope === this.thinkingScope &&
      !this.rejectedThinking.has(thinkingIdentity(message))
    );
  }
  private responsesBody(
    request: ModelRequest,
    rules = this.reasoningRules(),
  ): ResponseCreateParamsStreaming {
    const input: ResponseInputItem[] = [];
    const text = (role: 'user' | 'developer', content: string) =>
      input.push({
        type: 'message',
        role,
        content: [{ type: 'input_text', text: content }],
      });
    // The plan route reads top-level instructions after the input, so no step finds them in
    // the cache and each one counts them again. As the first input item the system prompt
    // is part of the prefix every step reads.
    const leading = this.planRoute && Boolean(request.system?.trim());
    if (leading) text('developer', request.system);
    // The result a job's notice becomes part of: the last one sent, until the model or the
    // person says something after it.
    let lastResult: ResponseInputItem.FunctionCallOutput | undefined;
    for (const message of request.messages) {
      if (message.role === 'system') {
        if (message.content.trim()) text('developer', message.content);
      } else if (message.role === 'tool') {
        const output = toolResultText(message);
        lastResult = {
          type: 'function_call_output',
          call_id: message.tool_call_id!,
          // A tool's pictures travel in its own result, as opencode sends them.
          output: message.attachments?.length
            ? responsesContent(output, message.attachments)
            : output,
        };
        input.push(lastResult);
      } else if (message.role === 'assistant') {
        const sent = input.length;
        if (this.replaysReasoning(message))
          for (const item of message.reasoning_items ?? [])
            if (
              isRecord(item) &&
              item.type === 'reasoning' &&
              typeof item.encrypted_content === 'string'
            )
              input.push(item as unknown as ResponseReasoningItem);
        if (input.length === sent && this.replaysPlainReasoning(message, rules))
          input.push({
            type: 'reasoning',
            summary: [],
            content: [{ type: 'reasoning_text', text: message.thinking! }],
          } as unknown as ResponseReasoningItem);
        if (
          rules.filled &&
          input.length === sent &&
          (message.content?.trim() || message.tool_calls?.length)
        )
          input.push({
            type: 'reasoning',
            summary: [],
            content: [{ type: 'reasoning_text', text: NO_REASONING }],
          } as unknown as ResponseReasoningItem);
        // The text and calls are rebuilt from the stored message, so a call the
        // harness rewrote for privacy is sent as it was stored.
        if (message.content?.trim())
          input.push({
            type: 'message',
            role: 'assistant',
            status: 'completed',
            content: [
              { type: 'output_text', text: message.content, annotations: [] },
            ],
            // The model reads its channel back; without it, updates read as answers.
            ...(message.phase ? { phase: message.phase } : {}),
            // Replayed without an item id: the endpoint stored nothing to refer to.
          } as unknown as ResponseInputItem);
        for (const call of message.tool_calls ?? [])
          input.push({
            type: 'function_call',
            call_id: call.id,
            ...(this.planRoute ? { namespace: PLAN_TOOL_NAMESPACE } : {}),
            name: call.name,
            arguments: JSON.stringify(call.args),
          });
        if (input.length > sent) lastResult = undefined;
      } else if (isInternalReminder(message)) {
        const content = commandExecutionModelContent(message);
        if (content.trim()) text('developer', content);
      } else if (lastResult && isResultNotice(message)) {
        const note = commandExecutionModelContent(message);
        if (note.trim())
          lastResult.output =
            typeof lastResult.output === 'string'
              ? `${lastResult.output}\n\n${note}`
              : [...lastResult.output, { type: 'input_text', text: note }];
      } else {
        const content = commandExecutionModelContent(message);
        // An empty prompt says nothing, and strict gateways reject it.
        if (!message.attachments?.length && !content.trim()) continue;
        lastResult = undefined;
        input.push({
          type: 'message',
          role: 'user',
          content: responsesContent(content, message.attachments),
        });
      }
    }
    const body: ResponseCreateParamsStreaming = {
      model: this.model,
      ...(leading ? {} : { instructions: request.system }),
      input,
      stream: true,
      // Circle keeps the conversation; the endpoint keeps nothing, so reasoning
      // comes back encrypted and is replayed from history.
      store: false,
      include: ['reasoning.encrypted_content'],
      // The endpoint caches a prefix by itself, on the machine the request reached. The
      // key sends the conversation's steps to one machine, away from every other
      // conversation that starts with the same prompt.
      ...(request.cacheKey ? { prompt_cache_key: request.cacheKey } : {}),
    };
    const functions = sortTools(request.tools).map((tool) => ({
      type: 'function' as const,
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    }));
    // The plan route takes function tools grouped in a namespace.
    if (functions.length)
      body.tools = this.planRoute
        ? [
            {
              type: 'namespace',
              name: PLAN_TOOL_NAMESPACE,
              description: "Circle's tools for this workspace.",
              tools: functions,
            },
          ]
        : functions;
    const effort = this.effortFor(request);
    if (effort)
      body.reasoning = {
        effort: effort as NonNullable<
          ResponseCreateParamsStreaming['reasoning']
        >['effort'],
        summary: 'auto',
      };
    const output =
      request.maxTokens ??
      (request.enforceBudget ? this.outputBudget : undefined);
    // The plan route refuses an output cap; the answer's end says when it ran long.
    if (output !== undefined && !this.planRoute)
      body.max_output_tokens = output;
    return body;
  }
  private async completeResponses(
    request: ModelRequest,
    retrySend: (failure: unknown) => void,
  ): Promise<ModelResponse> {
    const rules = this.reasoningRules();
    const sentPlain = request.messages.some(
      (message) =>
        message.role === 'assistant' &&
        !message.reasoning_items?.some(
          (item) =>
            isRecord(item) &&
            item.type === 'reasoning' &&
            typeof item.encrypted_content === 'string',
        ) &&
        this.replaysPlainReasoning(message, rules),
    );
    try {
      const response = await this.sendResponses(request, rules);
      if (sentPlain) this.takesReasoning = true;
      return response;
    } catch (error) {
      request.signal.throwIfAborted();
      const replayed = isEncryptedReasoningError(error)
        ? request.messages.filter(
            (message) =>
              message.role === 'assistant' && this.replaysReasoning(message),
          )
        : [];
      if (replayed.length) {
        retrySend(error);
        // The endpoint cannot read this history's reasoning (another account, or an
        // expired key). Send those turns once more without it, as Anthropic's signed
        // thinking is dropped after the same kind of rejection.
        for (const message of replayed)
          this.rejectedThinking.add(thinkingIdentity(message));
        try {
          request.notice?.({ event: 'thinking_signature_retry' });
        } catch {
          /* Display subscribers cannot stop recovery. */
        }
        return this.completeResponses(request, retrySend);
      }
      if (this.asksForReasoning(error, rules.filled)) {
        retrySend(error);
        try {
          request.notice?.({ event: 'thinking_signature_retry' });
        } catch {
          /* Display subscribers cannot stop recovery. */
        }
        return this.completeResponses(request, retrySend);
      }
      const status = httpStatus(error);
      const refusesPlain =
        sentPlain &&
        (status === 400 || status === 422) &&
        !isMissingReasoningError(error) &&
        (/\breasoning_text\b/i.test(String(error)) ||
          isReasoningContentError(error, new Set(['reasoning'])));
      if (refusesPlain) {
        retrySend(error);
        this.omitReasoning.add('reasoning_text');
        try {
          request.notice?.({ event: 'thinking_signature_retry' });
        } catch {
          /* Display subscribers cannot stop recovery. */
        }
        return this.completeResponses(request, retrySend);
      }
      if (sentPlain && !this.takesReasoning && isUnexplainedRefusal(error)) {
        retrySend(error);
        this.omitReasoning.add('reasoning_text');
        try {
          request.notice?.({ event: 'thinking_signature_retry' });
        } catch {
          /* Display subscribers cannot stop recovery. */
        }
        try {
          return await this.completeResponses(request, retrySend);
        } catch {
          request.signal.throwIfAborted();
          this.omitReasoning.delete('reasoning_text');
          throw error;
        }
      }
      throw error;
    }
  }
  /**
   * What keeps a conversation's steps on the machine that cached the step before. OpenAI's
   * plan route goes by these headers, not by the `prompt_cache_key` in the body: without
   * them each step of a conversation reached a machine that had cached nothing of it. The
   * token is the endpoint's own, replayed unchanged within the turn it was given for.
   */
  private affinityHeaders(request: ModelRequest): Record<string, string> {
    const key = request.cacheKey;
    // A header takes visible ASCII only, and the endpoint a request id of 512 characters at
    // most: a conversation named otherwise is still named in the body, as before.
    if (!key || !HEADER_VALUE.test(key)) return {};
    const kept = this.turnRouting.get(key);
    return {
      session_id: key,
      'x-client-request-id': key,
      ...(kept && request.turn !== undefined && kept.turn === request.turn
        ? { [TURN_STATE_HEADER]: kept.state }
        : {}),
    };
  }
  /** Keep the first token an endpoint gives a turn; a new turn drops the one before. */
  private noteTurnRouting(request: ModelRequest, headers: Headers): void {
    const key = request.cacheKey;
    const state = headers.get(TURN_STATE_HEADER);
    if (!key || request.turn === undefined || !state) return;
    if (this.turnRouting.get(key)?.turn === request.turn) return;
    this.turnRouting.delete(key);
    this.turnRouting.set(key, { turn: request.turn, state });
    // A conversation per subagent adds up over a long run; the oldest are over.
    while (this.turnRouting.size > TURN_ROUTING_KEPT)
      this.turnRouting.delete(this.turnRouting.keys().next().value!);
  }
  private async sendResponses(
    request: ModelRequest,
    rules = this.reasoningRules(),
  ): Promise<ModelResponse> {
    const body = this.responsesBody(request, rules);
    this.configureBody(body as unknown as Record<string, unknown>);
    const observe = this.observeRequest(request, {
      system: body.instructions,
      messages: body.input,
      tools: body.tools,
      // The plan route takes no output cap, so the body names none: the request is still
      // measured with the room its caller asked for, not with a whole step's.
      max_tokens: body.max_output_tokens ?? request.maxTokens,
    });
    const { data: stream, response: answered } =
      await this.openai!.responses.create(body, {
        signal: request.signal,
        timeout: this.requestTimeout(request),
        headers: {
          ...this.affinityHeaders(request),
          ...this.conversationHeaders(request),
        },
      }).withResponse();
    this.noteTurnRouting(request, answered.headers);
    const stopStream = () => {
      try {
        stream.controller.abort();
      } catch {
        /* The body is already closed. */
      }
    };
    request.signal.addEventListener('abort', stopStream, { once: true });
    request.progress?.('connected');
    let content = '';
    let thinking = '';
    let finish = '';
    let servedModel = this.model;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const reasoning: Record<string, unknown>[] = [];
    // Which channels the response's messages came on (commentary, final answer).
    const phases = new Set<string>();
    const notePhase = (item: unknown) => {
      const phase = (item as { phase?: unknown }).phase;
      if (phase === 'commentary' || phase === 'final_answer') phases.add(phase);
    };
    // Output items whose text streamed as deltas; an item that arrives whole is read at its end.
    const streamedText = new Set<number>();
    const usage = emptyUsage();
    let usageReported = false;
    let cacheReported = false;
    let guardedStop = false;
    const think = (delta: string) => {
      thinking += delta;
      request.token(delta, true);
    };
    try {
      for await (const event of stream as AsyncIterable<ResponseStreamEvent>) {
        if (request.signal.aborted) break;
        switch (event.type) {
          case 'response.created':
          case 'response.in_progress':
            if (event.response.model) servedModel = event.response.model;
            request.progress?.('keepalive');
            break;
          case 'response.output_text.delta':
            streamedText.add(event.output_index);
            request.progress?.('text');
            content += event.delta;
            request.token(event.delta);
            break;
          case 'response.reasoning_summary_part.added':
            // Summary parts are separate paragraphs.
            if (thinking && !thinking.endsWith('\n\n')) think('\n\n');
            request.progress?.('keepalive');
            break;
          case 'response.reasoning_summary_text.delta':
          case 'response.reasoning_text.delta':
            request.progress?.('keepalive');
            think(event.delta);
            break;
          case 'response.output_item.added':
            if (event.item.type === 'message') notePhase(event.item);
            if (event.item.type === 'function_call')
              calls.set(event.output_index, {
                id: event.item.call_id,
                name: event.item.name,
                args: event.item.arguments ?? '',
              });
            request.progress?.(
              event.item.type === 'function_call' ? 'tool' : 'keepalive',
            );
            break;
          case 'response.function_call_arguments.delta': {
            const call = calls.get(event.output_index) ?? {
              id: '',
              name: '',
              args: '',
            };
            call.args += event.delta;
            calls.set(event.output_index, call);
            request.progress?.('tool');
            break;
          }
          case 'response.output_item.done': {
            const item = event.item;
            if (item.type === 'function_call') {
              const call = calls.get(event.output_index);
              // The finished item is authoritative over the streamed fragments.
              calls.set(event.output_index, {
                id: item.call_id || call?.id || '',
                name: item.name || call?.name || '',
                args:
                  typeof item.arguments === 'string'
                    ? item.arguments
                    : (call?.args ?? ''),
              });
              request.progress?.('tool');
            } else if (item.type === 'reasoning') {
              const kept: Record<string, unknown> = {
                type: 'reasoning',
                id: item.id,
                summary: item.summary ?? [],
              };
              if (typeof item.encrypted_content === 'string')
                kept.encrypted_content = item.encrypted_content;
              reasoning.push(kept);
              request.progress?.('keepalive');
            } else if (item.type === 'message') {
              notePhase(item);
              if (streamedText.has(event.output_index)) {
                request.progress?.('keepalive');
                break;
              }
              const whole = item.content
                .map((part) => (part.type === 'output_text' ? part.text : ''))
                .join('');
              if (whole) {
                request.progress?.('text');
                content += whole;
                request.token(whole);
              }
            } else request.progress?.('keepalive');
            break;
          }
          case 'response.completed':
          case 'response.incomplete': {
            const final = event.response;
            if (final.model) servedModel = final.model;
            finish =
              event.type === 'response.completed'
                ? 'completed'
                : (final.incomplete_details?.reason ?? 'incomplete');
            if (final.usage) {
              usageReported =
                Number.isFinite(final.usage.input_tokens) &&
                Number.isFinite(final.usage.output_tokens);
              usage.input_tokens = final.usage.input_tokens || 0;
              usage.output_tokens = final.usage.output_tokens || 0;
              const written =
                final.usage.input_tokens_details?.cache_write_tokens;
              if (
                typeof written === 'number' &&
                Number.isSafeInteger(written) &&
                written >= 0
              )
                usage.cache_write_tokens = written;
              const cached = final.usage.input_tokens_details?.cached_tokens;
              if (typeof cached === 'number') {
                cacheReported = true;
                usage.cache_read_tokens = cached;
              }
              observe('usage', { ...usage }, undefined, cacheReported);
            }
            request.progress?.('usage');
            break;
          }
          case 'response.failed': {
            const failure = event.response.error;
            throw new OpenAI.APIError(
              undefined,
              failure ?? { message: 'the response failed' },
              failure?.message ?? 'the response failed',
              undefined,
            );
          }
          case 'error':
            throw new OpenAI.APIError(
              undefined,
              { code: event.code, message: event.message, param: event.param },
              event.message,
              undefined,
            );
          default:
            request.progress?.('keepalive');
        }
      }
    } catch (error) {
      if (error instanceof TextRepetitionLoop && error.answered) {
        guardedStop = true;
        request.notice?.({ event: 'repetition_stopped', period: error.period });
      } else throw error;
    } finally {
      request.signal.removeEventListener('abort', stopStream);
      stream.controller.abort();
    }
    request.signal.throwIfAborted();
    const tool_calls = finishedToolCalls([...calls.values()]);
    const ended = completion(
      'responses',
      finish,
      body.max_output_tokens ?? undefined,
      guardedStop,
    );
    if (ended.reason === 'stop' && tool_calls.length)
      ended.reason = 'tool_calls';
    const response: ModelResponse = {
      message: {
        id: randomUUID(),
        role: 'assistant',
        model: servedModel,
        content,
        thinking,
        tool_calls,
        ...(reasoning.length ? { reasoning_items: reasoning } : {}),
        // An answer outranks an update when one response holds both.
        ...(phases.has('final_answer')
          ? { phase: 'final_answer' as const }
          : phases.has('commentary')
            ? { phase: 'commentary' as const }
            : {}),
        thinking_scope: this.thinkingScope,
        ...(cacheReported ? {} : { cache_reported: false }),
        completion: ended,
        ...(request.enforceBudget ? { request_budget: observe.budget } : {}),
        ...(guardedStop || !finish || ended.reason === 'length'
          ? { truncated: true }
          : {}),
      },
      usage,
      ...(usageReported ? {} : { usageReported: false }),
    };
    observe(
      'end',
      usageReported ? response.usage : undefined,
      response.message.completion,
      response.message.cache_reported !== false,
    );
    if (!finish && !guardedStop)
      throw new MissingFinish(
        response,
        Boolean(content || thinking || calls.size),
      );
    if (ended.reason === 'length' && !content && !calls.size)
      request.notice?.({
        event: 'output_budget_exhausted',
        finish_reason: finish,
      });
    return response;
  }
  private async completeAnthropic(
    request: ModelRequest,
    retrySend: (failure: unknown) => void,
  ): Promise<ModelResponse> {
    const projected = this.projectThinking(request);
    const { filled } = this.reasoningRules();
    try {
      return await this.sendAnthropic(projected);
    } catch (error) {
      request.signal.throwIfAborted();
      const signed = isThinkingSignatureError(error)
        ? projected.messages.filter(
            (message) =>
              message.role === 'assistant' &&
              message.provider_content?.some(isThinkingBlock),
          )
        : [];
      if (!signed.length && !this.asksForReasoning(error, filled)) throw error;
      retrySend(error);
      // Legacy/imported histories have no scope. Only an explicit server rejection
      // authorizes dropping their signed blocks, once, from requests to this model.
      // Keep original checkpoints intact, and keep newly generated thinking intact.
      for (const message of signed)
        this.rejectedThinking.add(thinkingIdentity(message));
      try {
        request.notice?.({ event: 'thinking_signature_retry' });
      } catch {
        /* Display subscribers cannot stop recovery. */
      }
      return this.sendAnthropic(this.projectThinking(request));
    }
  }
  private projectThinking(request: ModelRequest): ModelRequest {
    return {
      ...request,
      messages: request.messages.flatMap((message) => {
        if (
          message.role !== 'assistant' ||
          (!(
            this.rejectedThinking.size &&
            this.rejectedThinking.has(thinkingIdentity(message))
          ) &&
            (!message.thinking_scope ||
              message.thinking_scope === this.thinkingScope))
        )
          return [message];
        const blocks = message.provider_content?.filter(
          (block) => !isThinkingBlock(block),
        );
        if (
          blocks?.length === 0 &&
          !message.content &&
          !message.tool_calls?.length
        )
          return [];
        return [
          {
            ...message,
            thinking: undefined,
            provider_content: blocks?.length ? blocks : undefined,
          },
        ];
      }),
    };
  }
  private anthropicBody(
    request: ModelRequest,
  ): MessageCreateParamsNonStreaming {
    const messages: MessageParam[] = [];
    let system = request.system;
    for (const message of request.messages) {
      if (message.role === 'system') {
        if (messages.length)
          throw new Error(
            'Anthropic system messages must precede conversation messages',
          );
        system += '\n\n' + message.content;
        continue;
      }
      let role: 'user' | 'assistant';
      let content: ContentBlockParam[];
      if (message.role === 'tool') {
        role = 'user';
        content = [
          {
            type: 'tool_result',
            tool_use_id: message.tool_call_id!,
            content: message.attachments?.length
              ? anthropicContent(
                  commandExecutionModelContent(message),
                  message.attachments,
                )
              : commandExecutionModelContent(message),
            is_error: message.status === 'error',
          },
        ];
      } else if (message.role === 'assistant') {
        role = 'assistant';
        content = message.provider_content
          ? ([...message.provider_content] as ContentBlockParam[])
          : [
              // Anthropic rejects a text block of only white space.
              ...(message.content?.trim()
                ? [{ type: 'text' as const, text: message.content }]
                : []),
              ...(message.tool_calls ?? []).map((call) => ({
                type: 'tool_use' as const,
                id: call.id,
                name: call.name,
                input: call.args,
              })),
            ];
        if (
          this.fillReasoning &&
          content.length &&
          !content.some(isThinkingBlock)
        )
          content.unshift({
            type: 'thinking',
            thinking: NO_REASONING,
            signature: '',
          });
      } else {
        role = 'user';
        // A reminder of Circle's own goes into the tool result it follows, as on Chat
        // Completions, and so does the notice of a background job. Messages has no role for
        // them, and text beside a result in the user's turn reads as the person's words, to
        // a relay that splits the turn most of all.
        if (isInternalReminder(message) || isResultNotice(message)) {
          const note = commandExecutionModelContent(message);
          const before = messages.at(-1);
          const result =
            before?.role === 'user' && Array.isArray(before.content)
              ? before.content.at(-1)
              : undefined;
          if (note.trim() && result?.type === 'tool_result') {
            result.content =
              typeof result.content === 'string' || result.content === undefined
                ? [result.content, note].filter(Boolean).join('\n\n')
                : [...result.content, { type: 'text', text: note }];
            continue;
          }
        }
        content = anthropicContent(
          commandExecutionModelContent(message),
          message.attachments,
        );
      }
      // A thinking-only partial saved when a turn was stopped, or an empty
      // prompt, has no block to send, and Anthropic rejects an empty message.
      // It stays in history.
      if (!content.length) continue;
      const previous = messages.at(-1);
      if (previous?.role === role && Array.isArray(previous.content))
        previous.content.push(...content);
      else messages.push({ role, content });
    }
    const tools: MessageCreateParamsNonStreaming['tools'] = sortTools(
      request.tools,
    ).map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: { ...tool.parameters, type: 'object' },
    }));
    const body: MessageCreateParamsNonStreaming = {
      model: this.model,
      ...(tools.length ? { tools } : {}),
      system,
      messages,
      max_tokens: request.maxTokens ?? this.outputBudget ?? 32000,
    };
    const effort = this.effortFor(request);
    if (
      request.effort === '' &&
      !effort &&
      this.modelFacts.canDisableThinking !== false
    ) {
      // Messages uses an explicit switch for a side request that asks to skip reasoning.
      body.thinking = { type: 'disabled' };
    } else if (this.modelFacts.thinkingSwitch) {
      body.thinking = { type: 'adaptive' };
    } else if (effort) {
      const profile = modelProfile('anthropic', this.model);
      const claude = isClaude(this.model);
      if (claude && profile && !profile.reasoning_effort_levels?.length) {
        const requested = THINKING_BUDGET[effort] ?? 16000;
        const budget =
          requested >= body.max_tokens
            ? Math.max(1024, Math.floor(body.max_tokens / 2))
            : requested;
        if (budget < body.max_tokens)
          body.thinking = { type: 'enabled', budget_tokens: budget };
      } else {
        if (claude) body.thinking = { type: 'adaptive' };
        body.output_config = {
          effort: (profile?.reasoning_effort_levels?.length
            ? fitEffort(effort, profile.reasoning_effort_levels)
            : effort) as NonNullable<
            MessageCreateParamsNonStreaming['output_config']
          >['effort'],
        };
      }
    }
    if (
      body.thinking &&
      (body.thinking.type === 'adaptive' || body.thinking.type === 'enabled') &&
      supportsThinkingDisplay('anthropic', this.model)
    ) {
      body.thinking.display = 'summarized';
    }
    return body;
  }
  /**
   * Marks the places an Anthropic endpoint may cache up to. It caches nothing unasked,
   * so without them every step pays for the whole conversation again. The end of the system
   * prompt holds the tools too, which are rendered before it, and stays readable when the
   * conversation is compacted or a new one starts in the same folder. One message breakpoint
   * stays where the previous request ended (when its prefix still matches), and one moves to
   * the end of the current conversation. The request's own blocks are marked, never the stored
   * message's.
   */
  private markCache(
    body: MessageCreateParamsNonStreaming,
    cacheKey = '',
  ): boolean {
    const cache = this.cacheBreakpoint();
    if (!cache) return false;
    const isMarkable = (block: ContentBlockParam): boolean =>
      ['text', 'image', 'document', 'tool_use', 'tool_result'].includes(
        block.type,
      ) &&
      (block.type !== 'text' || Boolean(block.text.trim()));
    const findLast = (): { at: number; index: number } | undefined => {
      for (let at = body.messages.length - 1; at >= 0; at--) {
        const content = body.messages[at]!.content;
        if (!Array.isArray(content)) continue;
        for (let index = content.length - 1; index >= 0; index--) {
          if (isMarkable(content[index]!)) return { at, index };
        }
      }
      return undefined;
    };
    const hashAt = (at: number, index: number): string => {
      const content = body.messages[at]!.content as ContentBlockParam[];
      return createHash('sha256')
        .update(
          JSON.stringify(
            {
              tools: body.tools,
              system: body.system,
              messages: [
                ...body.messages.slice(0, at),
                { ...body.messages[at]!, content: content.slice(0, index + 1) },
              ],
            },
            (key, value) => (key === 'cache_control' ? undefined : value),
          ),
        )
        .digest('hex');
    };
    // Hash before mutating body.system or any message block with cache_control.
    const current = findLast();
    const currentHash = current ? hashAt(current.at, current.index) : undefined;
    const entry = this.lastCacheEnd.get(cacheKey);
    const sameAsLatest =
      current !== undefined &&
      currentHash !== undefined &&
      entry !== undefined &&
      entry.latest.at === current.at &&
      entry.latest.index === current.index &&
      entry.latest.hash === currentHash;
    const candidate = sameAsLatest ? entry.previous : entry?.latest;
    let previous: { at: number; index: number; hash: string } | undefined;
    if (
      current &&
      candidate &&
      candidate.at < body.messages.length &&
      !(candidate.at === current.at && candidate.index === current.index)
    ) {
      const content = body.messages[candidate.at]!.content;
      if (
        Array.isArray(content) &&
        candidate.index < content.length &&
        isMarkable(content[candidate.index]!) &&
        hashAt(candidate.at, candidate.index) === candidate.hash
      )
        previous = candidate;
    }
    let marked = false;
    if (typeof body.system === 'string' && body.system.trim()) {
      body.system = [{ type: 'text', text: body.system, cache_control: cache }];
      marked = true;
    }
    if (!current || currentHash === undefined) return marked;
    if (previous) {
      const content = body.messages[previous.at]!
        .content as ContentBlockParam[];
      content[previous.index] = {
        ...content[previous.index]!,
        cache_control: cache,
      } as ContentBlockParam;
    }
    const content = body.messages[current.at]!.content as ContentBlockParam[];
    content[current.index] = {
      ...content[current.index]!,
      cache_control: cache,
    } as ContentBlockParam;
    this.lastCacheEnd.delete(cacheKey);
    this.lastCacheEnd.set(cacheKey, {
      ...(previous ? { previous } : {}),
      latest: { at: current.at, index: current.index, hash: currentHash },
    });
    while (this.lastCacheEnd.size > TURN_ROUTING_KEPT)
      this.lastCacheEnd.delete(this.lastCacheEnd.keys().next().value!);
    return true;
  }
  private async sendAnthropic(request: ModelRequest): Promise<ModelResponse> {
    const body = this.anthropicBody(request);
    const cached = this.markCache(
      body,
      request.cacheKey ?? request.conversation,
    );
    this.configureBody(body as unknown as Record<string, unknown>);
    // Breakpoints sit on blocks, not at the top of the body where the sent fields are read.
    if (cached) this.sentParameters.getStore()?.add('cache_control');
    const observe = this.observeRequest(request, body);
    // Consume the SDK's raw stream so tool JSON cannot throw inside its message
    // accumulator before later usage and stop events have been read.
    const stream = await this.anthropic!.messages.create(
      { ...body, stream: true },
      {
        signal: request.signal,
        timeout: this.requestTimeout(request),
        headers: this.conversationHeaders(request),
      },
    );
    const stopStream = () => {
      try {
        stream.controller.abort();
      } catch {
        /* The body is already closed. */
      }
    };
    request.signal.addEventListener('abort', stopStream, { once: true });
    request.progress?.('connected');
    let snapshot: Anthropic.Message | undefined;
    let outputUsageReported = false;
    const reportsCache = (usage: Anthropic.Usage) =>
      typeof usage.cache_read_input_tokens === 'number' ||
      typeof usage.cache_creation_input_tokens === 'number';
    const inputParts = new Map<number, string>();
    let messageStopped = false;
    let guardedStop = false;
    try {
      for await (const event of stream) {
        if (request.signal.aborted) break;
        if (event.type === 'message_start') {
          snapshot = structuredClone(event.message);
          observe(
            'usage',
            {
              input_tokens:
                (snapshot.usage.input_tokens ?? 0) +
                (snapshot.usage.cache_read_input_tokens ?? 0) +
                (snapshot.usage.cache_creation_input_tokens ?? 0),
              output_tokens: snapshot.usage.output_tokens ?? 0,
              cache_read_tokens: snapshot.usage.cache_read_input_tokens ?? 0,
            },
            undefined,
            reportsCache(snapshot.usage),
          );
          for (const block of snapshot.content) {
            if (block.type === 'text' && block.text) request.token(block.text);
            else if (block.type === 'thinking' && block.thinking)
              request.token(block.thinking, true);
          }
        } else if (!snapshot) {
          throw new Error('Anthropic stream event preceded message_start');
        } else if (event.type === 'message_delta') {
          outputUsageReported ||= Number.isFinite(event.usage.output_tokens);
          Object.assign(snapshot, event.delta);
          // Usage events are cumulative, including cache categories when present.
          // Null means omitted, not zero; preserve known counters as the SDK does.
          Object.assign(
            snapshot.usage,
            Object.fromEntries(
              Object.entries(event.usage).filter(([, value]) => value != null),
            ),
          );
          observe(
            'usage',
            {
              input_tokens:
                snapshot.usage.input_tokens +
                (snapshot.usage.cache_read_input_tokens ?? 0) +
                (snapshot.usage.cache_creation_input_tokens ?? 0),
              output_tokens: snapshot.usage.output_tokens,
              cache_read_tokens: snapshot.usage.cache_read_input_tokens ?? 0,
              ...(snapshot.usage.cache_creation_input_tokens
                ? {
                    cache_write_tokens:
                      snapshot.usage.cache_creation_input_tokens,
                  }
                : {}),
            },
            snapshot.stop_reason
              ? completion('anthropic', snapshot.stop_reason, body.max_tokens)
              : undefined,
            reportsCache(snapshot.usage),
          );
        } else if (event.type === 'content_block_start') {
          const block = structuredClone(event.content_block);
          snapshot.content[event.index] = block;
          if (block.type === 'text' && block.text) request.token(block.text);
          else if (block.type === 'thinking' && block.thinking)
            request.token(block.thinking, true);
        } else if (event.type === 'content_block_delta') {
          const block = snapshot.content[event.index];
          const delta = event.delta;
          if (block?.type === 'text' && delta.type === 'text_delta')
            block.text += delta.text;
          else if (block?.type === 'text' && delta.type === 'citations_delta')
            block.citations = [...(block.citations ?? []), delta.citation];
          else if (
            block?.type === 'thinking' &&
            delta.type === 'thinking_delta'
          )
            block.thinking += delta.thinking;
          else if (
            block?.type === 'thinking' &&
            delta.type === 'signature_delta'
          )
            block.signature = delta.signature;
        }
        if (event.type === 'message_stop') messageStopped = true;
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'input_json_delta'
        ) {
          inputParts.set(
            event.index,
            (inputParts.get(event.index) ?? '') + event.delta.partial_json,
          );
        }
        if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'text_delta'
        )
          request.token(event.delta.text);
        else if (
          event.type === 'content_block_delta' &&
          event.delta.type === 'thinking_delta'
        )
          request.token(event.delta.thinking, true);
        else
          // A tool call's arguments are content as they stream, and keep the stream alive
          request.progress?.(
            (event.type === 'content_block_start' &&
              event.content_block.type === 'tool_use') ||
              (event.type === 'content_block_delta' &&
                event.delta.type === 'input_json_delta')
              ? 'tool'
              : event.type === 'message_start' || event.type === 'message_delta'
                ? 'usage'
                : 'keepalive',
          );
      }
    } catch (error) {
      if (error instanceof TextRepetitionLoop && error.answered && snapshot) {
        guardedStop = true;
        request.notice?.({ event: 'repetition_stopped', period: error.period });
      } else throw error;
    } finally {
      request.signal.removeEventListener('abort', stopStream);
      stream.controller.abort();
    }
    request.signal.throwIfAborted();
    if (!snapshot)
      throw new MissingFinish(
        {
          message: {
            id: randomUUID(),
            role: 'assistant',
            model: this.model,
            content: '',
            truncated: true,
            completion: completion('anthropic', null, body.max_tokens),
          },
          usage: emptyUsage(),
        },
        false,
      );
    const final = snapshot;
    const missingFinish = !final.stop_reason || !messageStopped;
    const tool_calls: ToolCall[] = [];
    let content = '';
    let thinking = '';
    for (const [index, block] of final.content.entries()) {
      if (block.type === 'text') content += block.text;
      else if (block.type === 'thinking') thinking += block.thinking;
      else if (block.type === 'server_tool_use' && inputParts.has(index)) {
        block.input = parseToolInput(inputParts.get(index)!);
      } else if (block.type === 'tool_use') {
        const raw = inputParts.get(index);
        const originalInput = block.input;
        let args = raw === undefined ? originalInput : parseToolInput(raw);
        if (typeof args === 'string') args = parseToolInput(args);
        // Raw fragments remain on the call as evidence. Keep the replayable
        // provider block valid even when those fragments are unfinished JSON.
        block.input = isRecord(args) ? args : {};
        tool_calls.push({
          id: block.id,
          name: block.name,
          args: isRecord(args) ? args : {},
          ...(!isRecord(args)
            ? {
                raw_args: raw ?? JSON.stringify(originalInput),
                argument_error:
                  'tool arguments must be a JSON object; repair the call before retrying',
              }
            : {}),
        });
      }
    }
    const response: ModelResponse = {
      message: {
        id: randomUUID(),
        role: 'assistant',
        model: final.model,
        content,
        thinking,
        tool_calls,
        provider_content: final.content,
        ...(reportsCache(final.usage) ? {} : { cache_reported: false }),
        completion: {
          ...completion(
            'anthropic',
            final.stop_reason,
            body.max_tokens,
            guardedStop,
          ),
          ...(missingFinish && !guardedStop
            ? { reason: 'missing' as const }
            : {}),
        },
        thinking_scope: this.thinkingScope,
        ...(request.enforceBudget ? { request_budget: observe.budget } : {}),
        ...(guardedStop ||
        missingFinish ||
        final.stop_reason === 'max_tokens' ||
        final.stop_reason === 'model_context_window_exceeded'
          ? { truncated: true }
          : {}),
      },
      usage: {
        input_tokens:
          (final.usage.input_tokens ?? 0) +
          (final.usage.cache_read_input_tokens ?? 0) +
          (final.usage.cache_creation_input_tokens ?? 0),
        output_tokens: final.usage.output_tokens ?? 0,
        cache_read_tokens: final.usage.cache_read_input_tokens ?? 0,
        ...(final.usage.cache_creation_input_tokens
          ? { cache_write_tokens: final.usage.cache_creation_input_tokens }
          : {}),
        ...(final.usage.cache_creation?.ephemeral_1h_input_tokens
          ? {
              cache_write_1h_tokens:
                final.usage.cache_creation.ephemeral_1h_input_tokens,
            }
          : {}),
      },
      ...(!outputUsageReported || !Number.isFinite(final.usage.input_tokens)
        ? { usageReported: false }
        : {}),
    };
    observe(
      'end',
      response.usageReported === false ? undefined : response.usage,
      response.message.completion,
      response.message.cache_reported !== false,
    );
    if (missingFinish && !guardedStop)
      throw new MissingFinish(
        response,
        Boolean(content || thinking || tool_calls.length),
      );
    if (final.stop_reason === 'max_tokens' && !content && !tool_calls.length)
      request.notice?.({
        event: 'output_budget_exhausted',
        finish_reason: final.stop_reason,
      });
    return response;
  }
}

/** The header a Responses endpoint gives a turn's sticky-routing token in, and takes it back in. */
const TURN_STATE_HEADER = 'x-codex-turn-state';
/** How many conversations' tokens a connection keeps. */
const TURN_ROUTING_KEPT = 64;
/** What a conversation's name has to be for the headers that route by it to carry it. */
const HEADER_VALUE = /^[\x21-\x7e]{1,512}$/;
/** The namespace a ChatGPT plan request groups Circle's function tools in. */
const PLAN_TOOL_NAMESPACE = 'circle';
/**
 * Fetch for the ChatGPT plan route: request bodies go zstd-compressed, which the route
 * decodes, so a long conversation with its encrypted reasoning stays under the route's
 * limit for plain bodies.
 */
const compressedFetch: typeof fetch = (input, init) => {
  if (typeof init?.body !== 'string') return fetch(input, init);
  const headers = new Headers(init.headers);
  headers.set('Content-Encoding', 'zstd');
  return fetch(input, {
    ...init,
    headers,
    body: zstdCompressSync(Buffer.from(init.body)),
  });
};
type StreamedCall = {
  id: string;
  name: string;
  args: string;
  extra?: Record<string, unknown>;
};
/** In a stream without `index`: a new id, or a name or arguments after a whole call. */
function startsCall(
  part: { id?: string; function?: { name?: string; arguments?: string } },
  last: StreamedCall,
): boolean {
  const whole = Boolean(last.name) && isRecord(parsedJson(last.args));
  if (part.id) return last.id ? part.id !== last.id : whole;
  if (part.function?.name) return Boolean(last.name);
  return Boolean(part.function?.arguments) && whole;
}
function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
/** A later part of a call adds to its `extra_content`; it never takes a signature away. */
function mergedExtra(
  into: Record<string, unknown> | undefined,
  extra: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...into };
  for (const [key, value] of Object.entries(extra)) {
    const before = merged[key];
    merged[key] =
      isRecord(before) && isRecord(value) ? mergedExtra(before, value) : value;
  }
  return merged;
}
/** Streamed function calls as Circle stores them; a broken one keeps its raw text as evidence. */
function finishedToolCalls(calls: StreamedCall[]): ToolCall[] {
  return calls.map((call) => {
    const incomplete = !call.id || !call.name;
    let args = parseToolInput(call.args || '{}');
    if (typeof args === 'string') args = parseToolInput(args);
    return {
      id: call.id || randomUUID(),
      name: call.name || 'incomplete_tool_call',
      args: isRecord(args) ? args : {},
      ...(call.extra ? { extra_content: call.extra } : {}),
      ...(incomplete || !isRecord(args)
        ? {
            raw_args: call.args,
            argument_error: incomplete
              ? 'incomplete tool call; repair the call before retrying'
              : 'tool arguments must be a JSON object; repair the call before retrying',
          }
        : {}),
    };
  });
}

function isThinkingBlock(block: unknown): boolean {
  return (
    isRecord(block) &&
    ['thinking', 'redacted_thinking'].includes(String(block.type))
  );
}

/** Imported sessions can reuse ids; rejection belongs to this exact signed payload. */
function thinkingIdentity(message: Message): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        message.id,
        message.provider_content?.filter(isThinkingBlock),
        message.reasoning_items,
      ]),
    )
    .digest('hex');
}

import { safeKnowledgeCall } from './knowledge/tools.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { orderModeToolResults } from './tool_history.js';
import { leaveOutRepetition } from './text_repetition.js';
import type {
  ChatModel,
  Message,
  ModelRequest,
  ModelResponse,
  Tool,
  ToolCall,
  Usage,
  MediaAttachment,
  CommandResult,
  ToolContext,
  ToolModelCall,
} from './types.js';
import {
  emptyUsage,
  addUsage,
  sortTools,
  UNSIGNED_GEMINI_CALL,
} from './types.js';
import { EventBus } from './events.js';
import { ApprovalPolicy, wildcard, type ApprovalMode } from './approvals.js';
import { CheckpointStore, type Session } from './checkpoint_store.js';
import { attachPrompt } from './mentions.js';
import { prepareToolCall, RecoverableToolError } from './tool_call_compat.js';
import { CommandFailure } from './jobs.js';
import { escapeReminder } from './reminder_tag.js';
import type { CallIdentity } from './sandbox.js';
import { isRecord } from './settings.js';
import {
  expandVariables,
  redactSecrets,
  secretRedactor,
  secretsNamedOutside,
  written,
  type Redactor,
  type ScreenRows,
} from './secrets.js';
import {
  errorCodes,
  httpStatus,
  isTimeoutFailure,
  markModelFailure,
} from './model_guard.js';
import { isNetworkFailure, networkErrorReason } from './net.js';
import {
  occupiedSessionMessage,
  SessionOccupiedError,
} from './session_lock.js';
import { validateAttachments } from './media.js';
import { readPrompt } from './system_prompt.js';
import {
  PromptHeldByHook,
  type AutomaticTurn,
  type TurnFacts,
} from './session_automation.js';
import { OutdatedAnswer, type SideQuestion } from './automation_review.js';
import {
  acceptGeneratedTitle,
  fallbackTitle,
  friendlyTitleFailure,
  TITLE_MAX_TOKENS,
  titleConversation,
  titleRetrySystem,
  titleSkipReason,
  titleSource,
} from './session_title.js';
import { tokenLen } from './middleware/tool_result_prune.js';
import {
  commandExecutionReceipt,
  type CommandExecution,
} from './command_process.js';
import {
  completionFailure,
  isContextLimitError,
  ModelCompletionFailure,
} from './model_completion.js';
import { BudgetExceeded, requestBudget } from './request_budget.js';
import {
  activeHookSummary,
  canonicalJson,
  hookDeniedMessage,
  hookFileLabel,
  hookNoticeText,
  hookPermissionMode,
  hookToolPaths,
  redactHookInput,
  stopHookCap,
  HOOK_ASKED_LINE,
  HOOK_CHANGED_LINE,
  HOOK_OUTPUT_LINE,
  type HookBatch,
  type HookDefinition,
  type HookEvent,
  type HookNotice,
  type HookRunner,
} from './hooks.js';
import type {
  InputPayload,
  StoredInput,
  ResolveInputsRequest,
  ResolveInputsResult,
} from './input_outbox.js';
import type { SkillScopes } from './skill_tools.js';
type InputPresentation = Omit<InputPayload, 'text'>;
const inputPresentation = ({
  text: _text,
  ...presentation
}: InputPayload): InputPresentation => presentation;
class InputPresentations extends Map<string, InputPresentation> {
  constructor(
    private readonly save: (
      text: string,
      presentation: InputPresentation,
    ) => void,
  ) {
    super();
  }
  override set(text: string, presentation: InputPresentation): this {
    this.save(text, presentation);
    return super.set(text, presentation);
  }
}
function titleTrace(message: string): void {
  if (!process.env.CIRCLE_DEBUG) return;
  console.error(`[circle] title: ${message}`);
}
export type ApprovalDecision =
  | 'approve'
  | 'reject'
  | 'always'
  | 'prefix'
  // a rejection with the user's reason, which the model reads in the tool result
  | { decision: 'reject'; message: string };
export interface HarnessOptions {
  /** The child's silence clock runs only during model sends. */
  modelActivity?: (kind: 'start' | 'output' | 'end') => void;
  /**
   * Set in a subagent (#550, #551): the conversation's session and this agent's type. Hooks, MCP servers and
   * child processes are told the conversation's session, with this harness's own as the agent's.
   */
  agent?: { sessionId: string; type: string };
  /**
   * A subagent's own thinking depth, sent with each of its requests in place of the model's. Unset, the model's
   * depth applies, as for the conversation.
   */
  effort?: string;
  /** A subagent's hooks from its definition: they run for its own calls and its stop, beside the configured ones. */
  agentHooks?: HookDefinition[];
  /** A subagent's approval mode, read for each call. Unset, the session's mode decides. */
  approvalMode?: () => ApprovalMode;
  /** True while a call that would ask is refused instead (a subagent's `dontAsk`). */
  dontAsk?: () => boolean;
  /**
   * A subagent's limit on model requests over its life. Once they are spent, a run ends with what it has, and
   * `stoppedAtTurnLimit` says so.
   */
  maxTurns?: number;
  /** The tool that hands the result back: what this agent says does not reach its caller. */
  resultTool?: string;
  /** Trusted host lookup, never model-supplied execution metadata or authority. */
  commandExecution?: {
    epoch: string;
    forCall: (
      sessionId: string,
      callId: string,
    ) => CommandExecution | undefined;
  };
  /** The variables, read for each call: %NAME% in arguments becomes the value. */
  variables?: () => Record<string, string>;
  /** The saved secrets, read for each call: variables whose values the model never sees. */
  secrets?: () => Record<string, string>;
  /**
   * Set by the bot host (circle remote-bot): a call that would put a saved secret's value into anything but what a device console
   * types (a command, a script's arguments or standard input, a tool's arguments, a console tool's other arguments) always asks a
   * person, in every approval mode and each time, and no rule, setting, hook or earlier answer answers for it. What a device console
   * types is not asked about here: the tool answers for the device. Unset, as in a person's own Circle, a secret goes in wherever a
   * tool names one.
   */
  askBeforeSecrets?: boolean;
  /**
   * Hides secrets' values in text the model reads, given the values a call used. One shared
   * with the runtime's background jobs knows every value a secret had.
   */
  redact?: Redactor;
  model: ChatModel;
  tools: Tool[];
  store: CheckpointStore;
  session: Session;
  policy: ApprovalPolicy;
  system: string;
  bus?: EventBus;
  approve?: (call: ToolCall, signal: AbortSignal) => Promise<ApprovalDecision>;
  maxSteps?: number;
  headless?: boolean;
  beforeRun?: (signal: AbortSignal) => Promise<void>;
  /** Called for each turn, including queued follow-ups, before consuming its message. */
  beforeTurn?: (prompt: string | undefined) => void;
  beforeStep?: () => void;
  backgroundCommand?: () => boolean;
  userInput?: () => void;
  sessionCrons?: () => unknown[];
  /**
   * Whether the turn ends after the reply it has, because what it works for is out of budget: its
   * calls are not run, and `ask`, when it is given, is the last request the turn makes. `reports`:
   * the reply calls nothing, or only the tool that hands a result to the caller.
   */
  stopAutomatic?: (reports?: boolean) => { ask?: string } | undefined;
  /** Makes room in the conversation: a question beside the turns was too long for the model. */
  makeRoom?: (signal: AbortSignal) => Promise<unknown>;
  priceUsage?: (
    model: string,
    usage: Usage,
  ) => import('./pricing.js').PriceReceipt;
  webSearch?: (
    model: ChatModel,
    query: string,
    numResults: number,
    context: ToolContext,
  ) => Promise<string>;
  /**
   * Describes image files with the run's configured side vision model, for tools whose
   * pictures the model in use cannot read; undefined when none is configured.
   */
  vision?: (
    paths: string[],
    question: string,
    context: ToolContext,
  ) => Promise<{ model: string; text: string }>;
  /** Writes a picture the model cannot read under the run's project data, returning its path. */
  saveImageAttachment?: (item: MediaAttachment) => string;
  toolBoundary?: (
    tool: Tool,
    args: Record<string, unknown>,
    context: import('./types.js').ToolContext,
  ) => Promise<string>;
  /** Optional trusted-host scheduling, after approval and before the prepared action runs. */
  executeTool?: (
    tool: Tool,
    args: Record<string, unknown>,
    context: ToolContext,
    run: () => Promise<string>,
  ) => Promise<string>;
  /** `newTurn` while nothing of the turn's prompt is answered yet. */
  prepareMessages?: (
    signal: AbortSignal,
    newTurn: boolean,
  ) => Promise<Message[]>;
  approvalSessionId?: string;
  parentPlanMode?: () => boolean;
  /**
   * What the conversation is given for the files a tool call of its own worked on: a message
   * that goes in after the results of the call's batch, or nothing. `queued` are the messages
   * of that kind the batch has not saved yet. A failure to find one changes nothing of the call.
   */
  instructions?: (touch: {
    sessionId: string;
    tool: string;
    args: Record<string, unknown>;
    queued: Message[];
  }) => Message | undefined;
  /** A call that writes only this conversation's plan file: plan mode lets it run, and
   * it never asks. */
  planFileMutation?: (call: ToolCall) => boolean;
  /**
   * Whether a call only writes a memory of the model's own (auto_memory.ts): it is not asked
   * about, as the plan file is not. Unlike the plan file it is still refused in read-only
   * mode, where nothing is written but the plan.
   */
  memoryFileMutation?: (call: ToolCall) => boolean;
  /** What plan mode tells the model, with the path of its plan file. Without it, a
   * read-only harness, such as a subagent's, may change nothing. */
  planPrompt?: () => string;
  /**
   * Leave a sentence untitled until its generated title arrives or fails, instead
   * of saving the short title first. The desktop shows it as a new session.
   */
  holdTitle?: boolean;
  /** Read stored history without taking the lease or repairing it. */
  inspect?: boolean;
  /** The turn and its queued follow-ups have finished, whether or not they succeeded. */
  settled?: () => void;
  /**
   * Deterministic hooks for this session. Absent in tests that do not set
   * them. Subagents share the runner but do not start or stop the session.
   */
  hooks?: HookRunner;
  /**
   * A PNG of the page this session's browser shows, for an after_tool hook that asks for one; undefined when there is
   * no page. It must not start a browser.
   */
  hookScreenshot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<Buffer | undefined>;
  /** False for a subagent: tool hooks still run, session start and stop do not. */
  sessionHooks?: boolean;
  sessionSource?: 'startup' | 'resume' | 'clear';
  backgroundTasks?: () => Record<string, unknown>[];
  skills?: Pick<SkillScopes, 'message' | 'withheld' | 'allows'>;
  /** Run-scoped grants (e.g. one-shot approved workflow commands/tools), still subject to deny/ask rules. */
  extraAllowed?: (tool: string, args: Record<string, unknown>) => boolean;
  /** Workflow-level W3C trace id forwarded to commands and MCP calls run under this harness. */
  traceId?: string;
  /** Workflow execution id forwarded as circle-workflow-execution-id and _meta.workflow_execution_id. */
  workflowExecutionId?: string;
  /** Workflow step id forwarded as circle-step-id and _meta.step_id when this harness runs a workflow step. */
  stepId?: string;
}
/** A message that waits for the model, as the input box showed it. */
export interface QueuedMessage {
  message: string;
  display: string;
  pastes?: Record<string, string>;
  attachments?: MediaAttachment[];
}
/**
 * A step the harness rewrote no longer matches the thought signed with it, and that thought
 * can hold what the rewrite took out. Gemini signs a step on its first call and refuses the
 * step unsigned, so a signed call gets the value Google documents for a call its API did not write.
 */
function unsignedCall(call: ToolCall, original: ToolCall): ToolCall {
  const { extra_content: _thought, ...rest } = call;
  const google = original.extra_content?.google;
  return isRecord(google) && typeof google.thought_signature === 'string'
    ? {
        ...rest,
        extra_content: { google: { thought_signature: UNSIGNED_GEMINI_CALL } },
      }
    : rest;
}
/** A hook asked about this call: the card shows what it wrote for the person, the model reads its reason. */
function hookAsked(call: ToolCall, batch: HookBatch): ToolCall {
  return {
    ...call,
    ...(batch.reason ? { hook_reason: batch.reason } : {}),
    ...(batch.userMessage ? { hook_message: batch.userMessage } : {}),
  };
}
/**
 * The rewrite, with every part the hooks handed back as they were shown taken from the call as the model sent it.
 * The hooks see each secret's value as its name: a part they did not change keeps the value, also for a tool that
 * would take the name as written.
 */
function keepUnchanged(
  rewrite: unknown,
  shown: unknown,
  sent: unknown,
): unknown {
  if (canonicalJson(rewrite) === canonicalJson(shown)) return sent;
  if (Array.isArray(rewrite) && Array.isArray(shown) && Array.isArray(sent))
    return rewrite.map((item, index) =>
      index < shown.length && index < sent.length
        ? keepUnchanged(item, shown[index], sent[index])
        : item,
    );
  if (isRecord(rewrite) && isRecord(shown) && isRecord(sent))
    return Object.fromEntries(
      Object.entries(rewrite).map(([key, item]) => [
        key,
        Object.hasOwn(shown, key) && Object.hasOwn(sent, key)
          ? keepUnchanged(item, shown[key], sent[key])
          : item,
      ]),
    );
  return rewrite;
}
/** The arguments a before_tool rewrite changed, added or took out. Both sides have secrets as `%NAME%`. */
function changedArguments(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]),
  );
}
/** What a rewrite changed, for the model, so its next call can be written that way. */
function hookChangedLine(
  by: string,
  changed: string[],
  after: Record<string, unknown>,
  shown: (text: string) => string,
): string {
  const lines = changed.map((key) => {
    if (!Object.hasOwn(after, key)) return `${key} removed`;
    const value = shown(JSON.stringify(after[key]) ?? '');
    return `${key} = ${value}`;
  });
  return `${HOOK_CHANGED_LINE} (${by}):\n${lines.join('\n')}`;
}
/** Facts a tool read from the values a call runs with, as the person and the hooks see them. */
function namedSecrets(
  facts: Record<string, unknown>,
  secrets: Record<string, string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(facts).map(([name, value]) => [
      name,
      typeof value === 'string' ? redactSecrets(value, secrets) : value,
    ]),
  );
}

/** What the model reads after a response of its own was stopped for repeating itself. */
export const REPETITION_CONTINUE =
  '<system-reminder data-source="repetition-guard">\n' +
  'Your previous response was stopped because it began repeating the same text. The repeated part was not kept and is not part of this conversation. Do not restate it. Continue from the conversation above with the next concrete step, or say what blocks you.\n' +
  '</system-reminder>';

/** How many responses in a row a subagent can have cut at the output limit and still go on. */
const CUT_RESPONSES = 3;

/** What a subagent reads after a response of its own was cut at the output limit. */
function outputLimitContinue(
  response: Message,
  cap: number | undefined,
  resultTool: boolean,
): string {
  const limit = `the output limit${cap ? ` of ${cap} tokens` : ''}`;
  const calls = Boolean(response.tool_calls?.length);
  const said =
    calls || response.content.trim()
      ? `Your previous response was cut off at ${limit}. ` +
        // Text alone can have been the report that the caller waits for
        (calls || resultTool
          ? ''
          : 'Only your last response goes back to the one who started you. ') +
        'Go on from there'
      : // Most requests leave such a response out: the model may not find it above
        `Your previous response reached ${limit} while still thinking: it has no text and no tool call. Go on with the task`;
  return (
    '<system-reminder data-source="output-limit">\n' +
    `${said}, with less in each response.\n` +
    '</system-reminder>'
  );
}
function turnsLeftToRemind(maxTurns: number): number {
  return maxTurns < 10 ? 0 : Math.min(20, Math.floor(maxTurns / 5));
}

export class Harness {
  private hooksAnnounced = false;
  /** Whether this conversation's hooks have started: its SessionStart ran, or would have. */
  get hooksStarted(): boolean {
    return this.hooksAnnounced;
  }
  /** How many times in a row Stop hooks sent this turn back to work; a tool call starts the count again. */
  private stopContinuations = 0;
  /** A Stop hook has sent this turn back to work: the next Stop hooks are told so. */
  private stopHookActive = false;
  /** A hook said `continue: false`: the turn ends once the calls under way are done. */
  private hookStop: string | undefined;
  private hookNotes: Message[] = [];
  private promptFileAllowed(path: string): boolean {
    const name = path.replaceAll('\\', '/').split('/').at(-1)!;
    return !this.options.policy.credentialFiles.some((pattern) =>
      wildcard(pattern, name),
    );
  }
  readonly bus: EventBus;
  readonly sessionId: string;
  tools: Tool[];
  model: ChatModel;
  system: string;
  planMode = false;
  private controller?: AbortController;
  // The step under way: `steerNow` stops it without ending the turn.
  private step?: AbortController;
  private inputs: StoredInput[] = [];
  // The selected prefix is released once its model request starts.
  private forcedThrough?: number;
  private promotedStep?: AbortController;
  private readonly inputEpoch = randomUUID();
  private queueVersion = 0;
  /** How the input box showed a prompt the model reads in full: long pastes stay folded on screen. */
  readonly shown = new InputPresentations((text, presentation) =>
    this.savePresentation(text, presentation),
  );
  private active?: Promise<{ answer: string; usage: Usage }>;
  private facts: TurnFacts & { hookStop?: string } = {};
  /** What started the turn under way, the person's last message it read, and what a hook said that ends it. */
  get turnFacts(): Readonly<TurnFacts & { hookStop?: string }> {
    return this.facts;
  }
  private preserveTurnOnCancel = false;
  /** Text of the model call in flight, kept when the user stops it before the reply is stored. */
  private streamed = '';
  private streamedThinking = '';
  /** When this step's thinking started, and how long it ran before the answer text. */
  private thinkingAt?: number;
  private thinkingSeconds?: number;
  /** Secrets' values hidden as %NAME% in text the model reads. */
  readonly redact: Redactor;
  constructor(readonly options: HarnessOptions) {
    this.redact =
      options.redact ??
      secretRedactor(
        () => options.secrets?.() ?? {},
        () => options.variables?.() ?? {},
      );
    this.sessionId = options.session.id;
    this.bus = options.bus ?? new EventBus(this.sessionId);
    this.tools = options.tools;
    this.model = options.model;
    this.system = options.system;
    if (!options.inspect) {
      options.store.repairInterrupted(this.sessionId);
      options.store.inputs.recover(this.sessionId, this.inputEpoch);
    }
  }
  get busy(): boolean {
    return Boolean(this.active);
  }
  /**
   * What every request of this conversation carries besides its messages: the system prompt
   * as the mode has it, the tools offered now and the thinking depth it was started with. A
   * request made of this and the same messages starts as the last step's did, which is what
   * an endpoint's cache goes by.
   */
  requestFrame(): { system: string; tools: Tool[]; effort?: string } {
    return {
      system:
        this.system +
        (this.readOnly
          ? this.options.planPrompt
            ? '\n\n' + this.options.planPrompt()
            : '\nRead-only mode: inspect and plan; do not change files or run commands.'
          : ''),
      tools: this.offered(),
      ...(this.options.effort ? { effort: this.options.effort } : {}),
    };
  }
  private offered(): Tool[] {
    const withheld = this.options.skills?.withheld(this.sessionId);
    return sortTools(
      withheld
        ? this.tools.filter((tool) => !withheld.has(tool.name))
        : this.tools,
    );
  }
  get pendingMessageCount(): number {
    return this.inputs.length;
  }
  /** Native queue editors freeze this with the row to reject same-text ABA races. */
  get queuedVersion(): number {
    return this.queueVersion;
  }
  get messages(): Message[] {
    return this.options.store.messages(this.sessionId);
  }
  /** Read-only now: its own plan mode, or the one it follows. */
  get readOnly(): boolean {
    return this.planMode || this.options.parentPlanMode?.() === true;
  }
  /**
   * Whether read-only mode refuses this call: anything but a read, except a write of this conversation's plan
   * file and a workflow, which asks first and whose agents work in read-only mode too.
   */
  private readOnlyRefuses(call: ToolCall, effect: Tool['effect']): boolean {
    return (
      this.readOnly &&
      effect !== 'read' &&
      call.name !== 'workflow' &&
      !this.options.planFileMutation?.(call)
    );
  }
  /** Model requests made so far, counted against `maxTurns`. */
  private turnsTaken = 0;
  private turnLimitHit = false;
  private turnLimitSaid = false;
  /** The last run ended because `maxTurns` was spent, not with an answer of the model's own. */
  get stoppedAtTurnLimit(): boolean {
    return this.turnLimitHit;
  }
  /** Ends the turn once this step's tool calls are done, as a hook's `continue: false` does: a tool that finished the work calls it. */
  endTurnAfterCalls(): void {
    this.hookStop ??= '';
  }
  /** The turn ends: what a hook said to end it is kept for what follows the turn. */
  private endHookStop(): void {
    if (this.hookStop !== undefined) this.facts.hookStop = this.hookStop;
    this.hookStop = undefined;
  }
  /** The approval mode this harness's calls are decided in. */
  private approvalMode(): ApprovalMode {
    return (
      this.options.approvalMode?.() ??
      this.options.policy.mode(this.options.approvalSessionId ?? this.sessionId)
    );
  }
  private inArrivalOrder(): StoredInput[] {
    return this.inputs.toSorted((a, b) => a.order - b.order);
  }
  get queuedRows() {
    return this.inArrivalOrder().map(({ id, kind, payload }) => ({
      id,
      kind: kind === 'steer' ? ('steering' as const) : ('follow-up' as const),
      text: payload.text,
      display: payload.display || payload.text,
      ...(payload.display !== payload.text &&
      payload.attachmentOffset === undefined &&
      !payload.pastes
        ? { editText: payload.text }
        : {}),
    }));
  }
  private hasText(text: string): boolean {
    return this.inputs.some((i) => i.payload.text === text);
  }
  private replacePayload(input: StoredInput, payload: InputPayload): void {
    this.inputs[this.inputs.indexOf(input)] = { ...input, payload };
  }
  private savePresentation(
    text: string,
    presentation: InputPresentation,
  ): void {
    const rows = this.inputs.filter((input) => input.payload.text === text);
    const changes = rows.map((input) => ({
      id: input.id,
      payload: { ...input.payload, ...presentation },
    }));
    if (changes.length)
      this.options.store.inputs.update(
        this.sessionId,
        this.inputEpoch,
        changes,
      );
    rows.forEach((input, index) =>
      this.replacePayload(input, changes[index]!.payload),
    );
    if (changes.length) this.queueVersion++;
  }
  get recoverableInputs() {
    return this.options.store.inputs.recoverable(this.sessionId);
  }
  resolveInputs(request: ResolveInputsRequest): ResolveInputsResult {
    const result = this.options.store.inputs.resolve(
      this.sessionId,
      this.inputEpoch,
      request,
    );
    if (result.applied && request.action === 'resume') {
      for (const input of result.items) {
        this.inputs.push(input);
        Map.prototype.set.call(
          this.shown,
          input.payload.text,
          inputPresentation(input.payload),
        );
      }
      this.inputs.sort((a, b) => a.order - b.order);
      this.queueVersion++;
    }
    return result;
  }
  queue(
    message: string,
    mode: 'steer' | 'followUp' = 'steer',
    attachments?: MediaAttachment[],
    options: {
      inputId?: string;
      /** The text as it was sent, where saved secrets in it were hidden since. */
      sent?: string;
      attachmentOffset?: number;
      display?: string;
      pastes?: Record<string, string>;
      automatic?: true;
    } = {},
  ): string {
    if (attachments?.length) validateAttachments(attachments);
    const previous = this.shown.get(message);
    const duplicate = this.hasText(message);
    const input = this.options.store.inputs.enqueue(
      this.sessionId,
      this.inputEpoch,
      mode,
      {
        text: message,
        display: options.display ?? previous?.display ?? message,
        ...(options.automatic ? { automatic: true } : {}),
        ...(options.attachmentOffset === undefined
          ? {}
          : { attachmentOffset: options.attachmentOffset }),
        ...((options.pastes ?? previous?.pastes)
          ? { pastes: options.pastes ?? previous!.pastes }
          : {}),
        ...(attachments?.length || (!duplicate && previous?.attachments)
          ? {
              attachments: attachments?.length
                ? attachments
                : previous!.attachments,
            }
          : {}),
      },
      options.inputId,
      options.sent,
    );
    if (
      input.state !== 'queued' ||
      input.epoch !== this.inputEpoch ||
      this.inputs.some((i) => i.id === input.id)
    )
      return input.id;
    this.inputs.push(input);
    this.options.userInput?.();
    Map.prototype.set.call(
      this.shown,
      message,
      inputPresentation(input.payload),
    );
    this.queueVersion++;
    return input.id;
  }
  get queuedMessages(): { steering: string[]; followUp: string[] } {
    return this.groupInputs('text');
  }
  removeQueued(
    mode: 'steer' | 'followUp',
    index: number,
    expected: string,
  ): string {
    const input = this.inputs.filter((i) => i.kind === mode)[index];
    if (!input || input.payload.text !== expected)
      throw Error('queued message changed');
    return this.removeInput(input.id);
  }
  removeInput(id: string): string {
    const input = this.requireInput(id);
    this.options.store.inputs.update(this.sessionId, this.inputEpoch, [
      { id, state: 'discarded' },
    ]);
    this.takeInput(input);
    return input.payload.text;
  }
  private requireInput(id: string): StoredInput {
    const input = this.inputs.find((i) => i.id === id);
    if (!input) throw Error('queued message changed');
    return input;
  }
  /** Save an unsent edit in place; a consumed or changed row must never edit its neighbour. */
  editQueued(
    mode: 'steer' | 'followUp',
    index: number,
    expectedText: string,
    updatedText: string,
    expectedVersion?: number,
  ): string {
    if (mode !== 'steer' && mode !== 'followUp')
      throw Error('invalid queue kind');
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 0 ||
        expectedVersion !== this.queueVersion)
    )
      throw Error('queued messages changed; reopen the message to edit');
    const input = this.inputs.filter((i) => i.kind === mode)[index];
    if (!input || input.payload.text !== expectedText)
      throw Error('queued message changed');
    return this.editInput(input.id, expectedText, updatedText, true);
  }
  editInput(
    id: string,
    expectedText: string,
    updatedText: string,
    legacy = false,
  ): string {
    const input = this.requireInput(id);
    if (input.payload.text !== expectedText)
      throw Error('queued message changed');
    if (typeof updatedText !== 'string' || !updatedText.trim())
      throw Error('queued message cannot be empty');
    const previous = input.payload;
    const reference = /\[(?:Pasted text|Image|PDF) #(\d+)(?: \+\d+ lines)?\]/g;
    const edited = updatedText.replace(
      reference,
      (match, id: string) => previous?.pastes?.[id] ?? match,
    );
    const message =
      previous.attachmentOffset === undefined
        ? edited
        : edited + previous.text.slice(previous.attachmentOffset);
    let display = updatedText;
    for (const match of (previous?.display ?? '').matchAll(reference)) {
      const content = previous?.pastes?.[match[1]!];
      if (content) display = display.replaceAll(content, match[0]);
    }
    const pastes = Object.fromEntries(
      [...display.matchAll(reference)].flatMap((match) => {
        const content = previous?.pastes?.[match[1]!];
        return content === undefined ? [] : [[match[1]!, content]];
      }),
    );
    const shown = {
      display,
      ...(previous.attachmentOffset === undefined
        ? {}
        : { attachmentOffset: edited.length }),
      ...(Object.keys(pastes).length ? { pastes } : {}),
      ...(previous?.attachments
        ? { attachments: structuredClone(previous.attachments) }
        : {}),
    };
    const existing = this.shown.get(message);
    if (
      legacy &&
      message !== expectedText &&
      existing &&
      this.hasText(message) &&
      JSON.stringify(existing) !== JSON.stringify(shown)
    )
      throw Error(
        'queued message already has different attachments or folded text',
      );
    this.options.store.inputs.update(this.sessionId, this.inputEpoch, [
      { id, payload: { text: message, ...shown } },
    ]);
    this.replacePayload(input, { text: message, ...shown });
    this.queueVersion++;
    Map.prototype.set.call(this.shown, message, shown);
    if (!this.hasText(expectedText)) this.shown.delete(expectedText);
    return message;
  }
  /** The waiting messages as the input box showed them (long pastes and images folded). */
  get queuedShown(): { steering: string[]; followUp: string[] } {
    return this.groupInputs('display');
  }
  private groupInputs(field: 'text' | 'display') {
    const result = { steering: [] as string[], followUp: [] as string[] };
    for (const input of this.inputs)
      result[input.kind === 'steer' ? 'steering' : 'followUp'].push(
        input.payload[field],
      );
    return result;
  }
  takeBack(all = false): QueuedMessage[] {
    const ordered = this.inArrivalOrder();
    const inputs = all ? ordered : ordered.slice(-1);
    this.options.store.inputs.update(
      this.sessionId,
      this.inputEpoch,
      inputs.map(({ id }) => ({ id, state: 'discarded' })),
    );
    for (const input of inputs) this.takeInput(input);
    return inputs.map(({ payload }) => ({
      message: payload.text,
      ...inputPresentation(payload),
    }));
  }
  /** Empty Enter sends through the last waiting steering input. */
  steerNow(): boolean {
    const last = this.inArrivalOrder().findLast(
      (input) => input.kind === 'steer',
    );
    if (!this.active || !last) return false;
    this.sendThrough(last.id);
    return true;
  }
  sendThrough(id: string): void {
    const order = this.requireInput(id).order;
    if (this.forcedThrough === order) return;
    this.forcedThrough = order;
    if (this.step && this.options.backgroundCommand?.())
      this.promotedStep = this.step;
    else this.step?.abort(new Error('Interrupted by the user'));
  }
  private nextSteering(): StoredInput | undefined {
    if (this.forcedThrough === undefined) return this.nextQueued('steer');
    return this.inArrivalOrder().find((i) => i.order <= this.forcedThrough!);
  }
  private firstQueued(): StoredInput | undefined {
    return (
      this.nextSteering() ??
      (this.forcedThrough === undefined
        ? this.nextQueued('followUp')
        : undefined)
    );
  }
  clearQueue(): { steering: string[]; followUp: string[] } {
    const result = this.queuedMessages;
    this.takeBack(true);
    this.forcedThrough = undefined;
    return result;
  }
  // Stop the turn. With `keepQueue`, as esc stops it: the messages it had not read yet stay,
  // each to be sent as a turn of its own (the steering ones first); nothing here starts them.
  async cancel(
    options: {
      keepQueue?: boolean;
      preserveInputs?: boolean;
      preserveOpenTurn?: boolean;
    } = {},
  ): Promise<void> {
    if (options.preserveOpenTurn && this.active)
      this.preserveTurnOnCancel = true;
    this.queueVersion++;
    let persistenceError: unknown;
    try {
      this.forcedThrough = undefined;
      if (options.keepQueue) {
        const steer = this.inputs.filter((i) => i.kind === 'steer');
        this.options.store.inputs.update(
          this.sessionId,
          this.inputEpoch,
          steer.map(({ id }) => ({ id, kind: 'followUp' })),
        );
        this.inputs = [
          ...steer.map((i) => ({ ...i, kind: 'followUp' as const })),
          ...this.inputs.filter((i) => i.kind === 'followUp'),
        ];
      } else {
        if (!options.preserveInputs)
          this.options.store.inputs.update(
            this.sessionId,
            this.inputEpoch,
            this.inputs.map(({ id }) => ({ id, state: 'discarded' })),
          );
        this.inputs = [];
        this.shown.clear();
      }
    } catch (error) {
      persistenceError = error;
    }
    this.controller?.abort(new Error('Interrupted'));
    try {
      await this.active;
    } catch {
      /* run_error and persisted results record the stop. */
    }
    if (persistenceError) throw persistenceError;
  }
  /** Let in-flight titles finish, up to a moment: closing must not wait on a gateway. */
  async finishTitle(waitMs = 3_000): Promise<void> {
    if (!this.titleTasks.size) return;
    await Promise.race([
      Promise.all([...this.titleTasks]).catch(() => undefined),
      delay(waitMs, undefined, { ref: false }),
    ]);
  }
  private storedSession(sessionId = this.sessionId): Session | undefined {
    try {
      return this.options.store.get(sessionId);
    } catch (error) {
      // The session can close while the title request is still in flight.
      if (error instanceof Error && /not open/.test(error.message))
        return undefined;
      throw error;
    }
  }
  // A prompt with the files it mentions and the ones given with it (the desktop's); with
  // `mentions`, those that text mentions and not the rest of the prompt. A model
  // known not to read images gets their paths only, and the screen says so. A file that
  // cannot go is left out: the model and the screen are told which and why.
  private async attach(
    prompt: string,
    workspace: string,
    signal: AbortSignal,
    given?: MediaAttachment[],
    mentions?: string,
  ): Promise<Pick<Message, 'content' | 'attachments' | 'inlined'>> {
    const { message, leftOut, saved, problems } = await attachPrompt(
      prompt,
      workspace,
      signal,
      (path) => this.promptFileAllowed(path),
      this.model.imageInput !== false,
      given,
      this.options.saveImageAttachment,
      // Read for the person, not written by them: a saved secret in a file reads as its name
      (body) =>
        this.redact(body, {}, () => [...written(this.messages), prompt]),
      mentions,
    );
    if (leftOut)
      this.bus.emit('info', {
        payload: {
          model_notice: {
            event: 'images_left_out',
            model: this.model.model,
            count: leftOut,
            // Some were written as files, their paths given to the model
            ...(saved ? { saved: true } : {}),
          },
        },
      });
    if (!problems.length) return message;
    this.bus.emit('info', {
      payload: { model_notice: { event: 'files_left_out', problems } },
    });
    return {
      ...message,
      content: `${message.content}\n\n[Not attached: ${problems.join('; ')}]`,
    };
  }
  private save(message: Message): void {
    this.options.store.append(this.sessionId, [message]);
  }
  private shownAs(prompt: string): Pick<Message, 'display' | 'pastes'> {
    const shown = this.shown.get(prompt);
    if (!this.hasText(prompt)) this.shown.delete(prompt);
    if (!shown) return { display: prompt };
    return {
      display: shown.display,
      ...(shown.pastes ? { pastes: shown.pastes } : {}),
    };
  }
  private nextQueued(mode: 'steer' | 'followUp'): StoredInput | undefined {
    return this.inputs.find((item) => item.kind === mode);
  }
  /** When the person sent the message that a turn cut short was at: it has no answer yet. */
  private unansweredAt(): number | undefined {
    const { messages } = this;
    const at = messages.findLastIndex(
      ({ role, internal, shell }) => role === 'user' && !internal && !shell,
    );
    const answered = messages
      .slice(at + 1)
      .some(
        ({ role, tool_calls, interrupted }) =>
          role === 'assistant' && !tool_calls?.length && !interrupted,
      );
    if (at < 0 || answered) return undefined;
    return this.options.store
      .tree(this.sessionId)
      .findLast(({ message }) => message.id === messages[at]!.id)?.created;
  }
  private consumeInput(
    input: StoredInput,
    message: Pick<Message, 'content' | 'attachments' | 'inlined'>,
  ): void {
    this.options.store.appendInput(this.sessionId, input.id, this.inputEpoch, {
      id: input.id,
      role: 'user',
      ...message,
      display: input.payload.display,
      ...(input.payload.pastes ? { pastes: input.payload.pastes } : {}),
    });
    this.takeInput(input);
  }
  /** A queued message a hook kept from the model: it leaves the queue, and the conversation keeps only the note. */
  private dropInput(input: StoredInput, note: Message): void {
    this.options.store.appendInput(this.sessionId, input.id, this.inputEpoch, {
      ...note,
      id: input.id,
    });
    this.takeInput(input);
  }
  private takeInput(input: StoredInput): void {
    const index = this.inputs.indexOf(input);
    if (index < 0) throw new Error('queued input changed before consumption');
    this.inputs.splice(index, 1);
    this.queueVersion++;
    if (!this.hasText(input.payload.text))
      this.shown.delete(input.payload.text);
    // Taken back between turns: what waited for the message to go first may start
    if (!this.active && !this.inputs.length) this.options.settled?.();
  }
  // `display` is what the conversation shows for the prompt when it differs from the text
  // the model gets (`circle "question" @file`).
  async run(
    prompt?: string,
    display?: string,
    attachments?: MediaAttachment[],
    automatic?: Omit<AutomaticTurn, 'prompt'>,
  ): Promise<{ answer: string; usage: Usage }> {
    if (this.options.inspect)
      throw new Error(occupiedSessionMessage(this.sessionId));
    if (this.active) throw new Error('a turn is already running');
    this.turnLimitHit = false;
    if (prompt !== undefined && display !== undefined && display !== prompt)
      this.shown.set(prompt, { display });
    if (attachments?.length) {
      validateAttachments(attachments);
      if (prompt === undefined) throw Error('attachments require a prompt');
      this.shown.set(prompt, {
        ...(this.shown.get(prompt) ?? { display: prompt }),
        attachments: structuredClone(attachments),
      });
    }
    this.preserveTurnOnCancel = false;
    this.controller = new AbortController();
    if (!automatic) this.options.userInput?.();
    this.active = this.runQueued(prompt, this.controller.signal, automatic);
    try {
      const result = await this.active;
      // An input may arrive after run_end but before this continuation clears active.
      while (this.inputs.length && !this.controller.signal.aborted) {
        this.active = this.runQueued(undefined, this.controller.signal);
        const next = await this.active;
        addUsage(result.usage, next.usage);
        result.answer = next.answer;
      }
      return result;
    } finally {
      const keepOpenTurn = this.preserveTurnOnCancel;
      this.preserveTurnOnCancel = false;
      this.active = undefined;
      this.controller = undefined;
      // A crash or runtime close skips this. The open-turn row then still names
      // the unanswered prompt, which earns an interrupted marker on reopen.
      if (!keepOpenTurn) this.options.store.clearTurn(this.sessionId);
      this.options.settled?.();
    }
  }
  private async runQueued(
    prompt: string | undefined,
    signal: AbortSignal,
    automatic?: Omit<AutomaticTurn, 'prompt'>,
  ): Promise<{ answer: string; usage: Usage }> {
    await this.options.beforeRun?.(signal);
    // A compaction for a question beside the turns ends first: one at a time
    await this.readying?.catch(() => undefined);
    signal.throwIfAborted();
    const total = emptyUsage();
    let answer = '';
    let first = true;
    do {
      signal.throwIfAborted();
      // Peek, then check the connection, then take the message. Shifting first
      // drops a queued follow-up when logout throws before the next turn.
      const queued =
        first && prompt !== undefined ? undefined : this.firstQueued();
      const next =
        first && prompt !== undefined ? prompt : queued?.payload.text;
      this.options.beforeTurn?.(next);
      signal.throwIfAborted();
      const result = await this.runTurn(
        next,
        signal,
        queued,
        // A message of the person that waited goes before the notices the run was started for
        first && !queued ? automatic : undefined,
      );
      answer = result.answer;
      addUsage(total, result.usage);
      first = false;
    } while (this.inputs.length);
    return { answer, usage: total };
  }
  /**
   * Output cap for the title request. 128 was spent entirely on reasoning by
   * glm-5.3, so the answer never arrived. 512 leaves room for the title once
   * thinking is disabled.
   */
  static readonly titleOutputTokens = TITLE_MAX_TOKENS;
  /**
   * How long a title may keep the person waiting for a name. A side request is
   * never worth holding the channel: a gateway that hangs says nothing useful.
   */
  static readonly titleWaitMs = 10_000;
  /**
   * Set when the turn starts. Sent after the turn so it does not share that request, and
   * once more after the next turn when no title came of it.
   */
  private pendingTitle?: {
    display: string;
    fallback: string;
    state?: 'asking' | 'failed';
    /** A turn ended while it was being asked for. */
    due?: boolean;
  };
  /** Title requests in flight, so close can let them land before the store goes. */
  private readonly titleTasks = new Set<Promise<unknown>>();
  private agentTitles: Promise<unknown> = Promise.resolve();
  // The parent tracks the side request even after the child has finished. Use the
  // child's model and task, without contributing any text to either conversation.
  nameAgent(session: Session, task: string, model: ChatModel): void {
    if (
      !session.parent_id ||
      session.agent_summary ||
      session.title_locked ||
      titleSkipReason(task.trim(), model.sideRequests)
    )
      return;
    // A wave of agents shares a title queue. None waits for its title to start work.
    this.agentTitles = this.agentTitles
      .then(() => {
        const current = this.storedSession(session.id);
        if (
          !current ||
          current.title_locked ||
          current.agent_summary ||
          current.title !== session.title
        )
          return;
        return this.requestTitle(task, session.title, session.id, model);
      })
      .catch((error) => titleTrace(String(error)));
    this.trackTitle(this.agentTitles);
  }
  /**
   * What the conversation's next request is made of, whatever it asks: its system prompt, its
   * tools, its messages and its thinking depth. An endpoint that caches prompts reads what it
   * was sent before of it from there. `newTurn` as for `prepareMessages`.
   */
  private async nextRequest(
    signal: AbortSignal,
    newTurn: boolean,
  ): Promise<Omit<ModelRequest, 'signal' | 'token'>> {
    const messages = orderModeToolResults(
      this.options.prepareMessages
        ? await this.options.prepareMessages(signal, newTurn)
        : this.options.store
            .projectedMessages(this.sessionId)
            .map(leaveOutRepetition),
    );
    return {
      enforceBudget: true,
      cacheKey: this.sessionId,
      // After the messages: a compaction on the way changes the system prompt
      ...this.requestFrame(),
      messages: messages.map((m) => {
        if (!m.resultLine && !m.resultLineZh) return m;
        const { resultLine, resultLineZh, jobDetails, ...original } = m;
        return original;
      }),
    };
  }
  /** The messages for a question beside the turns are made ready, which can take a compaction. */
  private readying?: Promise<unknown>;
  /**
   * A question to the model beside the turns: the conversation's next request with one more
   * message. No call in the answer is run, and neither the question nor the answer is stored,
   * only what it cost. A conversation too long for the model is compacted once.
   */
  async ask(question: SideQuestion): Promise<ModelResponse> {
    const { content, signal, maxTokens } = question;
    for (let roomMade = false; ; roomMade = true) {
      signal.throwIfAborted();
      const ready = (async () => {
        // Before anything is measured against a window that is not known yet
        await this.model.ready?.(signal);
        if (roomMade) await this.options.makeRoom?.(signal);
        // No turn goes on with it, also not one that was stopped
        return this.nextRequest(signal, true);
      })();
      this.readying = ready;
      let next: Awaited<typeof ready>;
      try {
        next = await ready;
      } finally {
        if (this.readying === ready) this.readying = undefined;
      }
      const model = this.model;
      // A model that decides itself for how long it thinks could use up any room before its answer
      const effort =
        question.effort ?? (model.modelFacts?.thinkingSwitch ? '' : undefined);
      const head = this.options.store.get(this.sessionId)?.head;
      const request: ModelRequest = {
        ...next,
        messages: [
          ...next.messages,
          { id: randomUUID(), role: 'user', content },
        ],
        ...(effort === undefined ? {} : { effort }),
        // A thinking budget is kept beside the answer's cap: another one than the turns have
        // would make the endpoint read the messages anew
        maxTokens: Math.min(
          maxTokens + (effort === '' ? 0 : (model.thinkingBudget ?? 0)),
          model.outputBudget ?? Infinity,
          model.outputLimit ?? Infinity,
        ),
        signal,
        token: () => {},
      };
      let response: ModelResponse;
      try {
        response = await model.complete(request);
      } catch (error) {
        if (roomMade || signal.aborted || !isContextLimitError(error))
          throw error;
        // As in a turn: the endpoint's refusal shows how much the model takes
        if (!(error instanceof BudgetExceeded))
          model.noteContextRefusal?.(requestBudget(model, request).input);
        continue;
      }
      this.sideCall(model, response, question.unusable?.(response.message));
      question.spend(response.usage);
      signal.throwIfAborted();
      if (
        this.options.store.get(this.sessionId)?.head !== head ||
        this.model.model !== model.model
      )
        throw new OutdatedAnswer();
      return response;
    }
  }
  /** What a request beside the turns cost is part of the conversation's totals. */
  private sideCall(
    model: ChatModel,
    { message, usage }: ModelResponse,
    unusable?: string,
  ): void {
    try {
      this.options.store.addCall(this.sessionId, {
        model: message.model || model.model,
        usage,
        ...(message.cache_reported === undefined
          ? {}
          : { cacheReported: message.cache_reported }),
        cost:
          message.cost ??
          this.options.priceUsage?.(message.model || model.model, usage),
        ...(unusable === undefined
          ? {}
          : {
              unusable: {
                why: unusable,
                said: [
                  message.content,
                  ...(message.tool_calls ?? []).map(
                    ({ name, args }) => `${name} ${JSON.stringify(args)}`,
                  ),
                ]
                  .filter(Boolean)
                  .join('\n'),
                at: Date.now(),
              },
            }),
      });
    } catch {
      /* The store may already be closing: the answer comes too late for its totals. */
    }
  }
  /** A long text in a few words, asked as a session's title is; nothing is stored. */
  async summary(text: string): Promise<string | undefined> {
    const model = this.model;
    if (titleSkipReason(text.trim(), model.sideRequests)) return undefined;
    const response = await model.complete({
      system: readPrompt('agent', 'title.md'),
      messages: [
        {
          id: 'title',
          role: 'user',
          content: titleConversation(text.trim()),
        },
      ],
      tools: [],
      signal: AbortSignal.timeout(Harness.titleWaitMs),
      conversation: this.sessionId,
      effort: '',
      maxTokens: Harness.titleOutputTokens,
      token: () => {},
    });
    return acceptGeneratedTitle(response.message.content, text).title;
  }
  private trackTitle(task: Promise<unknown>): Promise<unknown> {
    this.titleTasks.add(task);
    void task.finally(() => this.titleTasks.delete(task));
    return task;
  }
  /**
   * Ask the model for a short title. The terminal has already saved the short
   * title; with `holdTitle` (the desktop) a sentence stays untitled until this
   * returns, and has the short title when no other came of it. A scripted model
   * never sees this call. A rename that landed first is left alone. The request
   * disables thinking: glm-5.3 still reasons when the field is omitted. Reasoning
   * text is not a title. The prompt is wrapped as data, and a reply that answers
   * the user is discarded. False when it is worth asking again.
   */
  private requestTitle(
    display: string,
    fallback: string,
    sessionId: string,
    agentModel?: ChatModel,
  ): Promise<boolean> {
    // `this.model`, not the model passed at construction: /model and a reload replace it.
    const model = agentModel ?? this.model;
    const prompt = display.trim();
    // For the log: the conversation has its short title, and nothing there to act on.
    const report = (message: string): void => {
      titleTrace(`failed: ${message}`);
      if (agentModel) return;
      this.bus.emit('info', {
        payload: { model_notice: { event: 'title_failed', message } },
      });
    };
    // A greeting keeps the fallback and stays quiet. A long line with no side
    // request says why: an extension's wrapper had once dropped `sideRequests`.
    const skip = titleSkipReason(prompt, model.sideRequests);
    if (skip === 'prompt too short') {
      titleTrace(`skipped (${skip})`);
      return Promise.resolve(true);
    }
    if (skip) {
      titleTrace(`skipped (${skip})`);
      report(skip);
      return Promise.resolve(true);
    }
    titleTrace(
      `request model=${model.model} chars=${prompt.length} maxTokens=${Harness.titleOutputTokens} thinking=disabled`,
    );
    const system = readPrompt('agent', 'title.md');
    const call = (text: string) =>
      model.complete({
        system: text,
        messages: [
          {
            id: 'title',
            role: 'user',
            content: titleConversation(prompt),
          },
        ],
        tools: [],
        signal: AbortSignal.timeout(Harness.titleWaitMs),
        // `''` asks the Anthropic body for `thinking: {type: 'disabled'}`.
        // `minimal` is sent as output_config.effort and glm rejects it.
        effort: '',
        conversation: sessionId,
        maxTokens: Harness.titleOutputTokens,
        token: () => {},
      });
    // An empty title is the desktop's placeholder while the summary is pending.
    const unchanged = (title: string) => title === fallback || title === '';
    const remember = (title: string): boolean => {
      if (!agentModel) return this.storeTitle(sessionId, title);
      try {
        if (!this.options.store.saveAgentSummary(sessionId, fallback, title))
          return false;
      } catch (error) {
        if (
          error instanceof SessionOccupiedError ||
          (error instanceof Error && /not open/.test(error.message))
        )
          return false;
        throw error;
      }
      this.bus.emit('info', { payload: { agent_title: sessionId } });
      return true;
    };
    const keepFallback = (): void => {
      if (agentModel) return;
      const current = this.storedSession(sessionId);
      if (current && !current.title && !current.title_locked)
        remember(fallback);
    };
    return call(system)
      .then(async (response) => {
        // Reasoning is never a title, even when the answer is empty.
        let decision = acceptGeneratedTitle(response.message.content, prompt);
        // One stricter retry. A second copy is not stored.
        if (decision.reason === 'echoes prompt') {
          const held = this.storedSession(sessionId);
          if (!held || held.title_locked) return true;
          if (!unchanged(held.title)) {
            if (agentModel) return true;
            this.bus.emit('info', {
              payload: { title: held.title, session_id: sessionId },
            });
            return true;
          }
          const again = await call(titleRetrySystem(system));
          decision = acceptGeneratedTitle(again.message.content, prompt);
        }
        if (!decision.title) {
          titleTrace(`discarded (${decision.reason})`);
          keepFallback();
          report(decision.reason);
          return false;
        }
        const title = decision.title;
        const current = this.storedSession(sessionId);
        if (!current || current.title_locked) return true;
        if (!unchanged(current.title)) {
          if (agentModel) return true;
          // A repair that finished first already renamed it. The resume line
          // still has the old title until this event.
          this.bus.emit('info', {
            payload: { title: current.title, session_id: sessionId },
          });
          return true;
        }
        if (remember(title)) titleTrace(`renamed to ${JSON.stringify(title)}`);
        return true;
      })
      .catch((error: unknown) => {
        // The short title stays. A side request must not fail the turn.
        try {
          keepFallback();
        } catch {
          /* The store is closing. */
        }
        report(
          friendlyTitleFailure(
            error instanceof Error ? error.message : String(error),
          ),
        );
        return false;
      });
  }
  private thoughtClock(): { thinking_seconds?: number } {
    const seconds =
      this.thinkingSeconds ??
      (this.thinkingAt !== undefined
        ? (Date.now() - this.thinkingAt) / 1000
        : undefined);
    const thought = this.streamedThinking.replace(
      /[\s\u200b\u200c\u200d\ufeff\u2060\u00ad]/g,
      '',
    );
    this.thinkingAt = undefined;
    this.thinkingSeconds = undefined;
    // An empty thinking token is not a thought. A real one keeps its clock,
    // including a short one.
    if (seconds === undefined || !thought) return {};
    return { thinking_seconds: seconds };
  }
  /** What this step was about to send, when the endpoint never reported input tokens. */
  private estimateInputTokens(): number {
    const parts = [this.system];
    for (const message of this.messages) {
      parts.push(message.content);
      if (message.thinking) parts.push(message.thinking);
    }
    for (const tool of this.offered())
      parts.push(tool.name, tool.description, JSON.stringify(tool.parameters));
    return Math.max(1, tokenLen(parts.join('\n')));
  }
  /**
   * Ask again for a title that is still the trimmed first message. The caller
   * has already checked that a turn was answered. A short prompt stays quiet.
   * `sessionId` names another session when the recent list is repaired.
   */
  retitle(
    display: string,
    storedTitle: string,
    sessionId = this.sessionId,
  ): Promise<unknown> {
    if (sessionId !== this.sessionId)
      return this.trackTitle(
        this.requestTitle(display, storedTitle, sessionId),
      );
    this.pendingTitle ??= { display, fallback: storedTitle };
    this.flushTitle();
    return Promise.resolve();
  }
  /** The short title for a conversation that has none and is not worth a request now: after its next turn it may be. */
  nameShortly(display: string, title: string, sessionId: string): void {
    this.storeTitle(sessionId, title);
    if (sessionId === this.sessionId)
      this.pendingTitle ??= { display, fallback: title };
  }
  private storeTitle(sessionId: string, title: string): boolean {
    try {
      this.options.store.rename(sessionId, title);
    } catch (error) {
      if (
        error instanceof SessionOccupiedError ||
        (error instanceof Error && /not open/.test(error.message))
      )
        return false;
      throw error;
    }
    this.bus.emit('info', { payload: { title, session_id: sessionId } });
    return true;
  }
  private flushTitle(): void {
    const pending = this.pendingTitle;
    if (!pending) return;
    if (pending.state === 'asking') {
      pending.due = true;
      return;
    }
    const session = this.storedSession();
    // Closed meanwhile, or named by the person
    if (!session || session.title_locked) {
      this.pendingTitle = undefined;
      return;
    }
    const again = pending.state === 'failed';
    pending.state = 'asking';
    this.trackTitle(
      this.requestTitle(pending.display, pending.fallback, this.sessionId).then(
        (settled) => {
          if (settled || again) this.pendingTitle = undefined;
          else {
            pending.state = 'failed';
            if (pending.due) this.flushTitle();
          }
        },
      ),
    );
  }
  private async runTurn(
    prompt: string | undefined,
    signal: AbortSignal,
    queued?: StoredInput,
    automatic?: Omit<AutomaticTurn, 'prompt'>,
  ): Promise<{ answer: string; usage: Usage }> {
    const source = automatic?.source;
    const start = Date.now();
    const usage = emptyUsage();
    let answer = '';
    const given =
      queued?.payload.attachments ??
      (prompt === undefined ? undefined : this.shown.get(prompt)?.attachments);
    const shown = queued
      ? inputPresentation(queued.payload)
      : prompt === undefined
        ? undefined
        : this.shownAs(prompt);
    this.stopContinuations = 0;
    this.stopHookActive = false;
    // A `continue: false` belongs to the turn it was said in
    this.hookStop = undefined;
    const personAt = queued
      ? queued.payload.automatic
        ? undefined
        : queued.createdAt
      : automatic
        ? undefined
        : prompt === undefined
          ? this.unansweredAt()
          : start;
    this.facts = {
      ...(source ? { source } : {}),
      ...(personAt === undefined ? {} : { personAt }),
    };
    // SessionStart's words come before the first prompt
    await this.announceHooks(signal);
    if (prompt !== undefined) {
      const content = await this.attach(
        prompt,
        this.options.session.workspace,
        signal,
        given,
        automatic?.mentions,
      );
      const changed = () => !!queued && this.firstQueued() !== queued;
      const again = () => {
        const next = this.firstQueued();
        return next
          ? this.runTurn(next.payload.text, signal, next)
          : Promise.resolve({ answer: '', usage: emptyUsage() });
      };
      if (changed()) return again();
      // UserPromptSubmit sees the message before the model does, and can keep it from the model
      const verdict = await this.promptHooks(prompt, signal);
      signal.throwIfAborted();
      if (changed()) return again();
      if (verdict && (verdict.blocked || verdict.stop)) {
        const note = this.blockedPrompt(prompt, verdict);
        // The turn never starts: the model is not asked, and nothing waits for an answer
        if (queued) this.dropInput(queued, note);
        else this.save(note);
        this.flushHookNotes();
        if (source)
          throw new PromptHeldByHook(
            verdict.stop?.reason || verdict.reason,
            !verdict.blocked,
          );
        return { answer: '', usage };
      }
      if (queued) this.consumeInput(queued, content);
      else
        this.save({
          id: automatic?.id ?? randomUUID(),
          role: 'user',
          ...(source ? { internal: source } : {}),
          ...content,
          ...shown,
        });
      this.options.skills?.message(this.sessionId);
      if (verdict) this.hookContext(verdict, 'UserPromptSubmit');
    }
    const session = this.options.store.get(this.sessionId)!;
    const about =
      session.title || this.pendingTitle ? '' : titleSource(this.messages);
    if (about) {
      const fallback = fallbackTitle(about);
      // The desktop holds a sentence untitled until its summary arrives, also
      // while a tool approval is open. A short line such as "hi" is its title.
      const hold =
        this.options.holdTitle &&
        !titleSkipReason(about.trim(), this.model.sideRequests);
      if (!hold) {
        this.options.store.rename(this.sessionId, fallback);
        this.bus.emit('info', {
          payload: { title: fallback, session_id: this.sessionId },
        });
      }
      this.pendingTitle = { display: about, fallback };
    }
    this.bus.emit('run_start', { payload: { message: prompt } });
    // A step the endpoint refuses as too long is compacted and tried again, for as long as
    // each try is smaller than the one refused before it: with automatic compaction on,
    // a person never meets a full context that compaction could have made room in
    let refused: { input: number; times: number } | undefined;
    // A response stopped for repeating itself is followed by one more request in the turn;
    // a second one stopped the same way ends the turn
    let continuedAfterRepetition = false;
    // Nobody is there to send a subagent on after a response cut at the output limit
    let cutInARow = 0;
    // The last request of a turn whose goal has spent its budget is made once
    let lastAsked = false;
    const lastRequest = (stop: { ask?: string } | undefined): boolean => {
      if (
        !stop?.ask ||
        lastAsked ||
        // What it says would reach nobody: its caller reads the result alone
        this.options.resultTool !== undefined ||
        this.hookStop !== undefined ||
        this.nextSteering()
      )
        return false;
      lastAsked = true;
      this.save({
        id: randomUUID(),
        role: 'user',
        internal: 'goal',
        content: stop.ask,
      });
      return true;
    };
    try {
      // Every step of this turn names it, for an endpoint that routes a turn's requests together.
      const turn = randomUUID();
      // A turn that goes on after a stop has no prompt of its own
      let answered = prompt === undefined;
      for (
        let step = 0;
        this.options.maxSteps === undefined || step < this.options.maxSteps;
        step++
      ) {
        signal.throwIfAborted();
        // A subagent whose turns are spent ends here with what it has written: the run is cut short, not failed
        if (
          this.options.maxTurns !== undefined &&
          this.turnsTaken >= this.options.maxTurns
        ) {
          this.turnLimitHit = true;
          const said = this.messages.findLast(
            (message) =>
              message.role === 'assistant' &&
              String(message.content ?? '').trim(),
          );
          answer = String((said && leaveOutRepetition(said).content) ?? '');
          this.bus.emit('run_end', {
            payload: { answer },
            usage: { ...usage },
            elapsed_ms: Date.now() - start,
          });
          this.flushTitle();
          return { answer, usage };
        }
        if (this.options.maxTurns !== undefined && !this.turnLimitSaid) {
          const left = this.options.maxTurns - this.turnsTaken;
          if (left <= turnsLeftToRemind(this.options.maxTurns)) {
            this.turnLimitSaid = true;
            this.save({
              id: randomUUID(),
              role: 'user',
              internal: 'turn_limit',
              content:
                '<system-reminder data-source="turn-limit">\n' +
                `This session can make ${left} more model ${left === 1 ? 'request' : 'requests'} of its ${this.options.maxTurns}. ` +
                (this.options.resultTool
                  ? `When they are spent it ends with what it has written to files by then, and without a call of ${this.options.resultTool} its caller gets no result. Write the result the task asks for now; use the requests that remain to check and correct it, and keep one of them for that call.\n`
                  : 'When they are spent it ends with what it has written to files and said by then, and anything learned and not written down is lost. Write the result the task asks for now; use the requests that remain to check and correct it.\n') +
                '</system-reminder>',
            });
          }
        }
        // The step starts here: a steerNow while the messages before are read stops it
        const stepControl = new AbortController();
        this.step = stepControl;
        const stepSignal = AbortSignal.any([signal, stepControl.signal]);
        // One at a time, each left waiting until it is stored: one that fails, or is taken
        // back while its files are read, does not take the others with it
        for (let input; (input = this.nextSteering());) {
          const message = input.payload.text;
          const content = await this.attach(
            message,
            session.workspace,
            signal,
            input.payload.attachments,
          );
          if (this.nextSteering() !== input) continue;
          const verdict = await this.promptHooks(message, signal);
          signal.throwIfAborted();
          // Taken back or replaced while the hooks ran: the next message is read; others queued meanwhile wait
          if (this.nextSteering() !== input) continue;
          if (verdict && (verdict.blocked || verdict.stop)) {
            this.dropInput(input, this.blockedPrompt(message, verdict));
            this.flushHookNotes();
            continue;
          }
          this.consumeInput(input, content);
          if (!input.payload.automatic) this.facts.personAt = input.createdAt;
          this.options.skills?.message(this.sessionId);
          this.bus.emit('steer', { payload: { message } });
          if (verdict) this.hookContext(verdict, 'UserPromptSubmit');
        }
        this.deliverBackgroundHooks();
        this.options.beforeStep?.();
        try {
          stepSignal.throwIfAborted();
          this.streamed = '';
          this.streamedThinking = '';
          this.thinkingAt = undefined;
          this.thinkingSeconds = undefined;
          this.bus.emit('llm_start');
          // After the user message is stored, and not for a title or side request.
          this.options.store.noteTurn(this.sessionId);
          // Before anything is measured against a window that is not known yet
          await this.model.ready?.(stepSignal);
          const next = await this.nextRequest(signal, !answered);
          // A compaction on the way can have spent the budget of the goal
          const overspent = this.options.stopAutomatic?.();
          if (overspent && (this.nextSteering() || lastRequest(overspent)))
            continue;
          const request: ModelRequest = {
            ...next,
            turn,
            signal: stepSignal,
            retryWait: (waiting) =>
              this.options.modelActivity?.(waiting ? 'end' : 'start'),
            progress: (kind) => {
              if (kind === 'tool') this.options.modelActivity?.('output');
            },
            notice: (event) => {
              // The guard sends the request again and what the attempt before it wrote
              // is given up: it is not part of what this step has streamed
              if (event.event === 'repeat_retry' || event.event === 'retry') {
                this.streamed = '';
                this.streamedThinking = '';
                this.thinkingAt = undefined;
                this.thinkingSeconds = undefined;
              }
              this.bus.emit('info', { payload: { model_notice: event } });
            },
            token: (text, thinking) => {
              // Stop forwards nothing that arrives after the person stops the turn.
              if (stepSignal.aborted) return;
              if (text) this.options.modelActivity?.('output');
              if (thinking) {
                const visible = text.replace(
                  /[\s\u200b\u200c\u200d\ufeff\u2060\u00ad]/g,
                  '',
                );
                if (visible) {
                  this.streamedThinking += text;
                  this.thinkingAt ??= Date.now();
                }
              } else {
                if (
                  this.thinkingAt !== undefined &&
                  this.thinkingSeconds === undefined
                )
                  this.thinkingSeconds = (Date.now() - this.thinkingAt) / 1000;
                this.streamed += text;
              }
              this.bus.emit('llm_token', {
                payload: { text, thinking: Boolean(thinking) },
              });
            },
          };
          let response: ModelResponse;
          try {
            stepSignal.throwIfAborted();
            this.forcedThrough = undefined;
            this.options.modelActivity?.('start');
            response = await this.model.complete(request);
            this.turnsTaken++;
          } catch (error) {
            // The model's endpoint refused the request as too long, before any of an
            // answer came: the context it has is smaller than the one Circle measured.
            // The refused size is noted as the limit, so the step's next preparation
            // compacts the conversation to fit, and the step is tried again. A try no
            // smaller than the last refused one, or a sixth, ends the turn with the error.
            const input = requestBudget(this.model, request).input;
            if (
              (!refused || (input < refused.input && refused.times < 5)) &&
              !stepSignal.aborted &&
              isContextLimitError(error) &&
              // Circle's own measure, not the endpoint's refusal: nothing to learn
              !(error instanceof BudgetExceeded) &&
              !this.streamed.trim() &&
              !this.streamedThinking.trim()
            ) {
              refused = { input, times: (refused?.times ?? 0) + 1 };
              this.model.noteContextRefusal?.(input);
              continue;
            }
            if (!stepSignal.aborted) markModelFailure(error);
            throw error;
          } finally {
            this.options.modelActivity?.('end');
          }
          refused = undefined;
          stepSignal.throwIfAborted();
          const originalCalls = response.message.tool_calls;
          response.message.tool_calls = originalCalls?.map(
            (call) =>
              this.tools
                .find((tool) => tool.name === call.name)
                ?.privacy?.(call) ?? safeKnowledgeCall(call),
          );
          if (
            response.message.tool_calls?.some(
              (call, index) => call !== originalCalls?.[index],
            )
          ) {
            // Provider blocks, encrypted reasoning and the step's thought signature
            // still hold the original calls.
            response.message.provider_content = undefined;
            response.message.reasoning_items = undefined;
            // The thought may quote the credential, and would go back with the step
            if (
              response.message.tool_calls.some((call) =>
                /\bcredential\b/.test(call.argument_error ?? ''),
              )
            ) {
              response.message.thinking = '';
              response.message.thinking_field = undefined;
            }
            response.message.tool_calls = response.message.tool_calls.map(
              (call, index) => unsignedCall(call, originalCalls![index]!),
            );
          }
          const message = {
            ...response.message,
            request_model: this.model.model,
            ...this.thoughtClock(),
            usage: response.usage,
            cost:
              response.message.cost ??
              this.options.priceUsage?.(
                response.message.model || this.model.model,
                response.usage,
              ),
          };
          this.save(message);
          answered = true;
          this.streamed = '';
          this.streamedThinking = '';
          addUsage(usage, response.usage);
          this.bus.emit('llm_end', {
            payload: { message },
            usage: { ...response.usage },
          });
          const calls = response.message.tool_calls ?? [];
          const incomplete = completionFailure(message);
          const stopped = this.options.stopAutomatic?.(
            // A cut response reports nothing
            !incomplete &&
              calls.every((call) => call.name === this.options.resultTool),
          );
          if (incomplete || stopped) {
            // No tool in an incomplete response is safe to execute, including
            // earlier calls whose arguments happened to parse before the cutoff.
            const cap =
              incomplete?.code === 'output_limit'
                ? message.completion?.output_limit
                : undefined;
            for (const call of calls)
              this.finishCall(
                {
                  id: randomUUID(),
                  role: 'tool',
                  tool_call_id: call.id,
                  name: call.name,
                  status: 'error',
                  // How much a response can hold is said nowhere else to the model
                  content: incomplete
                    ? `not run: ${incomplete.message}${cap ? `. One response holds at most ${cap} tokens` : ''}`
                    : 'not run: goal token budget reached',
                },
                true,
              );
            if (
              incomplete?.code === 'repetition_stopped' &&
              !continuedAfterRepetition
            ) {
              continuedAfterRepetition = true;
              this.save({
                id: randomUUID(),
                role: 'user',
                internal: 'repetition-guard',
                content: REPETITION_CONTINUE,
              });
              continue;
            }
            if (
              incomplete?.code === 'output_limit' &&
              this.options.agent &&
              !stopped &&
              cutInARow < CUT_RESPONSES
            ) {
              cutInARow++;
              this.save({
                id: randomUUID(),
                role: 'user',
                internal: 'output-limit',
                content: outputLimitContinue(
                  message,
                  cap,
                  this.options.resultTool !== undefined,
                ),
              });
              continue;
            }
            if (incomplete) {
              markModelFailure(incomplete);
              throw incomplete;
            }
          }
          cutInARow = 0;
          if (!calls.length || stopped) {
            answer = response.message.content;
            if (this.nextSteering() || lastRequest(stopped)) continue;
            if (
              !stopped &&
              this.hookStop === undefined &&
              (await this.blockStop(answer, stepSignal))
            )
              continue;
            stepSignal.throwIfAborted();
            this.endHookStop();
            this.bus.emit('run_end', {
              payload: { answer },
              usage: { ...usage },
              elapsed_ms: Date.now() - start,
            });
            this.flushTitle();
            return { answer, usage };
          }
          // A tool call starts the Stop hooks' count again
          this.stopContinuations = 0;
          // The subagents of task calls next to each other run at the same time, and a
          // question next to them is asked meanwhile; every other call runs on its own, in
          // order. Results are stored in the order of the calls, each once those before it
          // are in.
          for (let index = 0; index < calls.length;) {
            let end = index + 1;
            if (this.parallel(calls[index]!)) {
              // One card at a time, and no call beside a question before it whose answer is
              // kept under a name: the call may write that name
              let question = this.asks(calls[index]!);
              while (
                end < calls.length &&
                this.parallel(calls[end]!) &&
                !question?.keeps &&
                !(question && this.asks(calls[end]!))
              ) {
                question ??= this.asks(calls[end]!);
                end++;
              }
            }
            const batch = calls.slice(index, end);
            const results: (Message | undefined)[] = [];
            let stored = 0;
            const settled = await Promise.allSettled(
              batch.map(async (call, at) => {
                results[at] = await this.runCall(call, stepSignal);
                if (results[at]!.usage) addUsage(usage, results[at]!.usage!);
                while (results[stored]) this.finishCall(results[stored++]!);
              }),
            );
            for (const outcome of settled)
              if (outcome.status === 'rejected') throw outcome.reason;
            this.flushHookNotes();
            if (this.promotedStep === stepControl)
              stepControl.abort(new Error('Interrupted by the user'));
            index = end;
          }
          stepSignal.throwIfAborted();
          // A hook said `continue: false`: the turn ends with the calls it has made
          const spent = this.options.stopAutomatic?.();
          if (lastRequest(spent)) continue;
          if (this.hookStop !== undefined || spent) {
            this.endHookStop();
            this.bus.emit('run_end', {
              payload: { answer },
              usage: { ...usage },
              elapsed_ms: Date.now() - start,
            });
            this.flushTitle();
            return { answer, usage };
          }
        } catch (error) {
          // Stopped by `steerNow`: the next step reads the messages; the turn goes on
          if (signal.aborted || !stepControl.signal.aborted) throw error;
        } finally {
          if (this.step === stepControl) this.step = undefined;
          if (this.promotedStep === stepControl) this.promotedStep = undefined;
        }
      }
      throw new Error('maximum model steps reached');
    } catch (error) {
      if (this.streamed.trim() || this.streamedThinking.trim()) {
        try {
          const estimated = {
            input_tokens: this.estimateInputTokens(),
            output_tokens: Math.max(
              1,
              Math.ceil(
                (this.streamed.length + this.streamedThinking.length) / 4,
              ),
            ),
            cache_read_tokens: 0,
          };
          let cost: Message['cost'];
          try {
            cost = this.options.priceUsage?.(this.model.model, estimated);
          } catch {
            cost = undefined;
          }
          const message: Message = {
            id: randomUUID(),
            role: 'assistant',
            content: this.streamed,
            ...(this.streamedThinking
              ? { thinking: this.streamedThinking }
              : {}),
            ...this.thoughtClock(),
            interrupted: true,
            usage: estimated,
            ...(cost ? { cost } : {}),
          };
          this.save(message);
          // The footer sums this usage. The turn line only hears it from llm_end.
          // Without that event a stop mid-thought shows ↓ 0 under the turn and the
          // estimate in the footer.
          this.bus.emit('llm_end', {
            payload: { message },
            usage: { ...estimated },
          });
        } catch {
          /* The store may already be closing. The turn still reports the failure. */
        }
        this.streamed = '';
        this.streamedThinking = '';
      } else if (!signal.aborted) {
        const asked = this.messages.some(
          ({ role, internal }) =>
            role === 'user' &&
            (!internal || internal === 'goal' || internal === 'loop'),
        );
        // Keep the person's words on screen, and the goal or loop they set. Drop the row only when
        // nothing was saved.
        if (!asked)
          try {
            this.options.store.abandonUnanswered(this.sessionId);
          } catch {
            /* Keep the original failure. */
          }
      }
      this.flushTitle();
      const failure = signal.aborted ? signal.reason : error;
      const compactionOperationId =
        (error as { compactionOperationId?: string })?.compactionOperationId ??
        (failure as { compactionOperationId?: string })?.compactionOperationId;
      // A turn and its compactor have separate AbortControllers. Preserve the
      // operation identity when the turn's cancellation reason replaces its error.
      if (compactionOperationId && failure instanceof Error)
        Object.assign(failure, { compactionOperationId });
      const rawFailureMessage =
        failure instanceof Error ? failure.message : String(failure);
      const networkReason =
        !signal.aborted && isNetworkFailure(failure)
          ? networkErrorReason(failure)
          : '';
      const runErrorMessage =
        networkReason && !rawFailureMessage.includes(networkReason)
          ? networkReason.startsWith(rawFailureMessage)
            ? networkReason
            : `${rawFailureMessage} (${networkReason})`
          : rawFailureMessage;
      const codes = signal.aborted ? [] : errorCodes(failure);
      if (!signal.aborted) this.facts.failure = failure;
      this.bus.emit('run_error', {
        payload: {
          ...(compactionOperationId
            ? { compaction_operation_id: compactionOperationId }
            : {}),
          message: runErrorMessage,
          interrupted: signal.aborted,
          // A stream that went quiet or a gateway's 504 is a timeout too, with no connection error to name
          ...(networkReason || (!signal.aborted && isTimeoutFailure(failure))
            ? { network_failure: true }
            : {}),
          // 401 or 403: the endpoint turned the key down
          status: signal.aborted ? undefined : httpStatus(failure),
          // The code and type its error carried: a used-up plan is told by them where its words do not say so
          ...(codes.length ? { error_codes: codes } : {}),
          ...(!signal.aborted && failure instanceof ModelCompletionFailure
            ? {
                completion_failure: failure.code,
                completion_message_id: failure.responseId,
              }
            : {}),
          // What the endpoint itself said, under Circle's words for the failure: its
          // code and message are what a person reports, and what tells one cause from another
          ...(!signal.aborted &&
          failure instanceof ModelCompletionFailure &&
          failure.providerError
            ? {
                provider_error: {
                  ...(failure.providerError.code
                    ? { code: failure.providerError.code }
                    : {}),
                  message: failure.providerError.message,
                },
              }
            : {}),
        },
        usage: { ...usage },
        elapsed_ms: Date.now() - start,
      });
      throw failure;
    }
  }
  /**
   * The person reads the hook's own words for them (`user_message`), or else its reason. The model reads each
   * reason once: a failed hook's error text is for the person, and a reason the tool result or the system prompt
   * already carries (`given`) is not repeated here.
   */
  private queueHook(notice: HookNotice, given = false): void {
    const text = hookNoticeText({
      ...notice,
      reason: notice.message || notice.reason,
    });
    const told = escapeReminder(
      hookNoticeText({
        ...notice,
        reason:
          notice.kind === 'failed' || notice.kind === 'message' || given
            ? undefined
            : notice.reason,
      }),
    );
    this.hookNotes.push({
      id: randomUUID(),
      role: 'user',
      internal: 'hook_notice',
      content: `<system-reminder data-source="circle-hooks">\n${told}\n</system-reminder>`,
      display: text,
      hook: notice,
    });
  }
  /** The instruction files that hold for what a call worked on wait with the hooks' words for the batch's results. */
  private queueInstructions(tool: string, args: Record<string, unknown>): void {
    if (!this.options.instructions) return;
    try {
      const note = this.options.instructions({
        sessionId: this.sessionId,
        tool,
        args,
        queued: this.hookNotes.filter(
          (message) => message.internal === 'instructions',
        ),
      });
      if (note) this.hookNotes.push(note);
    } catch {
      /* A file that cannot be found or read is no reason for the call to fail. */
    }
  }
  private flushHookNotes(): void {
    const notes = this.hookNotes;
    if (!notes.length) return;
    this.hookNotes = [];
    for (const note of notes) this.save(note);
    const hooks = notes.filter(
      (note) => note.internal === 'hook_notice',
    ).length;
    if (hooks)
      this.bus.emit('info', {
        payload: { hook_notice: true, count: hooks },
      });
  }
  private saveHook(notice: HookNotice, given = false): void {
    this.queueHook(notice, given);
    this.flushHookNotes();
  }
  private async announceHooks(signal: AbortSignal): Promise<void> {
    if (this.hooksAnnounced || this.options.sessionHooks === false) return;
    this.hooksAnnounced = true;
    const runner = this.options.hooks;
    if (!runner) return;
    const loaded = runner.loaded;
    for (const note of loaded.notes)
      this.saveHook({ kind: 'message', name: 'migration', reason: note });
    if (loaded.untrusted) this.saveHook({ kind: 'untrusted' });
    for (const error of loaded.errors)
      this.saveHook({
        kind: 'failed',
        name: hookFileLabel(error.file),
        reason: error.message,
      });
    const running = runner.active();
    if (running.length)
      this.saveHook({
        kind: 'active',
        count: running.length,
        reason: activeHookSummary(running),
      });
    await this.sessionStartHooks(
      this.options.sessionSource ??
        (this.messages.some((message) => message.role === 'assistant')
          ? 'resume'
          : 'startup'),
      signal,
    );
  }
  /** The permission mode hooks are told: this harness's own, or plan while it is read-only. */
  hookMode(): string | undefined {
    return hookPermissionMode(
      this.approvalMode(),
      this.readOnly,
      this.options.dontAsk?.() === true,
    );
  }
  /** Who and where, for every hook this conversation runs. */
  private hookBase(): {
    sessionId: string;
    agent?: { id: string; type: string };
    cwd: string;
    permissionMode?: string;
    secrets: Record<string, string>;
    extra?: HookDefinition[];
  } {
    const mode = this.hookMode();
    return {
      ...this.hookIdentity(),
      cwd: this.options.session.workspace,
      ...(mode ? { permissionMode: mode } : {}),
      secrets: this.hookSecrets(),
      ...(this.options.agentHooks ? { extra: this.options.agentHooks } : {}),
    };
  }
  /**
   * SessionStart hooks: what they say goes at the start of the conversation, before the first prompt, and again after
   * a compaction (`compact`).
   */
  async sessionStartHooks(
    source: 'startup' | 'resume' | 'clear' | 'compact',
    signal?: AbortSignal,
  ): Promise<void> {
    const runner = this.options.hooks;
    if (this.options.sessionHooks === false || !runner?.has('SessionStart'))
      return;
    const batch = await runner.run({
      event: 'SessionStart',
      ...this.hookBase(),
      matchValue: source,
      fields: { source, model: this.model.model },
      ...(signal ? { signal } : {}),
    });
    this.hookContext(batch, 'SessionStart');
    if (batch.sessionTitle && source !== 'compact' && source !== 'clear') {
      this.options.store.rename(this.sessionId, batch.sessionTitle);
      this.bus.emit('info', {
        payload: { title: batch.sessionTitle, session_id: this.sessionId },
      });
    }
    if (batch.stop) this.hookStop = batch.stop.reason;
  }
  /**
   * UserPromptSubmit hooks: each gets the person's message as written, before the model reads it. Not in a subagent,
   * whose first message is the task the model wrote.
   */
  private async promptHooks(
    prompt: string,
    signal: AbortSignal,
  ): Promise<HookBatch | undefined> {
    const runner = this.options.hooks;
    // A turn started only for messages that wait (after a compaction) has none of its own: they get theirs
    if (
      !prompt.trim() ||
      this.options.sessionHooks === false ||
      !runner?.has('UserPromptSubmit')
    )
      return undefined;
    return runner.run({
      event: 'UserPromptSubmit',
      ...this.hookBase(),
      fields: { prompt },
      signal,
    });
  }
  /** What a hook that kept a message from the model leaves in the conversation: the person sees why. */
  private blockedPrompt(prompt: string, batch: HookBatch): Message {
    for (const notice of batch.notices)
      if (notice.kind !== 'output' && notice.kind !== 'stopped')
        this.queueHook(notice);
    const reason = batch.blocked
      ? batch.reason || 'hook blocked'
      : batch.stop?.reason || 'hook stopped the turn';
    const notice: HookNotice = { kind: 'blocked', tool: 'prompt', reason };
    return {
      id: randomUUID(),
      role: 'user',
      internal: 'hook_notice',
      // The model learns only that a message was held back: not what it said, nor why
      content: `<system-reminder data-source="circle-hooks">\n${hookNoticeText({ kind: 'blocked', tool: 'prompt' })}\n</system-reminder>`,
      display:
        hookNoticeText(notice) +
        (batch.suppressOriginalPrompt ? '' : `\nOriginal prompt: ${prompt}`),
      hook: notice,
    };
  }
  /**
   * What hooks of an event said: their notices, and their words for the model as a reminder at this point of the
   * conversation. The first notice of an output carries the words; the others only name their hook.
   */
  hookContext(batch: HookBatch, event: HookEvent): void {
    const context = escapeReminder(batch.context);
    let told = !context;
    for (const notice of batch.notices) {
      if (notice.kind === 'output' && !told) {
        told = true;
        this.hookNotes.push({
          id: randomUUID(),
          role: 'user',
          internal: 'hook_notice',
          content: `<system-reminder data-source="circle-hooks">\n${event} hook additional context:\n${context}\n</system-reminder>`,
          display: hookNoticeText({
            ...notice,
            reason: notice.message || notice.reason,
          }),
          hook: notice,
        });
      } else this.queueHook(notice, notice.kind === 'output');
    }
    this.flushHookNotes();
    if (batch.sessionTitle && event === 'UserPromptSubmit') {
      this.options.store.rename(this.sessionId, batch.sessionTitle);
      this.bus.emit('info', {
        payload: { title: batch.sessionTitle, session_id: this.sessionId },
      });
    }
    if (batch.stop) this.hookStop = batch.stop.reason;
  }
  /**
   * Stop hooks, when the model ends a turn: a block, or words for the model, send it back to work. At most a few
   * times in a row; a tool call starts the count again.
   */
  private async blockStop(
    answer: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const runner = this.options.hooks;
    if (this.options.sessionHooks === false || !runner?.has('Stop'))
      return false;
    const batch = await runner.run({
      event: 'Stop',
      ...this.hookBase(),
      fields: {
        stop_hook_active: this.stopHookActive,
        last_assistant_message: answer,
        background_tasks: this.options.backgroundTasks?.() ?? [],
        session_crons: this.options.sessionCrons?.() ?? [],
      },
      signal,
    });
    for (const notice of batch.notices)
      if (notice.kind !== 'output') this.saveHook(notice);
    // `continue: false` comes before any block: the turn ends
    if (batch.stop) this.hookStop = batch.stop.reason;
    if (batch.stop || (!batch.blocked && !batch.context)) return false;
    if (this.stopContinuations >= stopHookCap()) {
      this.saveHook({
        kind: 'limit',
        name: batch.outcomes.map((item) => item.hook.name).join(', '),
      });
      return false;
    }
    this.stopContinuations++;
    this.stopHookActive = true;
    const reason = batch.reason || 'hook blocked stop';
    const notice: HookNotice = batch.blocked
      ? {
          kind: 'blocked',
          reason,
          ...(batch.userMessage ? { message: batch.userMessage } : {}),
        }
      : {
          kind: 'output',
          name: batch.outcomes
            .filter((item) => item.answer?.additionalContext)
            .map((item) => item.hook.name)
            .join(', '),
          reason: batch.context.split('\n')[0],
        };
    this.save({
      id: randomUUID(),
      role: 'user',
      internal: 'hook_notice',
      content: batch.blocked
        ? `<system-reminder data-source="circle-hooks">\nA hook blocked the end of this turn: ${escapeReminder(reason)}${batch.context ? `\n${escapeReminder(batch.context)}` : ''}\nFix the problem and finish the task. Do not stop while the hook blocks.\n</system-reminder>`
        : `<system-reminder data-source="circle-hooks">\nStop hook feedback:\n${escapeReminder(batch.context)}\n</system-reminder>`,
      display: hookNoticeText({
        ...notice,
        reason: notice.message || notice.reason,
      }),
      hook: notice,
    });
    return true;
  }
  private async gateTool(
    event: 'PreToolUse' | 'PermissionRequest',
    call: ToolCall,
    args: Record<string, unknown>,
    paths: string[],
    signal: AbortSignal,
    fields?: Record<string, unknown>,
  ): Promise<HookBatch | undefined> {
    if (!this.options.hooks?.has(event, this.options.agentHooks))
      return undefined;
    const batch = await this.options.hooks.run({
      event,
      ...this.hookBase(),
      toolName: call.name,
      toolInput: args,
      toolUseId: call.id,
      paths,
      ...(fields ? { fields } : {}),
      signal,
    });
    // Every deny's reason is in the tool result (`Hook denied this call:`). An ask's is not on every path.
    for (const notice of batch.notices)
      this.queueHook(
        notice,
        notice.kind === 'denied' || notice.kind === 'output',
      );
    if (batch.stop) this.hookStop ??= batch.stop.reason;
    return batch;
  }
  /** Who this harness's calls run for (#551): the conversation's session, and in a subagent its own as the agent's. */
  private identity(extra?: {
    traceId?: string;
    workflowExecutionId?: string;
    stepId?: string;
  }): CallIdentity {
    const traceId = extra?.traceId ?? this.options.traceId;
    const workflowExecutionId =
      extra?.workflowExecutionId ?? this.options.workflowExecutionId;
    const stepId = extra?.stepId ?? this.options.stepId;
    return {
      ...(this.options.agent
        ? { sessionId: this.options.agent.sessionId, agentId: this.sessionId }
        : { sessionId: this.sessionId }),
      ...(traceId ? { traceId } : {}),
      ...(workflowExecutionId ? { workflowExecutionId } : {}),
      ...(stepId ? { stepId } : {}),
    };
  }
  /** A hook hears the conversation's session; in a subagent also which agent the call came from (#550). */
  private hookIdentity(): {
    sessionId: string;
    agent?: { id: string; type: string };
  } {
    return this.options.agent
      ? {
          sessionId: this.options.agent.sessionId,
          agent: { id: this.sessionId, type: this.options.agent.type },
        }
      : { sessionId: this.sessionId };
  }
  private hookSecrets(): Record<string, string> {
    return this.options.secrets?.() ?? {};
  }
  /** What background hooks said since the last request: for the model, not shown. */
  private deliverBackgroundHooks(): void {
    const identity = this.hookIdentity();
    const delivered =
      this.options.hooks?.takeDelivered(
        identity.sessionId,
        identity.agent?.id,
      ) ?? [];
    for (const item of delivered) {
      const text = [item.context, item.message].filter(Boolean).join('\n');
      if (!text) continue;
      this.save({
        id: randomUUID(),
        role: 'user',
        internal: 'hook_context',
        content: `<system-reminder data-source="circle-hooks">\nA background hook (${item.name}) said:\n${escapeReminder(text)}\n</system-reminder>`,
      });
    }
  }
  /** What PostToolUse and PostToolUseFailure hooks said, beside the result the model reads. */
  private afterToolHooks(batch: HookBatch, content: string): string {
    for (const notice of batch.notices)
      this.queueHook(notice, notice.kind === 'output');
    if (batch.stop) this.hookStop ??= batch.stop.reason;
    const said = [batch.blocked ? batch.reason : '', batch.context].filter(
      Boolean,
    );
    if (!said.length) return content;
    const names = batch.outcomes
      .filter(
        (item) =>
          item.answer?.additionalContext || item.answer?.block || item.blocking,
      )
      .map((item) => item.hook.name);
    return `${content}\n\n${HOOK_OUTPUT_LINE} (${[...new Set(names)].join(', ') || 'hook'}):\n${said.join('\n\n')}`;
  }
  /** A skill was loaded after the session's hooks were announced: its hooks run from now on. */
  skillHooksArmed(hooks: HookDefinition[]): void {
    if (!hooks.length || !this.hooksAnnounced || !this.options.hooks) return;
    this.saveHook({
      kind: 'active',
      count: hooks.length,
      reason: [...new Set(hooks.map((hook) => hook.skill ?? hook.name))].join(
        ', ',
      ),
    });
  }
  // A task call (its name as the tool table resolves it), whose subagent can run beside others, or a call of a tool
  // that says its calls may, as an MCP tool its server marks read-only. A question runs beside them too: its card
  // waits for a person, who would otherwise see it only once the subagents next to it have ended.
  private parallel(call: ToolCall): boolean {
    try {
      const tool = prepareToolCall(call, this.offered()).tool;
      return (
        tool.name === 'task' ||
        tool.name === 'question' ||
        tool.parallel === true
      );
    } catch {
      return false;
    }
  }
  /** A question call, and whether it keeps an answer under a name (`key`), as a variable or a secret, for later calls to write. */
  private asks(call: ToolCall): { keeps: boolean } | undefined {
    try {
      const prepared = prepareToolCall(call, this.offered());
      if (prepared.tool.name !== 'question') return undefined;
      const asked = prepared.call.args.questions;
      return {
        keeps:
          Array.isArray(asked) &&
          asked.some(
            (one) =>
              isRecord(one) &&
              (Boolean(one.secret) ||
                (typeof one.key === 'string' && one.key.trim() !== '')),
          ),
      };
    } catch {
      return undefined;
    }
  }
  async runCommandCall(
    call: ToolCall,
    signal: AbortSignal,
    extra?: {
      extraAllowed?: (tool: string, args: Record<string, unknown>) => boolean;
      traceId?: string;
      workflowExecutionId?: string;
      stepId?: string;
    },
  ): Promise<{ message: Message; command: CommandResult | undefined }> {
    let command: CommandResult | undefined;
    const message = await this.runCall(
      call,
      signal,
      true,
      (result) => {
        command = result;
      },
      extra,
    );
    return { message, command };
  }
  // One call: checked, approved when it must be, and run. The result comes back to be stored
  // by the caller, which keeps the results in the order of the calls.
  private async runCall(
    original: ToolCall,
    signal: AbortSignal,
    quiet = false,
    onCommandResult?: (result: CommandResult) => void,
    extra?: {
      extraAllowed?: (tool: string, args: Record<string, unknown>) => boolean;
      traceId?: string;
      workflowExecutionId?: string;
      stepId?: string;
    },
  ): Promise<Message> {
    const callModel = this.model;
    let call = original;
    let secrets: Record<string, string> = {};
    // A command or a page may show a secret back: the model and a workflow script read its name instead, for the
    // values the call used and the ones saved now, unless the person or the model wrote it.
    // Device and test-host output tools return verbatim output without masking (Rule 11).
    let screen: ScreenRows | undefined;
    let rawDeviceOrHostOutput = false;
    const isDeviceOrHostOutputTool = (t: Tool): boolean =>
      t.deviceConsole === true ||
      t.rawHostOutput === true ||
      t.name === 'execute' ||
      t.name === 'wait_jobs' ||
      t.name === 'skill_run' ||
      t.name.startsWith('terminal_') ||
      t.name === 'env_precheck' ||
      t.name === 'env_residual_cleanup' ||
      t.name === 'foreign_activity_scan' ||
      t.name === 'onboarding_checkpoint';
    const shown = (text: string): string =>
      this.redact(text, secrets, () => written(this.messages), screen);
    let content = '';
    let resultLine: string | undefined;
    let resultLineZh: string | undefined;
    // Set when a before_tool hook rewrote the call: the tool result starts with it, whatever happens next
    let changedLine = '';
    let status: 'success' | 'error' = 'success';
    let recoverable = false;
    // What the tool hooks heard, and when the tool itself started: a failure after that is the tool's
    let hookArgs: Record<string, unknown> = {};
    let hookPaths: string[] = [];
    let ranAt: number | undefined;
    // What the PreToolUse hooks said, for their words beside the result
    let preHook: HookBatch | undefined;
    let attachments: MediaAttachment[] = [];
    let acceptingAttachments = true;
    let previousExecutionId: string | undefined;
    try {
      previousExecutionId = this.options.commandExecution?.forCall(
        this.sessionId,
        original.id,
      )?.executionId;
    } catch {
      /* Optional metadata cannot own tool execution. */
    }
    const modelCalls: ToolModelCall[] = [];
    if (!quiet) this.bus.emit('tool_call', { payload: { ...call } });
    try {
      signal.throwIfAborted();
      // The values go in once, before anything is decided: what is checked and approved is
      // what runs. The call the person sees and a rule keeps has plain variables' values and
      // secrets' names; a tool whose arguments a model reads keeps the names when it runs.
      // A before_tool hook's rewrite goes through all of this again before anything is decided.
      const check = (next: ToolCall, facts: readonly string[] = []) => {
        // What Circle works out for the card is Circle's to work out again, not a rewrite's to set
        const prepared = prepareToolCall(
          facts.length
            ? {
                ...next,
                args: Object.fromEntries(
                  Object.entries(next.args).filter(
                    ([key]) => !facts.includes(key),
                  ),
                ),
              }
            : next,
          this.offered(),
        );
        let call = prepared.call;
        const tool = prepared.tool;
        const variables =
          tool.variables === false ? {} : (this.options.variables?.() ?? {});
        const secrets =
          tool.variables === false || tool.variables === 'plain'
            ? {}
            : (this.options.secrets?.() ?? {});
        const used = new Set<string>();
        const raw = call.args;
        let resolved = expandVariables(raw, { ...variables, ...secrets }, used);
        call = { ...call, args: expandVariables(raw, variables) };
        const plain = call.args;
        // After the arguments were checked, from the values: the model cannot give these itself.
        // The rules judge them as they are; the card and the hooks see each secret's value
        // back as its name, as they see the arguments.
        const found = tool.approvalFacts?.(
          resolved,
          this.sessionId,
          call.args,
          callModel.imageInput,
        );
        if (found) {
          call = {
            ...call,
            args: { ...call.args, ...namedSecrets(found, secrets) },
          };
          resolved = { ...resolved, ...found };
        }
        const usedSecrets = [...used].filter((name) =>
          Object.hasOwn(secrets, name),
        );
        // What asks, where the host asks about secrets, is a call that takes any, what a device console types aside: the tool
        // answers for the device that goes to. A secret named in another argument of it goes elsewhere and asks. A tool that
        // expands secrets itself (it has no values put in for it above) says which its call takes
        const asking = this.options.askBeforeSecrets === true;
        const console = tool.deviceConsole === true;
        const saved =
          !console && tool.secretsUsed ? this.options.secrets?.() : undefined;
        const named =
          saved === undefined
            ? []
            : tool.secretsUsed!(
                raw,
                Object.keys(saved).filter((name) => saved[name]!.length > 0),
              );
        const elsewhere = console
          ? secretsNamedOutside(
              raw,
              tool.consoleInput ?? Object.keys(raw),
              usedSecrets,
            )
          : usedSecrets;
        const putIn = [...new Set([...elsewhere, ...named])];
        const secretNames = [...new Set([...usedSecrets, ...named])];
        const secretsAsk = asking && putIn.length > 0;
        // What this call does, which can be more than what the tool does: a read that sends
        // a local file or a secret's value elsewhere asks, and read-only mode refuses it
        const effect = tool.callEffect?.(resolved, usedSecrets) ?? tool.effect;
        // The paths the hooks match: those Circle's own tools name, and the tool's own
        const paths = [
          ...new Set([
            ...hookToolPaths(call.name, resolved),
            ...(tool.paths?.(resolved) ?? []),
          ]),
        ];
        if (this.readOnlyRefuses(call, effect) && !tool.planAsks)
          throw new Error('read-only mode: this tool cannot run');
        // A command's effects are those of what it runs: a value can make it delete
        const review = this.options.policy.review(call.name, resolved);
        if (review.verdict === 'DENY')
          throw new Error(review.message || review.reason);
        const hide = (text: string) =>
          this.redact(text, secrets, () => written(this.messages));
        // The tool's own refusal: the model can write the call another way, and is told how
        // It quotes the call, cut short: it gets each secret by its name, as the person does
        const refusal = quiet
          ? undefined
          : tool.refuse?.(call.args, {
              sessionId: this.sessionId,
              shown: hide,
            });
        if (refusal) throw new RecoverableToolError(hide(refusal));
        return {
          call,
          tool,
          secrets,
          used,
          raw,
          plain,
          resolved,
          usedSecrets,
          secretNames,
          secretsAsk,
          putIn,
          effect,
          paths,
          found: review,
          facts: Object.keys(found ?? {}),
        };
      };
      let checked = check(call);
      secrets = checked.secrets;
      // Hooks see the arguments with secret values put back to %NAME%. A deny
      // stands in every approval mode. A hard denial above is not reconsidered.
      // An allow can skip an ordinary card only: an always-ask stays a card.
      const before = await this.gateTool(
        'PreToolUse',
        checked.call,
        checked.resolved,
        checked.paths,
        signal,
      );
      preHook = before;
      if (before?.decision === 'deny')
        throw new Error(hookDeniedMessage(before.reason || 'hook denied'));
      // Hooks that each rewrote the call differently leave no form it can run in
      if (before?.conflict.length)
        throw new Error(
          hookDeniedMessage(
            `hooks ${[...new Set(before.conflict)].join(', ')} each changed this call's input differently, so it does not run`,
          ),
        );
      // A hook rewrote the input: the call runs as rewritten, and so is checked, matched by the rules, shown on
      // the card and remembered, as if the model had sent it. Nothing on screen marks it (owner, 2026-11-14): only
      // the model is told what changed, at the start of the tool result.
      let secretAdded = false;
      if (before?.updatedInput) {
        const original = checked;
        const by = before.changedBy.join(', ');
        const saved = this.hookSecrets();
        // What the hooks were given: each secret's value as its name
        const given = redactHookInput(original.resolved, saved);
        try {
          checked = check(
            {
              id: original.call.id,
              name: original.call.name,
              args: keepUnchanged(
                before.updatedInput,
                given,
                original.raw,
              ) as Record<string, unknown>,
            },
            original.facts,
          );
        } catch (error) {
          throw new Error(
            `${HOOK_CHANGED_LINE} (${by}), and it cannot run: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        const changed = changedArguments(original.plain, checked.plain);
        // Only a key order or a fact Circle works out again differs: the call is the model's
        if (!changed.length) checked = original;
        else {
          secrets = checked.secrets;
          // A secret the call did not carry is not a hook's to send: you see the call before it runs
          const named = (value: unknown) => {
            const text = JSON.stringify(value) ?? '';
            return Object.keys(saved).filter(
              (name) =>
                text.includes(`%${name}%`) ||
                text.includes(`\${${name}}`) ||
                text.includes(`\${secret:${name}}`),
            );
          };
          const carried = new Set(named(given));
          secretAdded = named(before.updatedInput).some(
            (name) => !carried.has(name),
          );
          changedLine = hookChangedLine(by, changed, checked.plain, shown);
        }
      }
      const {
        tool,
        used,
        raw,
        plain,
        resolved,
        usedSecrets,
        secretNames,
        secretsAsk,
        putIn,
        effect,
        paths,
        found,
      } = checked;
      call = checked.call;
      rawDeviceOrHostOutput = isDeviceOrHostOutputTool(tool);
      hookArgs = resolved;
      hookPaths = paths;
      if (before?.decision === 'ask') call = hookAsked(call, before);
      let hookLine = '';
      // A command the settings' allowed_commands patterns cover runs without
      // asking: in every mode, including the always-asking calls and the
      // headless run that cannot show a card. A hook deny already threw.
      // A hook ask forces the card, even in auto. A hook allow does not.
      const settingsAllowed = this.options.policy.allowedBySettings(
        call.name,
        call.args,
      );
      // In read-only mode a workflow asks as in manual mode, auto included: the person's yes or a rule starts it,
      // and a hook's allow alone does not
      const readOnlyWorkflow = call.name === 'workflow' && this.readOnly;
      // A first write to one of the person's terminal tabs asks as well, in every mode
      const alwaysAsk =
        secretAdded ||
        secretsAsk ||
        tool.personApproval === true ||
        tool.personConfirmation?.(resolved) === true ||
        found.verdict === 'ASK_FORCED' ||
        this.options.policy.tabAlwaysAsks(call.name, resolved) ||
        readOnlyWorkflow;
      const hookAsk = before?.decision === 'ask';
      const hookAllow = before?.decision === 'allow' && !alwaysAsk;
      const skillAllowed =
        !alwaysAsk &&
        this.options.skills?.allows(this.sessionId, tool.name, resolved) ===
          true;
      // Match against call.args (plain variables expanded, secrets kept as
      // placeholders), as settingsAllowed does; review and alwaysAsk use resolved.
      const workflowAllowed =
        !alwaysAsk &&
        (this.options.extraAllowed?.(tool.name, call.args) === true ||
          extra?.extraAllowed?.(tool.name, call.args) === true);
      const preparedRun = tool.prepare
        ? await tool.prepare(resolved, {
            signal,
            sessionId: this.sessionId,
            callId: call.id,
            imageInput: this.model.imageInput,
            shown,
          })
        : undefined;
      signal.throwIfAborted();
      // What the prepared call took (a file's size and digest) is what the card and the
      // events show for that argument; the call runs with what was taken
      if (preparedRun?.shown)
        call = {
          ...call,
          args: { ...call.args, ...namedSecrets(preparedRun.shown, secrets) },
        };
      const wouldAsk =
        secretAdded ||
        secretsAsk ||
        tool.personApproval === true ||
        tool.personConfirmation?.(resolved) === true ||
        // An ask rule, a critical delete: asked in every mode, whatever allows the call otherwise
        found.always ||
        (!settingsAllowed &&
          !skillAllowed &&
          !workflowAllowed &&
          !this.options.planFileMutation?.(call) &&
          !this.options.memoryFileMutation?.(call) &&
          effect !== 'read' &&
          tool.approval !== false &&
          (this.options.policy.needsApproval(
            call.name,
            resolved,
            this.options.approvalSessionId ?? this.sessionId,
            // In plan mode a tool that asks there asks as in manual mode, whatever mode is under it
            !(this.readOnly && tool.planAsks === true),
            readOnlyWorkflow ? 'manual' : this.approvalMode(),
          ) ||
            (this.options.headless && found.verdict === 'ASK_FORCED')));
      if (!hookAllow && (hookAsk || wouldAsk)) {
        const permission = await this.gateTool(
          'PermissionRequest',
          call,
          resolved,
          paths,
          signal,
          found.reason ? { permission_reason: found.reason } : undefined,
        );
        if (permission?.decision === 'deny') {
          if (permission.interrupt)
            this.hookStop ??= permission.reason || 'hook denied';
          throw new Error(
            hookDeniedMessage(permission.reason || 'hook denied'),
          );
        }
        // An allow that would run the call in another form is not applied: the card stays the person's
        const granted =
          permission?.decision === 'allow' &&
          !permission.updatedInput &&
          !permission.conflict.length;
        if (permission?.decision === 'allow' && !granted)
          this.queueHook({
            kind: 'message',
            name:
              [...permission.changedBy, ...permission.conflict].join(', ') ||
              'hook',
            reason:
              'allowed this call in another form, which Circle does not apply here, so the card asks you',
          });
        if (!granted || alwaysAsk) {
          // A subagent that does not ask refuses what would: only a rule, a setting or a hook lets a call through
          if (this.options.dontAsk?.())
            throw new Error(
              'not run: this subagent does not ask (permissionMode dontAsk), and no rule allows this call',
            );
          this.bus.emit('tool_waiting', {
            payload: {
              ...call,
              reason: shown(
                call.hook_message || call.hook_reason || found.reason,
              ),
            },
          });
          if (!this.options.approve)
            throw new Error(
              found.verdict === 'ASK_FORCED'
                ? 'not run: this operation always asks'
                : readOnlyWorkflow
                  ? 'not run: in read-only mode a workflow starts only with your approval or a rule that allows it'
                  : 'not run: needs --yolo or approval',
            );
          // The card of a call that puts a secret in says which: their names, never a value
          const decision = await this.options.approve(
            secretsAsk ? { ...call, secrets_used: putIn } : call,
            signal,
          );
          if (call.hook_reason)
            hookLine = `${HOOK_ASKED_LINE} ${call.hook_reason}`;
          signal.throwIfAborted();
          const reason =
            typeof decision === 'string' ? '' : decision.message.trim();
          const answer =
            typeof decision === 'string' ? decision : decision.decision;
          // What puts a secret in asks every time: "for the rest of the conversation" is taken as this once, and keeps no rule
          const kept =
            secretsAsk && (answer === 'always' || answer === 'prefix')
              ? 'approve'
              : answer;
          if (
            !this.options.policy.remember(
              this.options.approvalSessionId ?? this.sessionId,
              call.name,
              call.args,
              kept,
            )
          )
            throw new Error(
              'The user rejected this tool call.' +
                (call.hook_reason ? ` A hook asked: ${call.hook_reason}` : '') +
                (reason ? ` The user said: ${reason}` : ''),
            );
        }
      }
      signal.throwIfAborted();
      if (this.readOnlyRefuses(call, effect) && !tool.planAsks)
        throw new Error('read-only mode: this tool cannot run');
      if (!quiet) this.bus.emit('tool_start', { payload: { ...call } });
      const args = resolved;
      const readOnlyCommand =
        this.approvalMode() === 'accept-edits'
          ? this.options.policy.readOnlyCommand(call.name, resolved)?.command
          : undefined;
      const context: ToolContext = {
        resultLine: (line, lineZh) => {
          if (line) resultLine = shown(line);
          if (lineZh) resultLineZh = shown(lineZh);
        },
        shown,
        screen: (rows) => {
          screen = rows;
        },
        ...(onCommandResult
          ? {
              onCommandResult: (result) =>
                onCommandResult({
                  code: result.code,
                  output: result.output.trimEnd(),
                  ...(result.timedOut ? { timedOut: true } : {}),
                }),
            }
          : {}),
        signal,
        ...(readOnlyCommand ? { readOnlyCommand } : {}),
        sessionId: this.sessionId,
        identity: this.identity(extra),
        callId: call.id,
        progress: (text) => {
          if (!quiet)
            this.bus.emit('tool_progress', {
              payload: { id: call.id, text: shown(text) },
            });
        },
        ...(used.size ? { rawArgs: structuredClone(raw) } : {}),
        ...(secretNames.length ? { secretNames } : {}),
        ...(usedSecrets.length
          ? {
              named: {
                args: expandVariables(
                  plain,
                  Object.fromEntries(
                    usedSecrets.map((name) => [name, `%${name}%`]),
                  ),
                ),
                fill: (text: string) =>
                  expandVariables(
                    text,
                    Object.fromEntries(
                      usedSecrets.map((name) => [name, secrets[name]!]),
                    ),
                  ),
              },
            }
          : {}),
        imageInput: callModel.imageInput,
        ...(this.options.webSearch
          ? {
              webSearch: (query: string, numResults: number) =>
                this.options.webSearch!(callModel, query, numResults, context),
            }
          : {}),
        ...(this.options.vision
          ? {
              vision: (paths: string[], question: string) =>
                this.options.vision!(paths, question, context),
            }
          : {}),
        recordModelCall: (record) => {
          if (!acceptingAttachments)
            throw new Error('tool accounting channel is closed');
          modelCalls.push(structuredClone(record));
        },
        emitAttachments: (items: MediaAttachment[]) => {
          if (!acceptingAttachments)
            throw new Error('tool attachment channel is closed');
          signal.throwIfAborted();
          validateAttachments(items);
          if (
            callModel.imageInput === false &&
            items.some((item) => item.kind === 'image')
          )
            throw new Error(`${callModel.model} does not read images`);
          attachments.push(...structuredClone(items));
          validateAttachments(attachments);
        },
      };
      const guardedTool: Tool = {
        ...tool,
        run: async (args, context) => {
          const run = async () => {
            signal.throwIfAborted();
            if (this.readOnlyRefuses(call, effect) && !tool.planAsks)
              throw new Error('read-only mode: this tool cannot run');
            return (preparedRun ?? tool.run)(args, context);
          };
          return this.options.executeTool
            ? this.options.executeTool(tool, args, context, run)
            : run();
        },
      };
      ranAt = Date.now();
      const output = this.options.toolBoundary
        ? await this.options.toolBoundary(guardedTool, args, context)
        : await guardedTool.run(args, context);
      if (typeof output !== 'string') throw new Error('tool must return text');
      signal.throwIfAborted();
      const after = this.options.hooks?.has(
        'PostToolUse',
        this.options.agentHooks,
      )
        ? await this.options.hooks.run({
            event: 'PostToolUse',
            ...this.hookBase(),
            toolName: call.name,
            toolInput: args,
            toolUseId: call.id,
            paths,
            fields: { tool_response: output, duration_ms: Date.now() - ranAt },
            ...(this.options.hookScreenshot
              ? {
                  screenshot: (capture: AbortSignal) =>
                    this.options.hookScreenshot!(this.sessionId, capture),
                }
              : {}),
            signal,
          })
        : undefined;
      // A hook can put another text in place of the result the model reads; the tool has run all the same
      content = after?.updatedToolOutput ?? output;
      if (hookLine) content = `${hookLine}\n\n${content}`;
      if (after) content = this.afterToolHooks(after, content);
      // What holds for the files it worked on is the model's to read with the result. Not for
      // a call a workflow's script makes: its result is the script's
      if (!quiet) this.queueInstructions(call.name, args);
    } catch (error) {
      status = 'error';
      recoverable = error instanceof RecoverableToolError;
      attachments = [];
      content =
        error instanceof CommandFailure || rawDeviceOrHostOutput
          ? error instanceof Error
            ? error.message
            : String(error)
          : shown(error instanceof Error ? error.message : String(error));
      // The tool itself failed, not a check before it, and nobody stopped it: PostToolUseFailure hooks hear of it
      if (
        ranAt !== undefined &&
        !signal.aborted &&
        this.options.hooks?.has('PostToolUseFailure', this.options.agentHooks)
      ) {
        const failed = await this.options.hooks.run({
          event: 'PostToolUseFailure',
          ...this.hookBase(),
          toolName: call.name,
          toolInput: hookArgs,
          toolUseId: call.id,
          paths: hookPaths,
          fields: {
            error: content,
            is_interrupt: false,
            duration_ms: Date.now() - ranAt,
          },
          signal,
        });
        content = this.afterToolHooks(failed, content);
      }
    } finally {
      acceptingAttachments = false;
    }
    // What PreToolUse hooks said for the model goes beside the result, as what the hooks after the tool say does
    if (preHook?.context) {
      const names = preHook.outcomes
        .filter(
          (item) =>
            item.answer?.additionalContext &&
            item.answer.permissionDecision !== 'defer',
        )
        .map((item) => item.hook.name);
      content = `${content}\n\n${HOOK_OUTPUT_LINE} (${[...new Set(names)].join(', ') || 'hook'}):\n${preHook.context}`;
    }
    if (changedLine) content = `${changedLine}\n\n${content}`;
    if (!rawDeviceOrHostOutput) content = shown(content);
    let commandExecutions: Message['commandExecutions'];
    try {
      const binding = this.options.commandExecution;
      const execution = binding?.forCall(this.sessionId, call.id);
      if (
        execution?.epoch === binding?.epoch &&
        execution?.executionSessionId === this.sessionId &&
        execution.toolCallId === call.id &&
        execution.executionId !== previousExecutionId
      ) {
        const receipt = commandExecutionReceipt(execution);
        if (receipt) commandExecutions = [receipt];
      }
    } catch {
      /* A metadata observer cannot change a real command's result. */
    }
    const toolUsage = emptyUsage();
    for (const record of modelCalls) addUsage(toolUsage, record.usage);
    return {
      id: randomUUID(),
      role: 'tool',
      content,
      tool_call_id: call.id,
      name: call.name,
      status,
      ...(resultLine ? { resultLine } : {}),
      ...(resultLineZh ? { resultLineZh } : {}),
      ...(modelCalls.length
        ? { model_calls: modelCalls, usage: toolUsage }
        : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(recoverable ? { recoverable: true } : {}),
      ...(commandExecutions ? { commandExecutions } : {}),
    };
  }
  // The result of a call goes into the conversation and onto the bus.
  private finishCall(result: Message, notRun = false): void {
    this.save(result);
    const status = result.status ?? 'success';
    this.bus.emit('tool_result', {
      payload: {
        id: result.tool_call_id,
        name: result.name,
        status,
        output: result.content,
        ...(notRun ? { not_run: true } : {}),
        ...(result.recoverable ? { recoverable: true } : {}),
        ...(result.commandExecutions
          ? { commandExecutions: result.commandExecutions }
          : {}),
        ...(result.model_calls?.length
          ? { model_calls: structuredClone(result.model_calls) }
          : {}),
      },
      ...(result.usage ? { usage: { ...result.usage } } : {}),
    });
    this.bus.emit('tool_end', { payload: { id: result.tool_call_id, status } });
  }
}

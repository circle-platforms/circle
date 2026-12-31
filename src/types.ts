import type { ScreenRows } from './secrets.js';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  raw_args?: string;
  argument_error?: string;
  /**
   * A Chat Completions call's `extra_content` as the endpoint sent it: Gemini signs the
   * first call of each step there (`google.thought_signature`) and refuses the turn's next
   * request without it. Sent back as it came, only to the connection `thinking_scope` names.
   * A step the harness rewrote for privacy carries `UNSIGNED_GEMINI_CALL` instead.
   */
  extra_content?: Record<string, unknown>;
  /** Set when a hook asked for a decision. Not part of what the model sent. */
  hook_reason?: string;
  /** What a hook that asked wrote for the person (`user_message`). Shown on the card, never sent to the model. */
  hook_message?: string;
  /**
   * Set on the call a person is asked about when it puts saved secrets in (HarnessOptions.askBeforeSecrets): their names,
   * for the card to say which. Never a value, and not part of what the model sent.
   */
  secrets_used?: string[];
}
/**
 * The thought signature Google documents for a call its API did not write: Gemini accepts
 * the step without a thought to replay.
 */
export const UNSIGNED_GEMINI_CALL = 'skip_thought_signature_validator';
export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens?: number;
  cache_write_1h_tokens?: number;
  /**
   * Input tokens included above that a stopped turn estimated. Not stored on a
   * message: `stats` fills it when it adds an interrupted reply.
   */
  estimated_input_tokens?: number;
  /** Output tokens included above that a stopped turn estimated. */
  estimated_output_tokens?: number;
  /** Input tokens whose endpoint omitted cache fields. Filled by `stats`. */
  cache_unreported_input?: number;
}
/** A model request made inside a tool, retained with that tool's result. */
export interface ToolModelCall {
  model: string;
  usage: Usage;
  cost?: import('./pricing.js').PriceReceipt;
  search_requests?: number;
}
/** Provider completion evidence. Absent on older history and custom models. */
export interface ModelCompletion {
  reason:
    | 'stop'
    | 'tool_calls'
    | 'length'
    | 'filter'
    | 'pause'
    | 'missing'
    | 'unknown';
  provider_reason?: string;
  output_limit?: number;
  client_stop?: 'repetition';
}
/** One instruction file given to the model after a tool call, and why. */
export interface InstructionLoad {
  path: string;
  /** Yours whatever the folder, the project's, or the project's on this machine alone. */
  scope: 'user' | 'project' | 'local';
  /**
   * It is in a folder below the workspace that the tool worked in, a rule whose patterns name
   * the file the tool worked on, or a file one of those imports.
   */
  reason: 'nested_traversal' | 'path_glob_match' | 'include';
  /** The file the tool worked on. */
  trigger: string;
  /** A rule's patterns: the first of them, and how many more it has. */
  globs?: string[];
  moreGlobs?: number;
  /** The file that imports it. */
  parent?: string;
  bytes: number;
  /** Cut at the cap: the model has its first part and was told to read the rest. */
  truncated: boolean;
  /** Named to the model without its text, because the files of one message were too much together. */
  omitted?: boolean;
}
export interface Message {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  model?: string;
  request_model?: string;
  /** The thinking depth that the request for this answer carried, where it carried one. */
  request_effort?: string;
  request_budget?: import('./request_budget.js').RequestBudgetSnapshot;
  content: string;
  /** A desktop host-authored notice; content itself remains unchanged in history. */
  runtimeNotice?: import('./runtime_notice.js').GitHubRuntimeNotice;
  /** A deterministic hook's transcript line. The model reads `content`, not this. */
  hook?: import('./hooks.js').HookNotice;
  attachments?: MediaAttachment[];
  /** Where `content` holds the text of the files that the prompt names with `@`, and their paths. */
  inlined?: { start: number; end: number; paths: string[] };
  shell?: { id?: string; command: string; output: string; exit_code: number };
  thinking?: string;
  /**
   * The field of a Chat Completions stream that `thinking` came in, when it is not
   * `reasoning_content`. It goes back in the same one: an endpoint knows its own name for it.
   */
  thinking_field?: 'reasoning';
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  status?: 'success' | 'error';
  display?: string;
  resultLine?: string;
  resultLineZh?: string;
  jobDetails?: string;
  /** Long pastes that `display` shows folded as `[Pasted text #N]`, by number. */
  pastes?: Record<string, string>;
  provider_content?: unknown[];
  /**
   * Responses API reasoning items with their encrypted content, replayed to the same
   * connection so a reasoning model keeps its chain across tool calls (`store: false`).
   * Never shown and never sent to another connection; `thinking_scope` says whose they are.
   */
  reasoning_items?: unknown[];
  /**
   * The Responses API's channel for an assistant message: `commentary` for a short
   * update while the model works (often before a tool call), `final_answer` for its
   * answer. Sent back as it came, since the model reads it on the next request.
   */
  phase?: 'commentary' | 'final_answer';
  /** Opaque API/key/model identity for replaying signed thinking; never a credential. */
  thinking_scope?: string;
  usage?: Usage;
  cost?: import('./pricing.js').PriceReceipt;
  /** Seconds the model spent thinking before the answer text, kept across a restart. */
  thinking_seconds?: number;
  /** This assistant message is the partial reply saved when the turn was stopped. */
  interrupted?: boolean;
  /**
   * False when this call's endpoint omitted cache fields. A reported zero stays
   * `cache 0.0%`; a missing field is `cache N/A`, the same as a stop.
   */
  cache_reported?: boolean;
  model_calls?: ToolModelCall[];
  internal?: string;
  /**
   * The instruction files an `internal: 'instructions'` message gives the model: read when a
   * tool worked on a file they hold for. Which files a conversation was given this way is read
   * from these, so that none is given twice while its message is still in the conversation.
   */
  instructions?: InstructionLoad[];
  /**
   * On an `internal: 'instructions'` message with nothing in it: the files given before it no
   * longer count as given. The person asked for the files to be read again, or agreed to files
   * from outside the project, so each comes again when the model next works where it holds.
   */
  instructionsReset?: boolean;
  truncated?: boolean;
  completion?: ModelCompletion;
  recoverable?: boolean;
  /** Host-recorded bounded command facts; never a claim of arbitrary tree cleanup. */
  commandExecutions?: import('./command_process.js').CommandExecutionReceipt[];
}
export type Effect = 'read' | 'write' | 'execute' | 'unknown';
/**
 * What `prepare` returns: the call to run with what it took before the approval. `shown`
 * says what that is, by argument, in place of what the model wrote, for the approval card
 * and the call's events: a file's path, size and digest where its bytes go to the tool.
 */
export type PreparedRun = Tool['run'] & { shown?: Record<string, unknown> };
export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  effect: Effect;
  approval?: boolean;
  /** Person confirmation is mandatory, including auto mode and hook allows. */
  personApproval?: boolean;
  /** Per-call predicate requiring person confirmation based on resolved arguments. */
  personConfirmation?: (args: Record<string, unknown>) => boolean;
  /** Its calls may run side by side with the other calls of a reply that may: a task, or a tool that only reads. */
  parallel?: boolean;
  /**
   * Read-only and plan mode do not refuse its calls: they ask, as in manual mode, unless a rule allows them. An MCP
   * server's tools, whose effects Circle cannot see.
   */
  planAsks?: boolean;
  /** Remove rejected sensitive proposals before durable history/events; must not publish data. */
  privacy?: (call: ToolCall) => ToolCall;
  /** False keeps the tool from subagents: it belongs to the conversation the user sees. */
  subagents?: boolean;
  /**
   * The tool types into a device console, the one place a saved secret's value goes in without a question of the harness's own when
   * the host asks about every other (HarnessOptions.askBeforeSecrets): a console asks the person for the host key of a device it has
   * not met, and what it types goes to that device only. The tool answers for the device itself: a console that has no host key to
   * trust (Telnet) is typed a saved secret only after the person agreed to that secret on that device.
   */
  deviceConsole?: boolean;
  /** Output comes from a device, test host, or local pack script and reaches the model verbatim (Rule 11). */
  rawHostOutput?: boolean;
  /**
   * For a tool marked `deviceConsole`: the arguments it types into the console. A secret named in any other argument (a host to
   * connect to, a login name) goes somewhere else than the console and asks like any other call that puts one in. Every argument
   * when it says nothing.
   */
  consoleInput?: readonly string[];
  /**
   * For a tool that expands saved secrets itself, and has `variables` set to false for that: the names, among `known`, of the
   * secrets a call with these arguments puts in, so that the host that asks about every call that puts one in finds them.
   */
  secretsUsed?: (
    args: Record<string, unknown>,
    known: readonly string[],
  ) => string[];
  /**
   * False: %NAME% in its arguments stays as written. File writers set it, so what they put on
   * disk keeps the reference and never a secret's value. `plain`: plain variables' values go
   * in, secrets stay %NAME%, for a tool whose arguments become a model's input or the
   * conversation's (a subagent's task, a question, the todo list).
   */
  variables?: boolean | 'plain';
  /**
   * What the tool knows of a call that the model did not say, such as the site a browser
   * action acts on: added to the call's arguments before the approval, so the rules and
   * the card go by it, and checked again by the tool when it runs. `args` hold the values
   * as the call will run, secrets included; `shown` hold them as the card shows them,
   * with each secret still `%NAME%`, for a fact that quotes what the model wrote.
   * `imageInput` is whether the model the call is for reads images, as in ToolContext.
   */
  approvalFacts?: (
    args: Record<string, unknown>,
    sessionId: string,
    shown?: Record<string, unknown>,
    imageInput?: boolean,
  ) => Record<string, unknown> | undefined;
  /**
   * The local files a call names in arguments other than the ones Circle's own file tools use
   * (`file_path`, `path`, `file`, `paths`, a patch's files), such as an MCP tool's file
   * parameters: hook path globs match these too.
   */
  paths?: (args: Record<string, unknown>) => string[];
  /**
   * The effect of one call where it is more than the tool's, from the arguments it runs with
   * and the names of the secrets whose values went into them: a call of an MCP tool its server
   * says only reads is no read when it sends the server a local file or a secret's value. A
   * call that is no read asks as other calls do, and read-only mode refuses it.
   */
  callEffect?: (
    args: Record<string, unknown>,
    secrets: readonly string[],
  ) => Effect;
  /**
   * Why this call is not run, for the model, when the tool itself refuses it: asked before
   * the hooks and the approval, so nothing is approved and then refused. Nothing otherwise.
   * `args` has the plain variables' values and the secrets' names, not their values.
   */
  refuse?: (
    args: Record<string, unknown>,
    context: Pick<ToolContext, 'sessionId' | 'shown'>,
  ) => string | undefined;
  /** Snapshot authorized inputs before waiting for approval; never perform writes here. */
  prepare?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<PreparedRun>;
  run(args: Record<string, unknown>, context: ToolContext): Promise<string>;
}
export interface CommandResult {
  code: number | null;
  output: string;
  timedOut?: boolean;
}
export interface ToolContext {
  /** A text as the model reads it, for a tool that gives a part of one: a saved secret is looked for before the cut. */
  shown?: (text: string) => string;
  /** Called by a tool whose result shows a screen: its edge can break a saved secret in two. */
  screen?: (screen: ScreenRows) => void;
  onCommandResult?: (result: CommandResult) => void;
  signal: AbortSignal;
  readOnlyCommand?: string;
  sessionId: string;
  /**
   * Who the call runs for, as hooks, MCP servers and child processes are told (#550, #551): the conversation's
   * session, and in a subagent that agent's own (`sessionId` above) as `agentId`.
   */
  identity?: import('./sandbox.js').CallIdentity;
  /** The call being run: a request the tool raises can be shown under it. */
  callId?: string;
  /** The secrets whose values went into this call's arguments, by name. */
  secretNames?: string[];
  /** The arguments as the model wrote them, with %NAME% where a variable went. */
  rawArgs?: Record<string, unknown>;
  /**
   * Where secrets went into the call: its arguments with `%NAME%` for each, and what puts the
   * values into a text of them. For a tool that takes an argument apart at its signs: a sign in
   * a value is none, and a part of a value would not be known for one.
   */
  named?: { args: Record<string, unknown>; fill: (text: string) => string };
  resultLine?: (line: string | undefined, lineZh?: string) => void;
  emitAttachments?: (attachments: MediaAttachment[]) => void;
  /** Whether the model in use reads images: false when it is known not to. */
  imageInput?: boolean;
  /**
   * Describes image files with the run's configured side vision model; undefined when
   * none is configured.
   */
  vision?: (
    paths: string[],
    question: string,
  ) => Promise<{ model: string; text: string }>;
  /** Bound to this harness's model and connection, including child harnesses. */
  webSearch?: (query: string, numResults: number) => Promise<string>;
  recordModelCall?: (call: ToolModelCall) => void;
  /** Says how far the call has come, on its row while it runs: what an MCP server reports (#554). */
  progress?: (text: string) => void;
}
export interface MediaAttachment {
  kind: 'image' | 'document';
  mime_type:
    'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/pdf';
  filename: string;
  data: string;
  sha256: string;
}
export interface ModelRequest {
  system: string;
  messages: Message[];
  tools: Tool[];
  signal: AbortSignal;
  token: (text: string, thinking?: boolean) => void;
  progress?: (
    kind: 'connected' | 'keepalive' | 'text' | 'thinking' | 'tool' | 'usage',
  ) => void;
  /** Only the outstanding provider request counts toward a child agent's silence window. */
  retryWait?: (waiting: boolean) => void;
  notice?: (event: ModelNotice) => void;
  /** Wait this many times the configured request timeout for the answer to start. */
  timeoutScale?: number;
  /** A workflow's agent sends it: an outage is waited out (`workflowPatienceMs`). */
  unattended?: boolean;
  /**
   * Thinking depth for this request only. A side request (a session title) uses it so the
   * turn's depth stays put. `''` asks for no thinking on this request.
   */
  effort?: string;
  /** Output cap for this request only. A session title asks for a short reply. */
  maxTokens?: number;
  /**
   * Names the conversation to an endpoint that routes requests by it, so each step reaches
   * the machine that cached the one before: OpenAI's `prompt_cache_key` in the body and, on
   * the Responses protocols, the `session_id` and `x-client-request-id` headers, which are
   * what its plan route goes by.
   */
  cacheKey?: string;
  /**
   * The conversation a request belongs to that is no step of it, such as its title: for an
   * endpoint that asks for the conversation of every request. `cacheKey` stands for it elsewhere.
   */
  conversation?: string;
  /**
   * Names the turn the request is a step of. An endpoint that hands out a sticky-routing
   * token with an answer (`x-codex-turn-state`) gets it back with the later requests of the
   * same turn of the same conversation, and with no other request.
   */
  turn?: string;
  /** Enforce the complete provider frame budget after extension/protocol transforms. */
  enforceBudget?: boolean;
  /** Shared with compaction-level recovery; ordinary model retry policy is unchanged. */
  recovery?: import('./request_budget.js').RecoveryBudget;
  /** Usage snapshots are cumulative for one physical attempt, never deltas. */
  observeAttempt?: (event: {
    id: string;
    phase: 'start' | 'usage' | 'end';
    budget?: import('./request_budget.js').RequestBudgetSnapshot;
    usage?: Usage;
    cacheReported?: boolean;
    completion?: ModelCompletion;
  }) => void;
}
export interface ModelNotice {
  event: string;
  [key: string]: unknown;
}
export interface ModelResponse {
  message: Message;
  usage: Usage;
  /** False when an endpoint supplied no usage receipt, not a reported zero. */
  usageReported?: boolean;
}
export interface ChatModel {
  model: string;
  contextWindow?: number;
  outputBudget?: number;
  /** The part of the output that it thinks in, where its endpoint takes that as a number of its own. */
  thinkingBudget?: number;
  inputLimit?: number;
  outputLimit?: number;
  /** Opaque connection/model identity; never an API key or URL in a prompt. */
  budgetIdentity?: string;
  /** The multiplier this connection's usage receipts give Circle's estimate; none before a receipt. */
  inputEstimateFactor?: number;
  /** The same for a request of this estimate, from the receipts of requests of comparable size. */
  estimateFactorFor?: (estimate: number) => number | undefined;
  /**
   * An endpoint reported `input` tokens for a request Circle estimated at `estimate`. Not
   * `whole` when it did not say what it read from its cache: the count may then be of the rest
   * alone, and can raise what the estimate is multiplied by but not lower it. `finished` is
   * the reasoning of finished turns in the request, which the endpoint may leave out.
   */
  noteInputReceipt?: (
    estimate: number,
    input: number,
    whole?: boolean,
    finished?: import('./request_budget.js').FinishedReasoning,
  ) => void;
  /**
   * The endpoint refused a request of this many input tokens, as Circle measures them, as
   * too long for its context. The model holds no larger a context from then on.
   */
  noteContextRefusal?: (input: number) => void;
  estimateInput?: (
    request: import('./request_budget.js').RequestFrame,
  ) => number;
  modelFacts?: import('./model_catalog.js').ModelFacts;
  /** Whether the model reads images: false when it is known not to, undefined when unknown. */
  imageInput?: boolean;
  /**
   * True when `complete` may be called beside the turn (a session title) without consuming
   * the reply the turn is waiting for. Scripted models leave this unset.
   */
  sideRequests?: boolean;
  /**
   * Awaited before a step is measured: what the model holds, and how it is asked, can have to be
   * read from the service first.
   */
  ready?: (signal: AbortSignal) => Promise<void>;
  /** Emits physical attempt and usage observations, including transport retries. */
  reportsAttempts?: boolean;
  complete(request: ModelRequest): Promise<ModelResponse>;
}
export const emptyUsage = (): Usage => ({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
});
export function addUsage(target: Usage, source: Usage): void {
  for (const key of [
    'input_tokens',
    'output_tokens',
    'cache_read_tokens',
    'cache_write_tokens',
    'cache_write_1h_tokens',
  ] as const) {
    if (source[key] !== undefined)
      target[key] = (target[key] ?? 0) + source[key]!;
  }
}
/** Deterministically orders tool definitions by name so request prefixes stay cache-stable. */
export function sortTools<T extends { name: string }>(
  tools: readonly T[],
): T[] {
  return [...tools].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
}

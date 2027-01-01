import { prepareKnowledgeShare } from './knowledge/sharing.js';
import {
  requirementFromDiscovery,
  requirementFromTaskPacksResult,
  type CircleVersionRequirement,
} from './circle_version_gate.js';
import { VERSION } from './version.js';
import { compareVersions } from './version.js';
import {
  deferredKnowledgeTool,
  knowledgeToolsWanted,
} from './knowledge/tools.js';
import { KnowledgeService, type KnowledgeAccess } from './knowledge/service.js';
import { createHash, randomUUID } from 'node:crypto';
import type { GitHubConnectionBackend } from './github_connection.js';
import { basename, join, dirname, isAbsolute, resolve } from 'node:path';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import {
  resolveServer,
  SKILL_DATA_FOLDER,
  SKILLS_ROOT,
  syncServerLocalTools,
  type PackSync,
  type SyncServerLocalToolsResult,
} from './local_skills.js';
import { packTool, readPackTools } from './pack_tools.js';
import type {
  ChatModel,
  CommandResult,
  Message,
  PreparedRun,
  ToolCall,
  MediaAttachment,
} from './types.js';
import { GatewayModel, EFFORT_LEVELS, defaultEffort } from './model.js';
import { connectionKey } from './chatgpt_plan.js';
import { OPENCODE_PROTOCOL } from './protocols.js';
import { wrapModelCompletion } from './model_wrapper.js';
import { WebSearchService } from './websearch_service.js';
import type { NativeSearchConnection } from './native_websearch.js';
import {
  CheckpointStore,
  readAgentMeta,
  type ContextState,
  type Session,
  type SubagentMeta,
} from './checkpoint_store.js';
import { requestBudget, resolveBudget, contentHash } from './request_budget.js';
import { atContextNoticeThreshold } from './middleware/context_notice.js';
import {
  occupiedSessionMessage,
  SessionOccupiedError,
} from './session_lock.js';
import {
  defaultPolicy,
  DEFAULT_CREDENTIAL_FILES,
  judgingRuleTools,
  type ApprovalMode,
  type SessionMode,
} from './approvals.js';
import { ruleNames, ruleSources, ruleWhere } from './approval_rules.js';
import { newTraceId, Sandbox, WORKFLOW_RUNS_FOLDER } from './sandbox.js';
import type { ProcessConfinement } from './confinement.js';
import { EditorBridge } from './editor_bridge.js';
import { buildTools, type Todo } from './tools.js';
import { browserToolsWanted } from './browser/tools.js';
import { mcpPlaceholders } from './mcp_placeholders.js';
import {
  loadSecrets,
  type Redacted,
  restoreRedacted,
  secretByteLookaheadOf,
  secretLookahead,
  secretRedactor,
  secretsPath,
  wholeUpTo,
  withSecretLookahead,
  written,
  type Redactor,
} from './secrets.js';
import { mcpAuthPath } from './mcp_auth.js';
import {
  agentMemoryPrompt,
  autoMemorySection,
  buildSystemPrompt,
  ownPromptContext,
  planModePrompt,
  type ContextInstruction,
} from './system_prompt.js';
import {
  instructionExcluder,
  readInstructions,
  type HeldFile,
  type InstructionSnapshot,
  type LoadedInstruction,
  type RuleListing,
} from './instruction_files.js';
import {
  loadedSkills,
  namedFiles,
  restoredMessage,
  skillsWithin,
  withLess,
  workedFiles,
  type Restored,
  type RestoredFile,
} from './compaction_restore.js';
import {
  agentMemoryDir,
  agentMemoryProblem,
  readAgentMemoryIndex,
  type AgentMemoryScope,
} from './agent_memory.js';
import {
  autoMemoryDir,
  autoMemoryOn,
  autoMemoryPinned,
  folderCanBeMade,
  memoryFolderRefusal,
  memoryUseNotice,
  type MemoryIndex,
} from './auto_memory.js';
import {
  givenInstructions,
  instructionsFor,
  instructionsMessage,
  instructionsReset,
  type Touched,
} from './instruction_demand.js';
import { viewedFileWords } from './read_only_command.js';
import { desktopChinese, desktopRuntime } from './locale.js';
import {
  folderChangeForModel,
  folderChangeForPerson,
  folderProblem,
  requireFolder,
} from './workspace_folder.js';
import {
  externalImportsChoice,
  recordExternalImports,
} from './project_choices.js';
import {
  PLAN_CHOICE_NOTES,
  PLAN_CHOICES,
  planAnswer,
  planFile,
  planSession,
  shownPath,
  type PlanChoice,
} from './plan_file.js';
import {
  Harness,
  type ApprovalDecision,
  type HarnessOptions,
} from './harness.js';
import { KeyFolder } from './key_folder.js';
import { EventBus, type CircleEvent } from './events.js';
import { defaultRunOptions, type RunOptions } from './run_options.js';
import type { CircleSettings } from './settings.js';
import {
  discoverSkills,
  findSkill,
  loadSkillBody,
  splitFrontmatter,
  type SkillInfo,
} from './skills.js';
import {
  SkillScopes,
  compileWorkflowGrants,
  describeSkillTools,
  grantsAllow,
  resolveSkillTools,
  type SkillTools,
  type ToolGrant,
} from './skill_tools.js';
import { fromJsonl, toSessionBundle } from './session_export.js';
import {
  projectDataDir,
  circleHome,
  expandUser,
  normalizeWorkspace,
} from './paths.js';
import { repositoryWorktrees } from './worktrees.js';
import { KnowledgeConnection } from './knowledge/connection.js';
import {
  loadSessionMemory,
  formatSessionMemory,
  type SessionMemory,
} from './knowledge/session-memory.js';
import { installedMessages } from './message_index.js';
import {
  connectionText,
  McpManager,
  mcpToolName,
  type McpStatus,
} from './mcp_loader.js';
import {
  mcpjsonServersText,
  mcpServer,
  mcpServersForRun,
  mcpServersOf,
  type ProjectServerGate,
  recordMcpjsonChoice,
  type McpEntry,
} from './mcp_config.js';
import {
  ExtensionError,
  ExtensionHost,
  type SubagentSpec,
} from './extensions.js';
import {
  discoverSubagents,
  readSubagentFolder,
  type SubagentFileInfo,
  type SubagentPermissionMode,
} from './subagent_files.js';
import { abortable } from './watch.js';
import {
  isFolderTrusted,
  isReady,
  isRecord,
  loadSettings,
  loadCredentials,
  CONNECTION_CHANGED,
  isSavedConnection,
  withConnectionLock,
  projectTurnsMemoryOff,
  readJson,
  saveSettingsChange,
  settingsForRun,
  VARIABLE_NAME,
  writePrivateJson,
} from './settings.js';
import { BUILTIN_SLASH } from './tui/slash_commands.js';
import { discoverCustomCommands } from './commands.js';
import { LspManager } from './lsp_tool.js';
import type { Tool, ToolContext } from './types.js';
import { FileMutationTools, type FileMutations } from './file_mutations.js';
import { FileRewindJournal } from './file_rewind.js';
import { FileSystemFileMutations } from './file_mutations_fs.js';
import { readFileBytes } from './file_access.js';
import { discoverWorkflows, type WorkflowSources } from './workflow_files.js';
import {
  prepareWorkflowScript,
  type PreparedScript,
} from './workflow_script.js';
import {
  AgentCallError,
  COMMAND_SECONDS,
  RUN_ID,
  WorkflowRun,
  agentStallMs,
  cutOff,
  maxWorkflowAgents,
  readJournal,
  readRunRecord,
  realStallTimer,
  savedRuns,
  type ReadRun,
  silenceWatch,
  workflowArgs,
  workflowCommandEnv,
  workflowReturns,
  workflowSummary,
  type AgentOrigin,
  type AgentRequest,
  type AttemptHooks,
  type StallTimer,
  type WorkflowCommandResult,
  type WorkflowRunView,
} from './workflows.js';
import {
  ContextManager,
  restoredTodos,
  restoredPlanMode,
} from './context_middleware.js';
import { askQuestions } from './questions.js';
import type { SecretRequest } from './secret_prompt.js';
import type { CommandLauncher, CommandExecution } from './command_process.js';
import {
  jobReachable,
  JobRegistry,
  jobLine,
  outcomeWords,
  type Job,
} from './jobs.js';
import { discardOutputOf } from './job_output.js';
import { removeFiles, runsOf } from './conversation_files.js';
import {
  flushPendingDeletes as flushSavedDeletes,
  loadPendingDeletes,
  removePendingDelete,
  savePendingDelete,
} from './session_manager.js';
import { ModelCatalog } from './model_catalog.js';
import {
  priceCall,
  messageCosts,
  UsageCostTotals,
  type CostSummary,
} from './pricing.js';
import type { AutomationNotice } from './session_automation_text.js';
import { AutomationRefused, type GoalReport } from './session_goal.js';
import {
  SessionAutomation,
  type AutomationView,
} from './session_automation.js';
import type { CompactionEvent } from './compaction.js';
import { addUsage, emptyUsage, sortTools, type Usage } from './types.js';
import { runErrorCodes } from './model_error.js';
import {
  canAutoResumePausedTurn,
  classifyRecoverableModelPause,
  hasResumableBranchTip,
  type ModelPauseReason,
  type ModelPauseState,
} from './model_pause.js';
export type { ModelPauseReason, ModelPauseState };
import {
  VisionService,
  visionConnection,
  type VisionConnection,
} from './vision.js';
import { saveMediaAttachment } from './media.js';
import { UserShells } from './user_shell.js';
import {
  stepAgentActivity,
  type AgentActivityState,
} from './session_activity.js';
import { canScreenshot, type ScreenshotOptions } from './screenshot.js';
import { visibleLine } from './visible_text.js';
import {
  fallbackTitle,
  titleNeedsRefresh,
  titleSources,
} from './session_title.js';
import {
  combineOutcomes,
  HookRunner,
  hookToolPaths,
  loadHooks,
  type ConfiguredHook,
  HOOK_NAME_CHARS,
  type HookDefinition,
  stopHookCap,
  type HookLoadError,
} from './hooks.js';
const BUILTIN_TOOL_NAMES = new Set([
  'knowledge_search',
  'knowledge_read',
  'knowledge_write',
  'knowledge_share',
  'memory_write',
  'ls',
  'read_file',
  'write_file',
  'edit_file',
  'glob',
  'grep',
  'execute',
  'write_todos',
  'goal',
  'task',
  'compact_conversation',
  'webfetch',
  'question',
  'skill',
  'websearch',
  'lsp',
  'apply_patch',
  'plan_enter',
  'plan_exit',
  'list_jobs',
  'stop_job',
  'wait_jobs',
  'workflow',
  'env_precheck',
  'env_residual_cleanup',
  'foreign_activity_scan',
  'onboarding_checkpoint',
]);
const EXPLORE_TOOLS = new Set([
  'ls',
  'read_file',
  'glob',
  'grep',
  'webfetch',
  'websearch',
  'lsp',
  'skill',
  'list_jobs',
  'stop_job',
  'wait_jobs',
]);
export interface InteractionContext {
  jobId?: string;
  name?: string;
  // The subagent's session, so a card can say which of several running agents asks.
  agent?: string;
}
export interface RuntimeOptions {
  knowledgeAccess?: () => KnowledgeAccess;
  /** Optional host process transport; the CLI keeps its existing pipe launcher. */
  commandLauncher?: CommandLauncher;
  /** Safe process identity projection; never receives expanded command or env. */
  onCommandExecution?: (execution: CommandExecution) => void;
  githubConnection?: GitHubConnectionBackend;
  /** Native workspace compare-and-save backend; omitted by the CLI. */
  fileMutations?: FileMutations;
  workspace: string;
  home: string;
  // Embedders can isolate global context without changing the process HOME.
  userHome?: string;
  localSkillsRoot?: string;
  nodeExecutable?: string;
  /** How long an approval card waits, and a finished turn idles, before Notification hooks hear of it (ms). */
  notificationDelays?: { permission?: number; idle?: number };
  localContext?: boolean;
  /**
   * What the place this session runs in says of keeping a memory of the model's own
   * (auto_memory.ts): true where a person is at it, in a terminal or a window. The person's
   * setting and `CIRCLE_DISABLE_AUTO_MEMORY` decide over it. Unset, as in a run nobody
   * attends, the session keeps none.
   */
  autoMemory?: boolean;
  /**
   * The outermost folder whose instruction files are read. Without it the folders above the
   * workspace are read to the top of the disk; an embedder that keeps its sessions to a part of
   * the disk, and a test, name where that part ends.
   */
  instructionCeiling?: string;
  /**
   * Set by the bot host (circle remote-bot), which runs the bots of several members as one user of the operating
   * system: every process this runtime starts (commands, scripts, hooks, language servers, MCP programs) goes through
   * it, so that the operating system holds it to the member's own folders, and nothing a workspace brings is run inside
   * the host's own process (a project's extensions). Unset, as in a member's own Circle, a process starts as it always
   * did.
   */
  confinement?: ProcessConfinement;
  /**
   * The saved secrets, when they are not the ones of the `secrets.json` in `home`: the bot host keeps the passwords of a member
   * in memory, opened from the sealed copies his own Circle sent, and writes none of them to its disk. They are used as the file's
   * are, wherever a tool names a secret, and hidden in what the model reads. The same object until they change.
   */
  secrets?: () => Record<string, string>;
  /**
   * Set by the bot host with the passwords it holds for a member: a call that would put a saved secret's value into anything
   * but a device console always asks a person, in every approval mode and each time (HarnessOptions.askBeforeSecrets), and the
   * servers a project names (its `.mcp.json`) are not filled in from the saved secrets or the host's environment
   * (McpServices.withholdFromProject).
   */
  askBeforeSecrets?: boolean;
  /**
   * Set by the bot host: the servers of the project's `.mcp.json`, a file the model can write, connect only after the member
   * agreed to that entry as written, which the host asks him in the conversation and keeps (ProjectServerGate); an entry of the
   * file never takes the place of one of the host's own (the Hub's, a component's). Unset, as in a person's own Circle, they wait
   * for the person's approval in a session that can ask, by name, and connect when it cannot. The host asks; a server he agrees to
   * is connected from the request that follows, as every request starts its own runtime.
   */
  projectServers?: ProjectServerGate;
  /**
   * The bearer token an MCP server reached by URL is sent with each request, when it is one whose credential is renewed
   * while the runtime lives (McpServices.bearer). The bot host gives the Hub's tools the credential the Hub renews for a
   * turn that outlasts it.
   */
  mcpBearer?: (server: string) => string | undefined;
  settings: CircleSettings;
  run?: RunOptions;
  session?: string;
  sessionId?: string;
  continue?: boolean;
  fork?: string;
  // `--model`: used for this run, kept over a reload, never saved.
  modelOverride?: string;
  model?: ChatModel;
  /** Wrap every parent/child completion without replacing the provider used for connection ownership. */
  wrapModel?: (model: ChatModel) => ChatModel;
  /** Trusted desktop resource scheduling. The CLI keeps direct tool execution. */
  executeTool?: HarnessOptions['executeTool'];
  /** Called only for host-built coordination tools, before extension/extra tools are added. */
  classifyTool?: (tool: Tool, kind: 'control') => Tool;
  /** How a child model's silence window is timed. Tests give their own. */
  workflowStallTimer?: StallTimer;
  /** How long a stretch of a workflow script may run without waiting for an agent (ms). */
  workflowSliceMs?: number;
  catalog?: ModelCatalog;
  extraTools?: Tool[];
  /**
   * Tools left out of a short turn and added on the turn that needs them.
   * The terminal keeps browser tool schemas here until a page is requested.
   */
  deferredTools?: Tool[];
  /**
   * A PNG of the page a session's browser shows, for an after_tool hook that asks for one (`screenshot`); the front
   * end that owns the browser gives it. Never starts a browser.
   */
  hookScreenshot?: (
    sessionId: string,
    signal: AbortSignal,
  ) => Promise<Buffer | undefined>;
  /** Where the extensions that ship with Circle are; false for none (tests). */
  bundledExtensions?: string | false;
  /** An extension's status line changed. */
  onExtensionStatus?: () => void;
  /** An MCP server's status changed between reloads: a sign-in finished or failed, or a server went away. */
  onMcpStatus?: () => void;
  /** The shared database is locked and startup is about to wait. */
  onStoreBusy?: () => void;
  /** Opens a link an extension asked for (api.openUrl); the URL is already checked. */
  openUrl?: (url: string) => Promise<void>;
  /** Effective Circle version for compatibility checks; defaults to VERSION. */
  clientVersion?: string;
  /** Called when Hub discovery or a pack declares a minimum Circle version newer than current. */
  onVersionRequirement?: (
    requirement: CircleVersionRequirement,
    mode: SessionMode,
  ) => void | Promise<void>;
  /**
   * External session resources must be gone before history and ownership are removed. The
   * conversations it names go with this one, all of them or none.
   */
  beforeDelete?: () => Promise<readonly string[] | void>;
  /** The conversation and its subagents, and what went with it, are out of the store: what is kept elsewhere by these ids can go. */
  afterDelete?: (ids: string[]) => void;
  /** How `screenshot` takes the screen: tests give their own runner; false leaves it out.
   * By default it is offered where there is a desktop on this machine. */
  screenshot?: Omit<ScreenshotOptions, 'app' | 'target'> | false;
  headless?: boolean;
  /** Load MCP servers and extensions even when headless (`--extensions`). */
  integrations?: boolean;
  approve?: (
    call: ToolCall,
    signal: AbortSignal,
    origin?: InteractionContext,
  ) => Promise<ApprovalDecision>;
  question?: (
    args: Record<string, unknown>,
    signal: AbortSignal,
    origin?: InteractionContext,
  ) => Promise<string>;
  secret?: (
    request: SecretRequest,
    signal: AbortSignal,
    origin?: InteractionContext,
  ) => Promise<void>;

  /**
   * The terminal's `circle -c`: a session another terminal holds opens view only
   * instead of failing. Nothing else gets this; the desktop starts a session of its own.
   */
  viewOccupied?: boolean;
  /**
   * Keep a new session out of the database until its first message. The terminal uses this
   * so startup and /new do not leave an empty row.
   */
  deferSession?: boolean;
  /**
   * Leave a sentence untitled until its generated title arrives. A stale stored
   * title is still asked again when the session opens. The desktop shows a new
   * sentence as a new session until that summary arrives.
   */
  holdTitle?: boolean;
  /** Terminal clients show a generated topic for each child session. */
  agentTitles?: boolean;
  /**
   * Open stored history without taking the lease. Another terminal is running
   * the session: this one can read it and cannot continue, change or delete it.
   */
  inspect?: boolean;
  /**
   * Keep messages still queued when the runtime closes, for the host to offer
   * back later (the desktop). The terminal drops them, as a stopped turn does.
   */
  preserveQueuedInputs?: boolean;
}

/** The prompt file of each subagent that ships with Circle, in `prompts/agent`. */
export const BUILTIN_SUBAGENT_PROMPTS: Readonly<Record<string, string>> = {
  'general-purpose': 'general-purpose.md',
  explore: 'explore.md',
  plan: 'plan.md',
};
/** What `task` and `/agents` say of each subagent that ships with Circle. */
const BUILTIN_SUBAGENT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'general-purpose': 'General coding tasks.',
  explore: 'Read-only project exploration.',
  plan: 'Read-only research before a plan: how the code works now and what a change would touch.',
};
/** Built-ins that only read: they get the read-only tools and run in read-only mode. */
const READ_ONLY_BUILTINS = new Set(['explore', 'plan']);
/** The tools a subagent with a memory of its own is given with it. */
const MEMORY_TOOLS = new Set(['read_file', 'write_file', 'edit_file']);
/** A subagent's memory while it runs: its folder, and the start of its index as its prompt has it. */
interface AgentMemory {
  dir: string;
  /** Where the folder led when the subagent started. */
  real: string;
  scope: AgentMemoryScope;
  index?: MemoryIndex;
}

/** A path as the system names it, or as it is written when nothing is there. */
function canonicalOrSame(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
/** The tools whose call is work on the files it names: what holds for those files is read with the result. */
const FILE_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'apply_patch',
]);
/** Tools no subagent gets, whatever its definition lists: they ask the person, or act on the conversation itself. */
const NOT_FOR_SUBAGENTS = new Set([
  'question',
  'plan_enter',
  'plan_exit',
  'goal',
  'compact_conversation',
  'workflow',
]);
/** The type a workflow's agent has when its script names none: its prompt is `prompts/agent/workflow.md`. */
export const WORKFLOW_AGENT = 'workflow';
/** The tool a workflow agent with a schema returns its value with. */
export const STRUCTURED_OUTPUT = 'structured_output';
const STRUCTURED_OUTPUT_PROMPT =
  'Your result goes back to the script as data: when your work is done, call structured_output once, with the result as its arguments, matching its schema. Text you write is not read.';
const STRUCTURED_OUTPUT_REMINDER =
  '<system-reminder>\nYou ended without calling structured_output. Call it now with your result as its arguments, matching its schema: it is the only way your result reaches the script.\n</system-reminder>';
/** The prompt of a workflow's own agents. */
function workflowAgentPrompt(
  dir = join(import.meta.dirname, 'prompts/agent'),
): string {
  return splitFrontmatter(
    readFileSync(join(dir, 'workflow.md'), 'utf8'),
  ).body.trimStart();
}
/** What a workflow's run gives `task`'s path for one attempt of one agent. */
interface WorkflowLaunch {
  /** The run's job: the agent's cards wait under it, and its events carry it. */
  jobId: string;
  run: string;
  traceId?: string;
  label: string;
  /** What the run knows this attempt as, for the agent's own session. */
  origin: AgentOrigin;
  model?: string;
  effort?: string;
  schema?: Record<string, unknown>;
  continueKey?: string;
  /** Structured-output attempts belong to the call, including any stall restarts. */
  structured: AttemptHooks['structured'];
  activity: AttemptHooks['activity'];
  /** Every event of the agent's own conversation, as it happens. */
  observe(event: CircleEvent): void;
  session(id: string): void;
  /** What structured_output was given. */
  value?: unknown;
  /** Set when the tries ran out: the call fails with it. */
  failure?: AgentCallError;
}
/** A positive whole number from the environment, or the default. */
function countFrom(value: string | undefined, fallback: number): number {
  const number = Number(value);
  return value?.trim() && Number.isInteger(number) && number > 0
    ? number
    : fallback;
}
/** How many layers of subagents may run below the conversation (`CIRCLE_MAX_SUBAGENT_SPAWN_DEPTH`); 1 is no nesting. */
export function maxSubagentDepth(env: NodeJS.ProcessEnv = process.env): number {
  return countFrom(env.CIRCLE_MAX_SUBAGENT_SPAWN_DEPTH, 3);
}
/** How many subagents may run at once for one conversation (`CIRCLE_MAX_CONCURRENT_SUBAGENTS`). */
export function maxConcurrentSubagents(
  env: NodeJS.ProcessEnv = process.env,
): number {
  return countFrom(env.CIRCLE_MAX_CONCURRENT_SUBAGENTS, 20);
}
/**
 * The approval a subagent works under. The conversation's `accept-edits` and `auto` hold for it whatever its
 * definition says; under `manual` its `permissionMode` decides, except that `bypassPermissions` and `auto` (a mode
 * Circle does not have) keep `manual`.
 */
export function subagentApproval(
  conversation: ApprovalMode,
  wanted: SubagentPermissionMode | undefined,
): { mode: ApprovalMode; readOnly: boolean; dontAsk: boolean } {
  if (conversation !== 'manual' || !wanted)
    return { mode: conversation, readOnly: false, dontAsk: false };
  return {
    mode: wanted === 'acceptEdits' ? 'accept-edits' : 'manual',
    readOnly: wanted === 'plan',
    dontAsk: wanted === 'dontAsk',
  };
}
/** Tighter (meet) of spawn-time and live permission modes so resuming never loosens approvals. */
function mergeSubagentApproval(
  conversation: ApprovalMode,
  saved: SubagentPermissionMode | undefined,
  live: SubagentPermissionMode | undefined,
): { mode: ApprovalMode; readOnly: boolean; dontAsk: boolean } {
  const before = subagentApproval(conversation, saved);
  const now = subagentApproval(conversation, live);
  return {
    mode:
      before.mode === 'manual' || now.mode === 'manual'
        ? 'manual'
        : before.mode === 'accept-edits' || now.mode === 'accept-edits'
          ? 'accept-edits'
          : 'auto',
    readOnly: before.readOnly || now.readOnly,
    dontAsk: before.dontAsk || now.dontAsk,
  };
}
/** A subagent's own `task`: the subagents it starts run in the foreground, so it is not offered `background`. */
function foregroundTask(tool: Tool): Tool {
  const parameters = tool.parameters as {
    properties?: Record<string, unknown>;
  };
  const { background: _background, ...properties } =
    parameters.properties ?? {};
  return { ...tool, parameters: { ...tool.parameters, properties } };
}
/** One subagent as `/agents` shows it. */
export interface SubagentListing {
  name: string;
  description: string;
  source: string;
  model?: string;
  effort?: string;
  tools?: string[];
  path?: string;
  disallowedTools?: string[];
  permissionMode?: string;
  maxTurns?: number;
  /** Skills loaded into its conversation before its task. */
  skills?: string[];
  /** Those of them that are not installed: they are left out. */
  missingSkills?: string[];
  mcpServers?: string[];
  /** The events its own hooks run at. */
  hooks?: string[];
  /** Why its hooks do not run: hooks are off, or its project folder is not trusted. */
  hooksHeld?: string;
  background?: boolean;
  /** It starts without the conversation's instruction files. */
  omitInstructions?: boolean;
  /** Its own memory, when this session keeps it: for whom, and the folder. */
  memory?: { scope: string; dir: string };
  /** Keys it has that Circle reads and does not apply yet, with their values. */
  unsupported?: string[];
  /** Keys a pack's definition has that are not read for a pack. */
  ignored?: string[];
  /** Values it sets that are not applied, each with why. */
  notApplied?: string[];
}
/** One subagent a person, a pack or an extension defined, as `task` runs it. */
interface CustomSubagent {
  spec: SubagentSpec;
  /** Its allowlist; undefined for every tool a subagent may have. */
  tools?: Tool[];
  /** The tools of the MCP servers its definition names. */
  serverTools?: Tool[];
  /** Whether its `disallowedTools` take a tool, by the tool's name. */
  withholds?: (name: string) => boolean;
  source: string;
  path?: string;
  /** What its file says beyond the spec; absent for an extension's. */
  file?: SubagentFileInfo;
}
/** The footer's totals: the session's messages, its subagents' and every summary's. */
export interface RuntimeStats {
  messages: number;
  toolCalls: number;
  usage: import('./types.js').Usage;
  costs: CostSummary;
}
/** What one session (the conversation or a subagent) adds to the totals, as read at `stamp`. */
interface SessionStats {
  stamp: string;
  exists: boolean;
  children?: string[];
  receipts: import('./compaction.js').CompactionAttempt[];
  messages: Message[];
  calls: { usage: import('./types.js').Usage; cost?: unknown }[];
}
/** A built-in subagent's own prompt. A missing file is an error that names it, never another agent's prompt (#547). */
export function builtinSubagentPrompt(
  name: string,
  dir = join(import.meta.dirname, 'prompts/agent'),
): string {
  const file = BUILTIN_SUBAGENT_PROMPTS[name];
  if (!file) throw new Error(`unknown subagent type: ${name}`);
  try {
    return splitFrontmatter(
      readFileSync(join(dir, file), 'utf8'),
    ).body.trimStart();
  } catch {
    throw new Error(
      `the built-in ${name} subagent has no prompt: prompts/agent/${file} is missing`,
    );
  }
}
function uniqueSkillNames(names: string[]): string[] {
  const seen = new Set<string>();
  return names
    .map((name) => name.trim())
    .filter((name) => {
      const key = name.toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}
export class AgentRuntime {
  private readonly pausedTurns = new Map<string, ModelPauseState>();
  private readonly searches = new WebSearchService();
  private readonly vision = new VisionService();
  private readonly searchConnections = new WeakMap<
    ChatModel,
    NativeSearchConnection
  >();
  // Extensions wrap the model first, then the host's wrapper; the harness passes
  // that outermost model to web search, so its connection is recorded there.
  private modelWithSearch(base: ChatModel): ChatModel {
    const wrapped = this.wrapModel(this.extensions.model(base));
    const connection =
      base instanceof GatewayModel
        ? base.webSearchConnection()
        : this.searchConnections.get(base);
    if (connection) this.searchConnections.set(wrapped, connection);
    return wrapped;
  }
  /** The model of a workflow's agent: all its requests, steps and summaries, wait an outage out. */
  private unattended(model: ChatModel): ChatModel {
    const patient = wrapModelCompletion(model, (request, send) =>
      send({ ...request, unattended: true }),
    );
    const connection = this.searchConnections.get(model);
    if (connection) this.searchConnections.set(patient, connection);
    if (this.wrappedModels.has(model)) this.wrappedModels.add(patient);
    return patient;
  }
  private async searchFromModel(
    model: ChatModel,
    query: string,
    numResults: number,
    context: ToolContext,
  ): Promise<string> {
    this.requireCurrentConnection();
    return this.searches.search(
      this.searchConnections.get(model),
      query,
      numResults,
      context.signal,
      (record) =>
        context.recordModelCall?.({
          model: record.model,
          usage: record.usage,
          cost: {
            ...priceCall(
              this.catalog.facts(record.model, this.options.settings),
              record.usage,
            ),
            tool_fee_unknown: true,
          },
          ...(record.searchRequests !== undefined
            ? { search_requests: record.searchRequests }
            : {}),
        }),
      (words) => context.progress?.(visibleLine(words)),
    );
  }
  /** The side vision model this run describes pictures with, when one is configured. */
  private visionForRun(): VisionConnection | undefined {
    const { settings, home } = this.options;
    // The key is read from its file as it is now, so the address it is for is too
    const { vision } = loadSettings(home);
    return visionConnection(
      vision?.base_url ? { ...settings, vision } : settings,
      loadCredentials(home),
    );
  }
  /** Where a picture the model cannot read is written, once for each conversation. */
  private offloadImages(): string {
    return (
      this.sandbox.offloadRoot ??
      projectDataDir(this.options.workspace, this.options.home)
    );
  }
  private describeImages(
    connection: VisionConnection,
    paths: string[],
    question: string,
    context: ToolContext,
  ): Promise<{ model: string; text: string }> {
    return this.vision.describe(
      connection,
      paths,
      question,
      context.signal,
      (call) =>
        context.recordModelCall?.({
          model: call.model,
          usage: {
            ...emptyUsage(),
            input_tokens: call.usage.input_tokens,
            output_tokens: call.usage.output_tokens,
          },
          cost: {
            ...priceCall(
              this.catalog.facts(call.model, this.options.settings),
              {
                ...emptyUsage(),
                input_tokens: call.usage.input_tokens,
                output_tokens: call.usage.output_tokens,
              },
            ),
            tool_fee_unknown: true,
          },
        }),
    );
  }
  readonly options: RuntimeOptions;
  readonly store: CheckpointStore;
  /**
   * The conversation's file journal, for a Circle that writes straight to the host
   * filesystem: the terminal, line mode, print mode and RPC. The desktop brings its own
   * backend and its own journal, so this stays unset there.
   */
  readonly fileRewind?: FileRewindJournal;
  /** How `buildTools` records a direct write into the journal. */
  private readonly captures?: <T>(
    paths: string[],
    signal: AbortSignal,
    write: () => T | Promise<T>,
  ) => Promise<T>;
  readonly bus = new EventBus();
  readonly sandbox: Sandbox;
  /** What the editor the person uses knows, once the bridge is open. */
  readonly editorBridge: EditorBridge;
  readonly jobs: JobRegistry;
  /** Hides secrets' values in what the model reads, from calls and background jobs. */
  readonly redact: Redactor;
  readonly catalog: ModelCatalog;
  private childJobOwners = new Map<string, import('./jobs.js').JobOwner>();
  /**
   * The running background subagents of this session that a message can reach:
   * the job id to the harness that is reading it. A channel exists while the job
   * runs, so a message never reaches a session that is not there to read it.
   */
  private channels = new Map<
    string,
    { harness: Harness; waiting: number; sent: string[] }
  >();
  private automationNow?: SessionAutomation;
  /** What came with the goal's text besides it, for the turns that give the text to the model. */
  private goalFiles?: { goal: string; files: string; media: MediaAttachment[] };
  /** The attempts of compactions whose tokens a goal has counted. */
  private countedAttempts = new Set<string>();
  private closing = false;
  private ownershipError?: Error;
  private ownershipCleanup?: Promise<void>;
  private deleting = false;
  /** Left the screen. The lock drops once a background turn, job or queue finishes. */
  private away = false;
  get isDeleting(): boolean {
    return this.deleting;
  }
  /** close() has begun: the session store may already be closed. */
  get isClosing(): boolean {
    return this.closing;
  }
  private closingPromise?: Promise<void>;
  readonly policy;
  readonly runOptions: RunOptions;
  private promptInstructions: ContextInstruction[] = [];
  /** Project rules actually included in the current system prompt, not a disk scan. */
  get loadedInstructions(): ContextInstruction[] {
    return this.promptInstructions.map((file) => ({ ...file }));
  }
  skills: SkillInfo[] = [];
  private readonly skillScopes: SkillScopes;
  private hookRunner?: HookRunner;
  /** The hooks this session would run. Reloaded with the harness. */
  get hookCatalog() {
    return this.ensureHooks().loaded;
  }
  /** Configured hooks and whether this session will run them. */
  hookListing(): {
    hook: ConfiguredHook;
    active: boolean;
    spent: boolean;
  }[] {
    return this.ensureHooks().listing();
  }
  readonly mcp: McpManager;
  readonly messages;
  readonly knowledge: KnowledgeConnection;
  private sessionMemory?: SessionMemory;
  private memorySession?: string;
  /** The instruction and memory files as this conversation read them, and the conversation it was. */
  private instructions?: { session: string; files: InstructionSnapshot };
  /** The files the prompt in use was built from: the conversation's copy, or the read for one that has said nothing yet. */
  private promptFiles: LoadedInstruction[] = [];
  /** Every instruction and memory file in the prompt in use, in its order, with its size and whether it was cut. */
  get loadedInstructionFiles(): LoadedInstruction[] {
    return this.promptFiles.map((file) => ({ ...file }));
  }
  /**
   * The instruction files this conversation was given after tool calls and still has: those of
   * folders below the workspace, and rules for the files it worked on. Not what a subagent of
   * it was given, which is in the subagent's own conversation.
   */
  get givenInstructionFiles(): LoadedInstruction[] {
    return givenInstructions(this.store.projectedMessages(this.session.id)).map(
      (file) => ({ ...file }),
    );
  }
  /** The conversations whose person was told of files cut short or large together: once each. */
  /** Conversations for which instruction-size notices are no longer tracked. */
  /** The files the project's instruction files import from outside the workspace that the last reading left out for want of the person's word. */
  private heldImports: HeldFile[] = [];
  /** The same for files a tool call would have brought: kept apart, since the next reading of the copy knows nothing of them. */
  private heldLater: HeldFile[] = [];
  /** The rules folders below the workspace that the conversation's copy of its files has listed (instruction_files.ts). */
  private listedRules = new Map<string, RuleListing>();
  /** The question about those files, while it is open, and whether this runtime has asked it: once, whatever the answer. */
  private askingForImports?: Promise<void>;
  private askedForImports = false;
  /** The conversation whose person said yes while a turn of it ran: it reads the files again when its next turn starts. */
  private instructionsStale?: string;
  /**
   * The conversations a tool call of which was kept from a file for want of the person's yes.
   * After a yes each is given its files again, so that what waited comes.
   */
  private deniedLater = new Set<string>();
  /** The copies of the files conversations took that their InstructionsLoaded hooks have not heard of yet, and why each was taken. */
  private instructionLoads: {
    session: string;
    reason: 'session_start' | 'compact' | 'nested_traversal';
    files: LoadedInstruction[];
  }[] = [];
  /** Why the next copy is taken, when it is for a summary; otherwise it is a conversation starting or its person asking. */
  private instructionReason?: 'compact';
  private memoryLoading?: Promise<void>;
  private memoryPrompt = '';
  get sessionMemoryContext(): string {
    return this.memoryPrompt;
  }
  get sessionMemoryStatus() {
    return {
      bytes: Buffer.byteLength(this.memoryPrompt),
      truncated:
        !!this.sessionMemory?.documents.length &&
        (!this.memoryPrompt ||
          /memory truncated|memory omitted/.test(this.memoryPrompt)),
    };
  }
  get knowledgeSignal(): AbortSignal {
    return this.integrationLifetime.signal;
  }
  get loadedSessionMemory(): SessionMemory | undefined {
    return this.sessionMemory ? structuredClone(this.sessionMemory) : undefined;
  }
  readonly lsp: LspManager;
  readonly context: ContextManager;
  private compactionController?: AbortController;
  private activeCompaction?: Promise<string>;
  extensions: ExtensionHost;
  private integrationsReady?: Promise<void>;
  /** The subagents the agent folders define, read again with every system prompt. */
  private fileAgents: SubagentFileInfo[] = [];
  private fileAgentProblems: string[] = [];
  /** The subagents the installed packs define in their `agents` folders (#552), named `<pack>:<name>`. */
  private packAgents: (SubagentFileInfo & { pack: string })[] = [];
  private packAgentProblems: string[] = [];
  private extensionChanges = new Map<string, Promise<void>>();
  private extensionChangeListeners = new Set<() => void>();
  private localToolsSyncs = new Map<string, Promise<void>>();
  private localToolsQueue: Promise<void> = Promise.resolve();
  private readonly integrationLifetime = new AbortController();
  private baseModel?: ChatModel;
  private readonly modelWrappers = new WeakMap<ChatModel, ChatModel>();
  private readonly wrappedModels = new WeakSet<ChatModel>();
  private authFingerprint?: string;
  private coreTools: Tool[] = [];
  private deferredKnowledgeTools: Tool[] = [];
  // An extension changed its tools after loading; applied between turns, never inside one.
  private toolsStale = false;
  private toolsCheck?: ReturnType<typeof setTimeout>;
  get allTools(): Tool[] {
    return this.withIntegrationTools(
      [
        ...this.coreTools,
        ...this.deferredKnowledgeTools.filter(
          (tool) => !this.coreTools.some((have) => have.name === tool.name),
        ),
      ],
      false,
    );
  }
  todos: Todo[] = [];
  readonly userShells: UserShells;
  session: Session;
  harness: Harness;
  constructor(options: RuntimeOptions) {
    this.options = {
      ...options,
      workspace: normalizeWorkspace(options.workspace),
      home: circleHome(options.home),
    };
    options = this.options;
    this.skillScopes = new SkillScopes(options.workspace);
    this.runOptions = options.run ?? defaultRunOptions();
    this.catalog = options.catalog ?? new ModelCatalog(options.home);
    this.store = new CheckpointStore(
      this.runOptions.no_session ? undefined : options.home,
      options.onStoreBusy ? { onBusy: options.onStoreBusy } : undefined,
    );
    try {
      let session: Session | undefined;
      if (options.session) {
        session = this.store.find(options.session);
        if (!session) throw new Error('unknown session');
        if (session.workspace !== options.workspace) {
          if (options.inspect)
            throw new Error('session belongs to a different workspace');
          session = this.store.fork(session.id, options.workspace);
        }
      } else if (options.continue) {
        session = this.store.list(options.workspace)[0];
        if (!session) throw new Error('no saved session in this folder');
      } else if (options.fork) {
        const parent = this.store.find(options.fork);
        if (!parent) throw new Error('unknown session to fork');
        session = this.store.fork(parent.id, options.workspace);
      }
      this.session =
        session ??
        this.store.create(
          options.workspace,
          options.settings.auth.model,
          this.runOptions.session_name,
          options.sessionId,
          null,
          Boolean(options.deferSession) &&
            !this.runOptions.session_name &&
            !options.sessionId,
        );
      if (!options.inspect) {
        try {
          this.store.claimSession(
            this.session.id,
            (error) => this.ownershipLost(error),
            // Whoever can only watch it for now asks again by itself
            { wait: options.headless || !options.viewOccupied },
          );
        } catch (error) {
          // Only the terminal's `circle -c` watches a held session. Everyone else
          // (print mode, the desktop) is told it is taken.
          if (
            !options.viewOccupied ||
            options.headless ||
            !(error instanceof SessionOccupiedError)
          )
            throw error;
          this.options.inspect = true;
        }
      }
      // A delete may have completed between discovery and acquiring the lease.
      const current = this.store.get(this.session.id);
      if (!current) throw new Error('unknown session');
      this.session = current;
      // A view-only open does not rename another terminal's session.
      if (!this.options.inspect) {
        this.store.repairStaleTitles();
        const repaired = this.store.get(this.session.id);
        if (repaired) this.session = repaired;
      }
    } catch (error) {
      this.store.close();
      throw error;
    }
    this.sandbox = new Sandbox(
      options.workspace,
      projectDataDir(options.workspace, options.home),
      [
        ...new Set([
          ...DEFAULT_CREDENTIAL_FILES,
          ...options.settings.credential_files,
        ]),
      ],
    );
    if (options.confinement) {
      this.sandbox.confined = true;
      this.sandbox.confinement = options.confinement;
    }
    // The editor bridge: a localhost MCP server that stays closed until the
    // person opens it with /bridge start. It writes only through the sandbox.
    this.editorBridge = new EditorBridge(
      options.home,
      options.workspace,
      this.sandbox,
    );
    this.policy = defaultPolicy(
      options.workspace,
      options.home,
      this.sandbox.credentialFiles,
      (path) => this.sandbox.resolvePath(path),
      options.settings.allowed_commands,
    );
    // A test of TLS needs a certificate that its commands can name. A bot's commands have none,
    // and cmd.exe reads a command by other rules
    if (!options.confinement && process.platform !== 'win32')
      this.sandbox.keys = this.policy.keys = new KeyFolder(
        () => this.jobs.keys(),
        this.sandbox.credentialFiles,
      );
    // The plan folder takes this conversation's plan and nothing else
    this.sandbox.ownPlan = () => this.planFile;
    this.syncAutoMemory();
    // Where file tools keep to the workspace (the desktop's backend), another checkout of
    // its repository counts as the workspace: read, searched and changed without a grant
    if (options.fileMutations) {
      this.sandbox.worktrees = () => repositoryWorktrees(options.workspace);
      // The files beside a skill's SKILL.md belong to it, wherever the skill is installed
      this.sandbox.skillFolders = () =>
        this.skills.map((skill) => dirname(skill.path));
      this.policy.worktree = (path) => !!this.sandbox.worktreeRoot(path);
    }
    this.jobs = new JobRegistry(
      this.sandbox,
      (kind, job) => {
        if (kind === 'job_ended') this.userShells?.ended(job);
        // A background subagent's place frees when its job ends, also one stopped before it ran
        if (kind === 'job_ended' && job.kind === 'agent' && job.agent)
          this.runningSubagents.delete(job.agent);
        // A workflow's agents work for what started the workflow
        if (kind === 'job_started' && job.sessionId === this.session.id)
          this.automation?.workerStarted(job.id, job.parent);
        this.bus.emit(kind, {
          payload: { job },
          tags: { session_id: job.sessionId },
        });
        if (kind === 'job_ended') {
          this.automation?.jobEnded();
          this.releaseIfAway();
        }
      },
      16,
      undefined,
      {
        commandLauncher: options.commandLauncher,
        workflowEnv: (workflowExecutionId) => {
          const run = this.workflowRuns.get(workflowExecutionId)?.run;
          return workflowCommandEnv(
            run ? run.maxConcurrent : this.workflowAgents,
          );
        },
        onExecution: (execution) => {
          this.userShells?.executionChanged(execution);
          options.onCommandExecution?.(execution);
        },
      },
    );
    // Where the model is told to have commands write, its file tools write as well
    if (options.fileMutations)
      this.sandbox.scratchFolder = this.jobs.scratchFolder;
    // A background command can print a secret: its notice reaches the model and history.
    // Calls and notices share what values each secret had.
    this.redact = secretRedactor(
      () => this.runSecrets(),
      () => this.runVariables(),
    );
    this.jobs.redact = withSecretLookahead(
      (text, sessionId, own = [], screen, redacted, secretNames) => {
        const used: Record<string, string> = {};
        if (secretNames?.length) {
          const all = this.runSecrets();
          for (const name of secretNames) {
            if (Object.hasOwn(all, name)) used[name] = all[name]!;
          }
        }
        return this.redact(
          text,
          used,
          () => [
            // A job or a hook that closing ended can still say something once the store is closed
            ...(this.store.open ? written(this.store.messages(sessionId)) : []),
            ...own,
          ],
          screen,
          redacted,
        );
      },
      () => secretLookahead(this.redact),
      () => secretByteLookaheadOf(this.redact),
    );
    this.userShells = new UserShells(this.jobs, this.store, {
      secrets: () => this.runSecrets(),
      sessionId: () => this.session.id,
      busy: () =>
        Boolean(this.ownershipError) ||
        this.closing ||
        this.deleting ||
        this.busy,
      modelBusy: () => this.harness.busy,
      planMode: () => this.harness.planMode,
      changed: () => {
        void this.runPendingInputs()?.catch(() => {
          /* The harness reports a turn failure. */
        });
        this.bus.emit('info', { payload: { user_shell: true } });
        this.automation?.wake();
        this.releaseIfAway();
      },
    });
    // A file an MCP tool is given is read as read_file reads: with the desktop's backend, a
    // file outside the workspace only with the person's grant
    const fileReads = options.fileMutations
      ? new FileMutationTools(this.sandbox, options.fileMutations)
      : undefined;
    if (options.localContext !== false)
      this.messages = installedMessages(this.packsRoot());
    this.mcp = new McpManager(options.workspace, undefined, undefined, {
      messages: this.messages,
      ...(options.confinement ? { confinement: options.confinement } : {}),
      ...(options.mcpBearer ? { bearer: options.mcpBearer } : {}),
      secrets: () => this.savedSecrets(),
      ...(options.askBeforeSecrets ? { withholdFromProject: true } : {}),
      sessionId: () => this.session.id,
      // A server that asks for a sign-in gets one in the browser; what it gives is kept in this home
      home: this.options.home,
      openUrl: this.options.openUrl,
      readFile: (path, context, limit) =>
        readFileBytes(this.sandbox, fileReads, path, context, limit),
      // Someone can reconnect a server whose program exited: it stays failed until they do
      interactive: !this.options.headless,
      // The Elicitation and ElicitationResult hooks, about a server's question
      elicitationHooks: {
        before: (request, signal) =>
          this.elicitationHooks('Elicitation', request, undefined, signal),
        after: (request, answer, signal) =>
          this.elicitationHooks('ElicitationResult', request, answer, signal),
      },
      // A call of the conversation that runs on past its turn goes on as a background job
      background: (title, owner, run) => this.jobs.startCall(title, owner, run),
      // A result too large for the model is kept where read_file reads Circle's own output
      saveResult: (text, tool, sessionId) => {
        const name = `${createHash('sha256').update(`${sessionId}\0${tool}\0${text}`).digest('hex').slice(0, 24)}.txt`;
        const folder = join(this.sandbox.offloadRoot!, 'large_tool_results');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, name), text, { mode: 0o600 });
        return `/large_tool_results/${name}`;
      },
      // A server's question in the middle of a call is asked in the question panel (#556)
      ask: this.options.question
        ? (args, signal) =>
            this.options.question!(
              {
                ...args,
                // A server's words. An option keeps its label, by which the answer is matched
                questions: (args.questions as { question: string }[]).map(
                  (item) => ({
                    ...item,
                    question: this.jobs.redact(item.question, this.session.id),
                  }),
                ),
              },
              signal,
            )
        : undefined,
      // A server that went away leaves the system prompt between turns, as tools do
      onChange: () => {
        if (this.closing) return;
        this.toolsStale = true;
        this.scheduleToolRefresh();
        this.options.onMcpStatus?.();
      },
      onToolResult: (server, _tool, result) => {
        if (this.closing) return;
        const req = requirementFromTaskPacksResult(
          result,
          server,
          this.clientVersion,
        );
        if (req) void this.checkClientVersionRequirement(req);
      },
      onServerTools: (serverName) => {
        if (this.closing || this.options.localContext === false) return;
        this.queueBackgroundLocalToolsSync(serverName);
      },
    });
    this.knowledge = new KnowledgeConnection(
      this.options.home,
      () => this.options.settings,
      () => this.savedSecrets(),
      this.mcp,
      () => {
        if (!this.closing)
          this.bus.emit('info', {
            payload: { knowledge_sync: this.knowledge.status().condition },
          });
      },
      (discovery) => {
        if (this.closing) return;
        const req = requirementFromDiscovery(discovery, this.clientVersion);
        if (req) void this.checkClientVersionRequirement(req);
      },
    );
    this.policy.declareAlwaysAsk(
      (tool, args) =>
        this.mcp.asksPerson(tool, args) ||
        this.harness.tools.some(
          (entry) =>
            entry.name === tool && entry.personConfirmation?.(args) === true,
        ),
    );
    this.policy.declareMcpTools((tool) => this.mcp.mcpTool(tool));
    this.lsp = new LspManager(this.sandbox);
    this.context = new ContextManager(this.store, this.sandbox.offloadRoot!, {
      readOnly: () => this.viewOnly,
      compactHooks: {
        before: (sessionId, trigger, hint, signal) =>
          this.preCompactHooks(sessionId, trigger, hint, signal),
        after: (sessionId, trigger, summary) =>
          this.postCompactHooks(sessionId, trigger, summary),
      },
      // A summary starts a context of its own: it reads the instruction and memory files as they are now
      compacted: (sessionId) => {
        if (sessionId !== this.session.id)
          return this.restoreAfterSummary(sessionId);
        this.instructions = undefined;
        this.instructionReason = 'compact';
        try {
          this.refreshSystemPrompt();
        } finally {
          this.instructionReason = undefined;
        }
        this.automationNow?.compacted();
        // Heard of now: no step may follow a summary the person asked for
        this.instructionHooks();
        // What the summary keeps in words, the conversation is given again whole
        return this.restoreAfterSummary(sessionId);
      },
      currentFrame: (sessionId) =>
        sessionId === this.session.id ? this.harness.requestFrame() : undefined,
      note: (sessionId) =>
        sessionId === this.session.id ? this.automation?.note() : undefined,
      progress: (event) => {
        const owner = this.childJobOwners.get(event.sessionId);
        // The background job a subagent works under, its own or one above it
        const job =
          this.childHarnesses.get(event.sessionId)?.job() ??
          (owner?.parent && owner.parent !== event.sessionId
            ? owner.parent
            : undefined);
        this.bus.emit('compaction', {
          payload: { ...event },
          ...(event.sessionId !== this.session.id
            ? {
                tags: {
                  subagent: event.sessionId,
                  ...(job ? { job_id: job } : {}),
                },
                parent_run_id: owner?.sessionId ?? this.session.id,
              }
            : {}),
        });
      },
      runningJobs: (sessionId) =>
        this.jobs
          .list(sessionId)
          .filter(
            (job) => job.status === 'running' && job.startedBy !== 'user',
          ),
      priceUsage: (model, usage) =>
        priceCall(this.catalog.facts(model, this.options.settings), usage),
      notice: (event) =>
        this.bus.emit('info', { payload: { model_notice: event } }),
    });
    // Without a native backend the tools write to the host filesystem, so this runtime
    // keeps the journal itself, in the conversation's own database: /rewind still knows
    // the turn after Circle restarts.
    this.fileRewind = options.fileMutations
      ? undefined
      : new FileRewindJournal(new FileSystemFileMutations(this.sandbox), {
          session: () => this.session.id,
          ledger: () => this.store,
        });
    this.captures = this.fileRewind
      ? (paths, signal, write) => this.fileRewind!.capture(paths, signal, write)
      : undefined;
    this.extensions = this.extensionHost(new Set());
    if (this.runOptions.session_name)
      this.store.rename(this.session.id, this.runOptions.session_name, true);
    try {
      this.harness = this.createHarness(options.model);
      this.todos = restoredTodos(this.harness.messages);
      this.applyDefaultMode();
    } catch (error) {
      // Integrations have not loaded and jobs cannot have started in the constructor.
      void this.jobs.close();
      void this.catalog.close();
      this.store.close();
      throw error;
    }
    this.refreshFallbackTitle();
    this.bus.setRunId(this.session.id);
    if (!options.model) {
      void this.catalog.refreshIfStale(() =>
        this.bus.emit('info', { payload: { model_catalog_refreshed: true } }),
      );
      if (this.baseModel instanceof GatewayModel)
        this.baseModel.refreshModelList();
    }
    this.bus.subscribe((event) => {
      this.tellAutomation(event);
      if (event.kind === 'run_start')
        this.extensions.emit('turn_start', {
          ...event.payload,
          session_id: event.run_id,
        });
      else if (event.kind === 'run_end') {
        this.extensions.emit('turn_end', {
          ...event.payload,
          session_id: event.run_id,
          usage: event.usage,
        });
        if (this.toolsStale) this.scheduleToolRefresh();
        if (!event.tags.subagent) this.tellMemoryUse();
      } else if (event.kind === 'run_error') {
        if (!event.tags.subagent) this.tellMemoryUse();
      } else if (event.kind === 'tool_result')
        this.extensions.emit('tool_result', {
          ...event.payload,
          session_id: event.run_id,
        });
    });
    // A turn's file changes are recorded under the message that started it, as on the
    // desktop. A subagent's runs belong to its own conversation, and a background job
    // that ends after its turn finds none open, so nothing is recorded for it.
    this.bus.subscribe((event) => {
      if (!this.fileRewind || event.tags.subagent) return;
      if (event.kind === 'run_start') {
        const user = this.store
          .tree(this.session.id)
          .findLast(
            (node) => node.message?.role === 'user' && !node.message.internal,
          );
        if (user) this.fileRewind.beginTurn(user.id);
      } else if (event.kind === 'run_end' || event.kind === 'run_error')
        this.fileRewind.endTurn();
    });
    this.bus.subscribe((event) => {
      if (event.tags.subagent) return;
      const sessionId =
        typeof event.tags.session_id === 'string' && event.tags.session_id
          ? event.tags.session_id
          : this.session.id;
      if (event.kind === 'run_start' || event.kind === 'run_end') {
        this.pausedTurns.delete(sessionId);
        this.store.clearPausedTurn(sessionId);
        this.store.clearNetworkInterrupted(sessionId);
        return;
      }
      if (event.kind !== 'run_error') return;
      this.pausedTurns.delete(sessionId);
      this.store.clearPausedTurn(sessionId);
      this.store.clearNetworkInterrupted(sessionId);
      if (event.payload.interrupted || event.payload.completion_failure) return;
      const status =
        typeof event.payload.status === 'number'
          ? event.payload.status
          : undefined;
      const pause = classifyRecoverableModelPause(
        String(event.payload.message ?? ''),
        status,
        undefined,
        runErrorCodes(event.payload),
      );
      if (!pause) {
        if (
          event.payload.network_failure === true &&
          hasResumableBranchTip(this.store, sessionId)
        )
          this.store.noteNetworkInterrupted(
            sessionId,
            this.store.get(sessionId)?.head ?? null,
          );
        return;
      }
      const head = this.store.get(sessionId)?.head ?? null;
      const candidate: ModelPauseState = {
        sessionId,
        head,
        reason: pause.reason,
        message: String(event.payload.message ?? ''),
        ...(pause.status !== undefined ? { status: pause.status } : {}),
        model: this.harness.model.model,
        pausedAt: Date.now(),
      };
      if (canAutoResumePausedTurn(this.store, candidate, sessionId)) {
        this.pausedTurns.set(sessionId, candidate);
        this.store.setPausedTurn(candidate);
      }
    });
  }
  private wrapModel(model: ChatModel): ChatModel {
    if (!this.options.wrapModel || this.wrappedModels.has(model)) return model;
    const previous = this.modelWrappers.get(model);
    if (previous) return previous;
    const wrapped = this.options.wrapModel(model);
    if (!wrapped || typeof wrapped.complete !== 'function')
      throw new Error('model wrapper must return a ChatModel');
    this.modelWrappers.set(model, wrapped);
    this.wrappedModels.add(wrapped);
    return wrapped;
  }
  private createHarness(modelOverride?: ChatModel): Harness {
    // The tools a loaded pack declared belong to the session that loaded it
    this.packTools = [];
    this.packToolNotes = new Map();
    const model =
      modelOverride ??
      this.baseModel ??
      this.gatewayModel(this.options.settings);
    if (model instanceof GatewayModel && !this.authFingerprint)
      this.authFingerprint = this.savedConnectionFingerprint();
    this.baseModel = model;
    const system = this.systemPrompt(model.model);
    const vision = this.visionForRun();
    let tools = buildTools(this.sandbox, {
      readFiles: this.readFiles,
      ...(this.mutationTools ? { mutationTools: this.mutationTools } : {}),
      memoryIndexRead: (path, sessionId) =>
        this.memoryIndexInPrompt(path, sessionId),
      knowledge: new KnowledgeService(
        this.options.home,
        this.options.knowledgeAccess,
      ),
      knowledgeShare: (args, signal) =>
        prepareKnowledgeShare({
          service: new KnowledgeService(
            this.options.home,
            this.options.knowledgeAccess,
          ),
          connection: this.knowledge,
          binding: () => this.options.settings.knowledge_sync.binding,
          snapshot: String(args.snapshot),
          object: String(args.object),
          ...(typeof args.team_path === 'string'
            ? { teamPath: args.team_path }
            : {}),
          signal,
        }),
      fileMutations: this.options.fileMutations,
      captures: this.captures,
      jobs: this.jobs,
      sendToJob: (context, jobId, message) =>
        this.sendToJob(context, jobId, message),
      ...(vision
        ? {
            vision: (paths: string[], question: string, context: ToolContext) =>
              this.describeImages(vision, paths, question, context),
          }
        : {}),
      displayCommand: (raw, context) =>
        this.jobs.redact(raw, context.sessionId),
      rawWorkflowCommand: (context) =>
        Boolean(
          context.callId &&
          this.workflowScriptCommands.has(
            `${context.sessionId}\0${context.callId}`,
          ),
        ),
      onWorkflowCommandResult: (sessionId, callId, result) => {
        this.workflowCommandResults.set(`${sessionId}\0${callId}`, result);
      },
      localSkills: {
        onPackSync: (item) => this.syncPackHooks(item),
        home: this.options.home,
        settings: () => this.options.settings,
        secrets: () => this.runSecrets(),
        variables: () => this.runVariables(),
        root: this.skillsPacksRoot(),
        ...(this.options.nodeExecutable
          ? { nodeExecutable: this.options.nodeExecutable }
          : {}),
        // Paths in a pack differ in more than case (its manifest refuses others), and a case-blind disk opens
        // `tools/Convert.mjs` as `tools/convert.mjs`
        // Only a script whose typed tool the caller has is sent to it
        typed: (pack, script, sessionId) => {
          const name = this.packTools.find(
            (item) =>
              item.pack === pack &&
              item.script.toLowerCase() === script.toLowerCase(),
          )?.tool.name;
          const tools =
            (sessionId && this.childHarnesses.get(sessionId)?.harness.tools) ||
            this.harness.tools;
          return name && tools.some((tool) => tool.name === name)
            ? name
            : undefined;
        },
      },
      screenshot:
        this.options.screenshot === false
          ? undefined
          : (this.options.screenshot ?? (canScreenshot() ? {} : undefined)),
      todos: (todos) => {
        this.todos = todos;
        this.bus.emit('todo_list', { payload: { todos } });
      },
      skill: async (name, signal, reference, context) => {
        const body = loadSkillBody(
          name,
          this.skills,
          reference,
          this.sandbox.credentialFiles,
        );
        const tools = await this.activateSkillHooks(
          name,
          signal,
          context?.sessionId,
        );
        const { problems } = this.applySkillTools(
          findSkill(name, this.skills)!,
          'model',
          context?.sessionId,
        );
        return [
          body,
          tools,
          problems.length
            ? `Circle did not apply:\n${problems.map((line) => `- ${line}`).join('\n')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n\n');
      },
      question: async (args, context) =>
        askQuestions(this.options.home, this.sandbox, args, context.signal, {
          ask: this.options.question,
          secret: this.options.secret,
          keep: (name, value) => this.keepVariable(name, value),
        }),
      plan: async (enabled, context) => {
        const { file, path } = this.planFile;
        if (enabled) {
          this.setPlanMode(true);
          return `Plan mode is on: research, write the plan to ${file}, then call plan_exit.`;
        }
        if (!this.options.question)
          throw new Error('plan_exit requires an interactive answer');
        const reply = await this.options.question(
          {
            questions: [
              {
                question: `The plan is ready: ${shownPath(path)}\nHow should Circle go on?`,
                header: 'plan',
                options: (Object.keys(PLAN_CHOICES) as PlanChoice[]).map(
                  (choice) => ({
                    label: PLAN_CHOICES[choice],
                    description: PLAN_CHOICE_NOTES[choice],
                  }),
                ),
                multiple: false,
                // Written words say what to change
                custom: true,
              },
            ],
            // The desktop shows its plan card for this question, beside the plan
            plan: { file },
          },
          context.signal,
        );
        context.signal.throwIfAborted();
        const { choice, words } = planAnswer(reply);
        if (choice === 'auto' || choice === 'manual') {
          this.setMode(choice);
          return (
            (choice === 'auto'
              ? 'Plan mode is off and auto mode is on: changes run without asking.'
              : 'Plan mode is off: each change asks the user first.') +
            ` Implement the plan in ${file} now.` +
            (words ? ` The user added: ${words}` : '')
          );
        }
        if (choice === 'change')
          return words
            ? `The user wants the plan changed before it is implemented. They said: ${words}\nRevise ${file}, then call plan_exit again.`
            : `The user wants the plan changed but did not say how. Ask what to change with question, revise ${file}, then call plan_exit again.`;
        if (choice === 'keep')
          return `The user is keeping the plan in ${file} and does not want it implemented now. Plan mode stays on. Change nothing, and end your turn with one short line.`;
        return 'The user closed the question without choosing. Plan mode stays on; end your turn.';
      },
      compact: async (hint, context) => {
        context.signal.throwIfAborted();
        const { model, messages } = this.harness;
        const last = messages.findLast(
          (message) => message.role === 'assistant',
        );
        const budget =
          (last?.request_model === model.model && last.request_budget) ||
          requestBudget(model, {
            system: this.harness.system,
            tools: this.harness.tools,
            messages: this.context.project(context.sessionId),
          });
        return atContextNoticeThreshold(budget)
          ? this.compact(hint, context.signal)
          : 'There is room to continue. Keep working until the context reminder.';
      },
      goal: (args) => {
        const automation = this.openAutomation();
        if (!automation) throw new Error('session is not writable');
        return automation.modelAction(args);
      },
      task: (args, context) => this.runTask(args, context, vision),
      workflow: (args, context) => this.prepareWorkflow(args, context),
    });
    tools.push(this.lsp.tool());
    tools = this.classifyCoreTools(tools);
    tools.push(...(this.options.extraTools ?? []));
    // The editor tools are in the list when the person turned them on, not when
    // the listener happens to be open: a closed bridge says so in its answer, and
    // opening or closing it changes nothing else about the session.
    if (this.options.settings.editor_bridge)
      tools.push(...this.editorBridge.modelTools());
    // The local knowledge store is part of the local context: with it, every knowledge
    // tool is listed from the first request; an isolated embedder lists them after use.
    this.deferredKnowledgeTools =
      this.options.localContext === false
        ? tools.filter(deferredKnowledgeTool)
        : [];
    tools = tools.filter((tool) => !this.deferredKnowledgeTools.includes(tool));
    this.coreTools = tools;
    tools = this.withIntegrationTools(
      tools.filter((tool) => tool.name !== 'wait_jobs'),
    );
    // A new or resumed session after the integrations loaded keeps their subagents.
    if (this.integrationsReady) this.describeSubagents(tools);
    const harness = new Harness({
      commandExecution: {
        epoch: this.jobs.runName,
        forCall: (sessionId, callId) =>
          this.jobs.executionFor(sessionId, callId),
      },
      variables: () => this.runVariables(),
      secrets: () => this.runSecrets(),
      ...(this.options.askBeforeSecrets ? { askBeforeSecrets: true } : {}),
      redact: this.redact,
      model: this.modelWithSearch(model),
      holdTitle: this.options.holdTitle,
      inspect: this.options.inspect,
      tools,
      store: this.store,
      session: this.session,
      policy: this.policy,
      system,
      bus: this.bus,
      headless: this.options.headless,
      approve: this.options.approve
        ? async (call: ToolCall, signal: AbortSignal) =>
            this.noticeWaiting(call, () => this.options.approve!(call, signal))
        : undefined,
      hooks: this.ensureHooks(),
      skills: this.skillScopes,
      hookScreenshot: this.options.hookScreenshot,
      backgroundTasks: () => this.backgroundTasks(),
      backgroundCommand: () =>
        this.jobs.backgroundForeground(this.session.id) > 0,
      userInput: () => this.automation?.userInput(),
      sessionCrons: () => this.automation?.scheduled ?? [],
      stopAutomatic: () => this.automation?.turnLimit(),
      ...(this.nextSessionSource
        ? { sessionSource: this.nextSessionSource }
        : {}),
      priceUsage: (model, usage) =>
        priceCall(this.catalog.facts(model, this.options.settings), usage),
      beforeRun: async (signal) => {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = undefined;
        if (this.ownershipError) throw this.ownershipError;
        this.requireTurnConnection();
        if (this.closing || this.deleting)
          throw new Error('session is closing');
        if (this.userShells.busy) throw new Error('a user command is running');
        if (this.activeCompaction) throw new Error('a compaction is running');
        // What the person agreed to while the last turn ran counts from this one on
        // The memory was switched while the last turn ran
        if (this.autoMemoryStale) {
          this.autoMemoryStale = false;
          this.syncAutoMemory();
          this.instructions = undefined;
        }
        // For the conversation that was open when the person agreed, and no other: another
        // one reads its files when it is opened
        if (this.instructionsStale === this.session.id)
          this.instructions = undefined;
        this.instructionsStale = undefined;
        // A conversation that was kept from a file while the question was open is given its
        // files again, whenever its next turn is
        if (
          this.deniedLater.has(this.session.id) &&
          externalImportsChoice(
            this.options.settings,
            this.options.workspace,
          ) === true
        )
          this.forgetGiven();
        await this.initialize(signal);
        await this.waitForExtensionChanges(signal);
        // An MCP server's list of tools that outlived its ttlMs is listed again, so the turn offers what it lists now
        await this.mcp.refreshExpired(signal);
        this.refreshIntegrationTools();
        // The number may have been set since the tool was described
        if (this.toldWorkflowAgents !== this.workflowAgents)
          this.describeWorkflows(this.harness.tools);
      },
      beforeTurn: (prompt) => {
        this.requireTurnConnection();
        this.promoteKnowledgeTools();
        this.promoteDeferredTools(prompt);
      },
      beforeStep: () => {
        this.knowledge.checkAuthorization();
        this.promoteKnowledgeTools();
        if (
          this.sessionMemory ||
          existsSync(
            join(this.options.home, 'knowledge', 'knowledge.sqlite'),
          ) ||
          // The conversation has asked now: from here on it goes by a copy of its instruction files
          (this.options.localContext !== false &&
            this.instructions?.session !== this.session.id)
        )
          this.refreshSystemPrompt();
        this.instructionHooks();
        this.tellFolder();
        this.userShells.flush();
        const messages = this.jobs.takeNotices(this.harness.sessionId);
        if (messages.length)
          this.store.append(this.harness.sessionId, messages);
      },
      toolBoundary: (tool, args, context) =>
        this.extensionToolBoundary(tool, args, context),
      executeTool: this.options.executeTool,
      ...(vision
        ? {
            vision: (paths: string[], question: string, context: ToolContext) =>
              this.describeImages(vision, paths, question, context),
          }
        : {}),
      saveImageAttachment: (item) =>
        saveMediaAttachment(this.offloadImages(), item, this.harness.sessionId),
      webSearch: (model, query, count, context) =>
        this.searchFromModel(model, query, count, context),
      prepareMessages: (signal, newTurn) => {
        const frame = this.harness.requestFrame();
        return this.context.prepare(
          this.session.id,
          this.harness.model,
          frame.system,
          frame.tools,
          signal,
          false,
          frame.effort,
          newTurn,
        );
      },
      makeRoom: (signal) =>
        this.context.compact(this.session.id, this.harness.model, signal, '', {
          ...this.harness.requestFrame(),
          newTurn: true,
          trigger: 'overflow',
        }),
      settled: () => {
        this.automation?.wake();
        this.releaseIfAway();
        this.waitForInput();
      },
      planFileMutation: (call) => {
        let paths: string[];
        if (call.name === 'write_file' || call.name === 'edit_file')
          paths = [String(call.args.file_path || call.args.path || '')];
        else if (call.name === 'apply_patch') {
          const patch = String(call.args.patchText || '');
          if (/^\*\*\* (?:Delete File|Move to):/m.test(patch)) return false;
          paths = [
            ...patch.matchAll(/^\*\*\* (?:Add File|Update File):\s*(.+)$/gm),
          ].map((match) => match[1]!);
        } else return false;
        try {
          const own = this.planFile.path;
          return (
            paths.length > 0 &&
            paths.every(
              (path) =>
                path.trim() !== '' && this.sandbox.resolvePath(path) === own,
            )
          );
        } catch {
          return false;
        }
      },
      planPrompt: () => planModePrompt(this.planFile.file),
      memoryFileMutation: (call) => this.writesOwnMemory(call),
      instructions: (touch) => this.instructionsOnDemand(touch),
    });
    harness.planMode = restoredPlanMode(harness.messages);
    this.adoptPlan(harness.messages);
    return harness;
  }
  /**
   * `task`: one subagent, run to its report. The conversation starts it, or a subagent starts one of its own while
   * the depth limit allows. Every layer works for the conversation: hooks, processes and MCP servers hear its
   * session, its rules decide the calls, and each subagent is a session of its own under the one that started it.
   */
  private async runTask(
    args: Record<string, unknown>,
    context: ToolContext,
    vision: VisionConnection | undefined,
    launch?: WorkflowLaunch,
  ): Promise<string> {
    context.signal.throwIfAborted();
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    // Who asks: the conversation, or a subagent that starts one of its own
    const spawner = this.childHarnesses.get(context.sessionId);
    const root = spawner?.parent ?? context.sessionId;
    const callerDepth = (spawner?.depth ?? 0) + 1;
    const maxDepth = maxSubagentDepth();
    if (callerDepth > maxDepth)
      throw new Error(
        `a subagent at the depth limit of ${maxDepth} cannot start another`,
      );
    const description = String(args.description || '');
    const resumeArg = args.resume;
    const resuming = resumeArg !== undefined && resumeArg !== null;
    let name: string;
    let custom: CustomSubagent | undefined;
    let meta: SubagentMeta | undefined;
    let existing: Session | undefined;
    let depth = callerDepth;
    if (resuming) {
      if (typeof resumeArg !== 'string' || !resumeArg.trim())
        throw new Error('resume must be a subagent agent_id');
      const resumeId = resumeArg.trim();
      existing = this.store.get(resumeId);
      if (!existing) throw new Error(`subagent ${resumeId} was not found`);
      const seen = new Set<string>([existing.id]);
      let cursor: Session = existing;
      let storedDepth = 0;
      while (cursor.parent_id) {
        const parent = this.store.get(cursor.parent_id);
        if (!parent)
          throw new Error(
            `cannot resume subagent ${resumeId}: parent session is missing`,
          );
        if (seen.has(parent.id))
          throw new Error(
            `cannot resume subagent ${resumeId}: session ancestry has a cycle`,
          );
        seen.add(parent.id);
        cursor = parent;
        storedDepth++;
      }
      if (storedDepth === 0)
        throw new Error(`${resumeId} is not a subagent session`);
      if (existing.workspace !== normalizeWorkspace(this.options.workspace))
        throw new Error(
          `subagent ${resumeId} belongs to a different workspace`,
        );
      if (cursor.id !== root)
        throw new Error(
          `subagent ${resumeId} does not belong to this conversation`,
        );
      if (existing.agent_origin && !launch?.continueKey)
        throw new Error(
          `cannot resume workflow agent ${resumeId}; relaunch the workflow with resume_from_run_id instead`,
        );
      if (
        this.runningSubagents.has(resumeId) ||
        this.childHarnesses.has(resumeId)
      ) {
        const liveJob = this.jobs
          .list(root)
          .find(
            (job) =>
              job.kind === 'agent' &&
              job.agent === resumeId &&
              job.status === 'running',
          );
        throw new Error(
          liveJob
            ? `subagent ${resumeId} is still running as ${liveJob.id}; use send_to_job to steer it instead`
            : `subagent ${resumeId} is still running`,
        );
      }
      meta = readAgentMeta(existing.agent_meta);
      if (!meta)
        throw new Error(
          `cannot resume subagent ${resumeId}: its role metadata was not saved`,
        );
      const requestedType =
        typeof args.subagent_type === 'string' ? args.subagent_type.trim() : '';
      if (requestedType && requestedType !== meta.type)
        throw new Error(
          `cannot resume subagent ${resumeId}: expected subagent_type '${meta.type}', got '${requestedType}'`,
        );
      name = meta.type;
      depth = Math.max(callerDepth, storedDepth);
      if (meta.custom) {
        this.loadSubagentFiles();
        custom = this.customSubagents().find(
          (agent) => agent.spec.name === name,
        );
        if (!custom)
          throw new Error(
            `cannot resume subagent ${resumeId}: definition '${name}' is not available`,
          );
        const hooksHeld = custom.file
          ? this.agentHooksHeld(custom.file)
          : undefined;
        if (meta.hadHooks && (!custom.file?.hooks?.length || hooksHeld))
          throw new Error(
            `cannot resume subagent ${resumeId}: hooks for '${name}' cannot run (${hooksHeld ?? 'hooks removed'})`,
          );
        if (custom.file?.hooks?.length && hooksHeld)
          throw new Error(
            `cannot resume subagent ${resumeId}: hooks for '${name}' are held (${hooksHeld})`,
          );
        if (
          meta.memoryScope &&
          custom.file?.memory &&
          custom.file.memory !== meta.memoryScope
        )
          throw new Error(
            `cannot resume subagent ${resumeId}: definition '${name}' changed memory scope from '${meta.memoryScope}' to '${custom.file.memory}'`,
          );
      }
    } else {
      if (typeof args.subagent_type !== 'string' || !args.subagent_type.trim())
        throw new Error(
          'task requires subagent_type when resume is not set; no work was done',
        );
      name = args.subagent_type.trim();
      // As the folders hold them now: one written this step is found, and one a replaced pack took away is not
      this.loadSubagentFiles();
      custom = this.customSubagents().find((agent) => agent.spec.name === name);
      if (
        !custom &&
        !Object.hasOwn(BUILTIN_SUBAGENT_PROMPTS, name) &&
        !(launch && name === WORKFLOW_AGENT)
      ) {
        this.describeSubagents(this.harness.tools);
        throw new Error('unknown subagent type');
      }
    }
    // A workflow's agents keep to the run's own limit, not to this one
    const limit = maxConcurrentSubagents();
    const running = [...this.runningSubagents.values()].filter(
      (owner) => owner === root,
    ).length;
    if (!launch && running >= limit)
      throw new Error(
        `Concurrent subagent limit reached: ${limit} subagents are running for this conversation. Do not retry this call: do the work yourself, or delegate it once a running subagent has finished.`,
      );
    // Under which its tokens count for a goal. With the budget of that goal spent, nothing more starts
    const under = launch?.jobId ?? (spawner ? context.sessionId : undefined);
    if (this.automation?.turnLimit(under))
      throw new AgentCallError('not run: goal token budget reached');
    const file = custom?.file;
    const caller = spawner?.harness ?? this.harness;
    // A subagent without a model of its own runs on the model of the one that started it; a workflow's script
    // can name one for the call, which comes first
    const ownModel = resuming
      ? launch?.model
      : (launch?.model ?? custom?.spec.model);
    const model = resuming
      ? (ownModel ?? meta!.model) === caller.model.model
        ? this.wrapModel(caller.model)
        : this.modelWithSearch(
            this.gatewayModel(this.options.settings, ownModel ?? meta!.model),
          )
      : ownModel
        ? this.modelWithSearch(
            this.gatewayModel(this.options.settings, ownModel),
          )
        : this.wrapModel(caller.model);
    const childModel = launch ? this.unattended(model) : model;
    // A resolved secret can be needed to run the call. The child label and title
    // request use the description from before argument expansion.
    const displayedTask = this.jobs.redact(
      String(context.rawArgs?.description ?? description),
      context.sessionId,
    );
    const session =
      existing ??
      this.store.create(
        this.options.workspace,
        childModel.model,
        `${name}: ${displayedTask}`,
        undefined,
        context.sessionId,
      );
    if (launch) this.store.saveAgentOrigin(session.id, launch.origin);
    this.automation?.workerStarted(session.id, under);
    // Its place counts until it ends, here or as a job
    if (!launch) this.runningSubagents.set(session.id, root);
    launch?.session(session.id);
    try {
      this.childJobOwners.set(session.id, {
        sessionId: root,
        parent: session.id,
        startedBy: 'model',
      });
      if (!resuming) {
        const parentState = this.store.contextState(context.sessionId);
        this.store.setContextState(context.sessionId, {
          ...parentState,
          subagentSessionIds: [
            ...new Set([...(parentState.subagentSessionIds ?? []), session.id]),
          ],
        });
      }
      const childBus = new EventBus(session.id);
      let backgroundJob: Job | undefined;
      let backgroundLog: ((text: string) => void) | undefined;
      let jobActivity: AgentActivityState | undefined;
      let lastJobDetail: string | undefined;
      const redactDetail = (text: string): string =>
        this.jobs.redact(text, session.id);
      const updateJobDetail = (detail: string): void => {
        if (!backgroundJob) return;
        const clean = redactDetail(detail);
        if (clean !== lastJobDetail) {
          lastJobDetail = clean;
          this.jobs.activity(backgroundJob.id, clean);
        }
      };
      // The job a card waits under: its own, the one of the background subagent it works under, or its workflow's
      const jobOf = (): string | undefined =>
        launch?.jobId ?? backgroundJob?.id ?? spawner?.job();
      let silence: Error | undefined;
      // A cancellation can fail while saving the input queue. Observe that
      // failure immediately and keep it with the reason for stopping the task.
      let cancellation: Promise<void> | undefined;
      const stopChild = () => {
        cancellation ??= child.cancel().catch((error: unknown) => {
          const reason = silence ?? launch?.failure ?? context.signal.reason;
          if (
            reason instanceof Error &&
            reason.cause === undefined &&
            Object.isExtensible(reason)
          )
            reason.cause = error;
        });
      };
      const silenceMs = agentStallMs();
      const watch = launch
        ? undefined
        : silenceWatch(
            silenceMs,
            this.options.workflowStallTimer ?? realStallTimer,
            () => {
              silence = new Error(
                `subagent ${name} stopped after ${silenceMs} ms without model output`,
              );
              stopChild();
            },
          );
      let structuredError = '';
      const structuredFailure = (
        why: string,
        what = "the agent's output did not fit its schema",
      ): AgentCallError => {
        const structuredTries = launch!.structured.used;
        return new AgentCallError(
          why
            ? `${what} after ${structuredTries} ${structuredTries === 1 ? 'try' : 'tries'}: ${why}`
            : what,
        );
      };
      const interact = async <T>(
        action: (origin: InteractionContext) => Promise<T>,
      ): Promise<T> => {
        const jobId = jobOf();
        // what the job said it was doing comes back once the answer is in
        const before = jobId ? this.jobs.get(jobId)?.detail : undefined;
        if (jobId) {
          if (backgroundJob?.id === jobId) lastJobDetail = 'waiting for you';
          this.jobs.activity(jobId, 'waiting for you');
        }
        try {
          return await action({ jobId, name, agent: session.id });
        } finally {
          if (jobId) {
            if (backgroundJob?.id === jobId) {
              updateJobDetail(
                jobActivity?.lastStep ??
                  (before && before !== 'waiting for you' ? before : 'working'),
              );
            } else {
              this.jobs.activity(
                jobId,
                before && before !== 'waiting for you' ? before : 'working',
              );
            }
          }
        }
      };
      childBus.subscribe((event) => {
        launch?.observe(event);
        // A call that does not fit the schema is refused before it runs: each refusal is one try
        if (
          launch?.schema &&
          event.kind === 'tool_result' &&
          event.payload.name === STRUCTURED_OUTPUT &&
          event.payload.status === 'error' &&
          !event.payload.not_run &&
          !launch.failure &&
          !context.signal.aborted &&
          launch.value === undefined
        ) {
          structuredError = String(event.payload.output ?? '');
          if (!event.payload.recoverable) {
            launch.failure = new AgentCallError(structuredError);
            stopChild();
          } else if (++launch.structured.used >= launch.structured.limit) {
            launch.failure = structuredFailure(structuredError);
            stopChild();
          }
        }
        if (event.kind === 'tool_call') {
          // The log keeps the whole call for the model to read; the strip shows the
          // step as a tool row does, `Write(notes/a.md)`, not its raw JSON.
          backgroundLog?.(
            `${event.payload.name}(${JSON.stringify(event.payload.args)})`,
          );
          lastJobDetail = undefined;
        }
        if (event.kind === 'llm_end') {
          backgroundLog?.(
            String((event.payload.message as Message)?.content || ''),
          );
          lastJobDetail = undefined;
        }
        jobActivity = stepAgentActivity(jobActivity, event);
        if (event.kind !== 'run_end' && event.kind !== 'run_error')
          updateJobDetail(jobActivity.activity);
        // A subagent that works under a background job, its own or one above it, is that job's work
        const jobId = jobOf();
        this.bus.emit(event.kind, {
          payload: event.payload,
          usage: event.usage,
          tags: {
            subagent: session.id,
            name,
            ...(jobId ? { job_id: jobId } : {}),
            ...(launch
              ? {
                  job_id: launch.jobId,
                  workflow: launch.run,
                  label: launch.label,
                }
              : {}),
          },
          parent_run_id: context.sessionId,
        });
      });
      const builtinReadOnly = resuming
        ? Boolean(meta!.builtinReadOnly)
        : !custom && READ_ONLY_BUILTINS.has(name);
      const withholds = custom?.withholds ?? (() => false);
      const callerWithheld = this.skillScopes.withheld(context.sessionId);
      const serverTools = custom?.serverTools ?? [];
      // A memory of its own, where its definition gives it one and the session keeps memories
      const memory =
        resuming && (!meta!.memoryScope || file?.memory !== meta!.memoryScope)
          ? undefined
          : this.agentMemoryFor(file, name);
      // With a memory come the tools that read and write it, whatever its own list says;
      // `disallowedTools` still takes one away
      const memoryTools = memory
        ? this.allTools.filter(
            (tool) =>
              MEMORY_TOOLS.has(tool.name) &&
              !custom?.tools?.some((item) => item.name === tool.name),
          )
        : [];
      const savedToolNames = resuming ? new Set(meta!.toolNames) : undefined;
      const allows = (tool: Tool): boolean =>
        (!savedToolNames || savedToolNames.has(tool.name)) &&
        tool.subagents !== false &&
        !NOT_FOR_SUBAGENTS.has(tool.name) &&
        (tool.name !== 'task' || depth < maxDepth) &&
        (!builtinReadOnly || EXPLORE_TOOLS.has(tool.name)) &&
        (!custom?.tools ||
          custom.tools.some((item) => item.name === tool.name) ||
          serverTools.some((item) => item.name === tool.name) ||
          memoryTools.some((item) => item.name === tool.name)) &&
        !withholds(tool.name) &&
        !callerWithheld?.has(tool.name);
      const pool = custom?.tools
        ? [
            ...custom.tools,
            ...serverTools.filter((tool) => !custom.tools!.includes(tool)),
            ...memoryTools,
          ]
        : this.allTools;
      const childTools = pool.filter(allows);
      const jobTools = buildTools(this.sandbox, {
        fileMutations: this.options.fileMutations,
        captures: this.captures,
        jobs: this.jobs,
        sendToJob: (context, jobId, message) =>
          this.sendToJob(context, jobId, message),
        ...(vision
          ? {
              vision: (
                paths: string[],
                question: string,
                context: ToolContext,
              ) => this.describeImages(vision, paths, question, context),
            }
          : {}),
        displayCommand: (raw, context) =>
          this.jobs.redact(raw, context.sessionId),
        jobOwner: () => ({
          sessionId: root,
          parent: backgroundJob?.id ?? session.id,
          startedBy: 'model',
        }),
      });
      let ownedChildTools = this.classifyCoreTools(
        childTools.map((tool) =>
          tool.name === 'write_todos'
            ? {
                ...tool,
                run: async (args: Record<string, unknown>) => {
                  childBus.emit('todo_list', {
                    payload: { todos: args.todos },
                  });
                  return 'Updated todo list.';
                },
              }
            : tool.name === 'task'
              ? foregroundTask(tool)
              : ['execute', 'list_jobs', 'stop_job', 'wait_jobs'].includes(
                    tool.name,
                  )
                ? jobTools.find((jobTool) => jobTool.name === tool.name)!
                : tool,
        ),
      );
      // How a workflow agent with a schema hands back its value: the schema is the tool's own
      if (launch?.schema)
        ownedChildTools.push({
          name: STRUCTURED_OUTPUT,
          description:
            'Return your result to the script that started you: call this once, when your work is done, with the result as the arguments. A call that does not fit the schema is refused with the reason; call it again with corrected arguments. Text you write is not read.',
          parameters: launch.schema,
          effect: 'read',
          approval: false,
          variables: false,
          run: async (args) => {
            launch.value = structuredClone(args);
            // Nothing is left for it to do: its turn ends with this call
            child.endTurnAfterCalls();
            return 'Your result is recorded. Your work is done.';
          },
        });
      ownedChildTools = sortTools(ownedChildTools);
      const workflowRun = launch?.run ?? spawner?.workflowRun;
      const workflowTraceId = launch?.traceId ?? spawner?.workflowTraceId;
      const workflowStepId = launch
        ? `${launch.run}-${launch.origin.index}`
        : spawner?.workflowStepId;
      // Its permission mode, decided again for each call: the conversation's can change while it works
      const wanted = file?.permissionMode;
      const savedWanted = meta?.permissionMode as
        SubagentPermissionMode | undefined;
      const approval = () =>
        resuming
          ? mergeSubagentApproval(this.policy.mode(root), savedWanted, wanted)
          : subagentApproval(this.policy.mode(root), wanted);
      // A read-only conversation, or a read-only subagent that started this one, keeps it read-only
      const callerReadOnly = (): boolean =>
        spawner ? spawner.harness.readOnly : this.harness.planMode;
      // Its own hooks, for its calls and its stop: a project's definition waits for its folder to be trusted
      const agentHooks =
        file?.hooks?.length && !this.agentHooksHeld(file)
          ? this.namedHooks(file.hooks)
          : undefined;
      const effectiveEffort = resuming
        ? (launch?.effort ?? meta!.effort)
        : (launch?.effort ?? custom?.spec.effort);
      const effectiveMaxTurns = resuming
        ? meta!.maxTurns !== undefined && file?.maxTurns !== undefined
          ? Math.min(meta!.maxTurns, file.maxTurns)
          : (meta!.maxTurns ?? file?.maxTurns)
        : file?.maxTurns;
      const liveSuffix = this.subagentContextSuffix(
        root,
        ownedChildTools,
        builtinReadOnly,
        callerReadOnly() ||
          ((wanted !== undefined || savedWanted !== undefined) &&
            approval().readOnly),
        approval().dontAsk,
        agentHooks,
      );
      // The instruction files the conversation goes by, as it read them: a subagent starts with
      // them, but for the read-only ones that ship with Circle and a definition that leaves
      // them out. What holds for a folder below the workspace comes to any of them as it
      // works there.
      const startFiles =
        resuming || builtinReadOnly || file?.omitInstructions === true
          ? undefined
          : (this.instructions?.files ?? this.sessionInstructions());
      const system = resuming
        ? launch?.schema && !meta!.system.includes(STRUCTURED_OUTPUT_PROMPT)
          ? meta!.system + '\n\n' + STRUCTURED_OUTPUT_PROMPT
          : meta!.system
        : (custom?.spec.system_prompt ??
            (launch && name === WORKFLOW_AGENT
              ? workflowAgentPrompt()
              : builtinSubagentPrompt(name))) +
          (launch?.schema ? '\n\n' + STRUCTURED_OUTPUT_PROMPT : '') +
          '\n' +
          (file?.sessionPrompt === true
            ? this.promptWithoutMemory()
            : ownPromptContext(
                this.options.workspace,
                ownModel ?? caller.model.model,
                this.options.settings.auth.protocol,
                {
                  outputFolder: this.commandOutputFolder(),
                  variables: this.runVariables(),
                  secrets: Object.keys(this.runSecrets()).sort(),
                  ...(startFiles
                    ? {
                        instructions: startFiles,
                        noContextFiles: this.runOptions.no_context_files,
                      }
                    : {}),
                },
              )) +
          (memory
            ? '\n\n' +
              agentMemoryPrompt(
                memory.dir,
                memory.scope,
                memory.index,
                callerReadOnly() ||
                  (wanted !== undefined && approval().readOnly),
              )
            : '') +
          liveSuffix;
      if (!resuming && (!launch || launch.continueKey)) {
        this.store.saveAgentMeta(session.id, {
          type: name,
          model: childModel.model,
          ...(effectiveEffort ? { effort: effectiveEffort } : {}),
          system,
          contextSuffix: liveSuffix,
          toolNames: ownedChildTools
            .map((tool) => tool.name)
            .filter((toolName) => toolName !== STRUCTURED_OUTPUT),
          ...(wanted ? { permissionMode: wanted } : {}),
          ...(file?.maxTurns ? { maxTurns: file.maxTurns } : {}),
          ...(memory ? { memoryScope: memory.scope } : {}),
          ...(agentHooks ? { hadHooks: true } : {}),
          ...(builtinReadOnly ? { builtinReadOnly: true } : {}),
          ...(custom ? { custom: true } : {}),
          ...(launch?.continueKey ? { continueKey: launch.continueKey } : {}),
        });
      }
      const missingTools = resuming
        ? meta!.toolNames.filter(
            (toolName) =>
              !ownedChildTools.some((tool) => tool.name === toolName),
          )
        : [];
      const suffixChanged =
        resuming &&
        meta!.contextSuffix !== undefined &&
        liveSuffix !== meta!.contextSuffix;
      const resumeReminder: Message | undefined =
        missingTools.length || suffixChanged
          ? {
              id: randomUUID(),
              role: 'user',
              internal: 'subagent_resume',
              content:
                '<system-reminder data-source="circle-subagent-resume">\n' +
                [
                  missingTools.length
                    ? `Tools no longer available in this resumed run: ${missingTools.join(', ')}.`
                    : '',
                  suffixChanged
                    ? liveSuffix ||
                      'Live subagent context constraints changed since the previous run.'
                    : '',
                ]
                  .filter(Boolean)
                  .join('\n') +
                '\n</system-reminder>',
            }
          : undefined;
      const child: Harness = new Harness({
        ...(launch?.schema ? { resultTool: STRUCTURED_OUTPUT } : {}),
        modelActivity:
          launch?.activity ??
          ((kind) => {
            if (!silence) watch?.(kind);
          }),
        commandExecution: {
          epoch: this.jobs.runName,
          forCall: (sessionId, callId) =>
            this.jobs.executionFor(sessionId, callId),
        },
        variables: () => this.runVariables(),
        secrets: () => this.runSecrets(),
        ...(this.options.askBeforeSecrets ? { askBeforeSecrets: true } : {}),
        redact: this.redact,
        model: childModel,
        // Hooks, MCP servers and its processes hear the conversation's session, with this one as the agent's
        agent: { sessionId: root, type: name },
        // A depth of its own: the workflow call's or the definition's, unless the run's CIRCLE_REASONING_EFFORT
        // says otherwise (#549)
        ...(effectiveEffort
          ? {
              effort: defaultEffort(
                this.options.settings.auth.protocol,
                effectiveEffort,
              ),
            }
          : {}),
        ...(agentHooks ? { agentHooks } : {}),
        ...(wanted || savedWanted
          ? {
              approvalMode: () => approval().mode,
              dontAsk: () => approval().dontAsk,
            }
          : {}),
        ...(effectiveMaxTurns ? { maxTurns: effectiveMaxTurns } : {}),
        ...(workflowRun
          ? {
              extraAllowed: (tool: string, args: Record<string, unknown>) =>
                this.workflowAllows(workflowRun, tool, args),
              workflowExecutionId: workflowRun,
            }
          : {}),
        ...(workflowStepId ? { stepId: workflowStepId } : {}),
        ...(workflowTraceId ? { traceId: workflowTraceId } : {}),
        tools: ownedChildTools,
        store: this.store,
        session,
        policy: this.policy,
        system,
        bus: childBus,
        approve: this.options.approve
          ? (call, signal) =>
              this.noticeWaiting(call, () =>
                interact((origin) =>
                  this.options.approve!(call, signal, origin),
                ),
              )
          : undefined,
        hooks: this.ensureHooks(),
        skills: this.skillScopes,
        hookScreenshot: this.options.hookScreenshot,
        sessionHooks: false,
        // One that works for a goal ends with the goal's budget
        stopAutomatic: (reports) =>
          this.automation?.turnLimit(session.id, reports),
        // What holds for the files it works on is its to read too, in its own conversation
        instructions: (touch) => this.instructionsOnDemand(touch),
        // A write to its own memory is not asked about, as the conversation's to its own is not
        ...(memory
          ? {
              memoryFileMutation: (call: ToolCall) =>
                this.writesAgentMemory(call, session.id),
            }
          : {}),
        headless: this.options.headless,
        approvalSessionId: root,
        priceUsage: (model, usage) =>
          priceCall(this.catalog.facts(model, this.options.settings), usage),
        parentPlanMode: () =>
          callerReadOnly() ||
          ((wanted !== undefined || savedWanted !== undefined) &&
            approval().readOnly),
        toolBoundary: (tool, args, context) =>
          this.extensionToolBoundary(tool, args, context),
        executeTool: this.options.executeTool,
        ...(vision
          ? {
              vision: (
                paths: string[],
                question: string,
                context: ToolContext,
              ) => this.describeImages(vision, paths, question, context),
            }
          : {}),
        saveImageAttachment: (item) =>
          saveMediaAttachment(this.offloadImages(), item, session.id),
        webSearch: (model, query, count, context) =>
          this.searchFromModel(model, query, count, context),
        prepareMessages: (signal, newTurn): Promise<Message[]> => {
          const frame = child.requestFrame();
          return this.context
            .prepare(
              session.id,
              child.model,
              frame.system,
              frame.tools,
              signal,
              true,
              frame.effort,
              newTurn,
            )
            .then((messages) => {
              // Read means this: the message is in the request that goes to the
              // model now. Its row exists from the moment it was queued, so the
              // store says nothing about whether the subagent has met it yet.
              const job = backgroundJob;
              const channel = job ? this.channels.get(job.id) : undefined;
              if (job && channel?.waiting) {
                channel.sent = channel.sent.filter(
                  (mark) =>
                    !messages.some((message) =>
                      String(message.content ?? '').includes(`about="${mark}"`),
                    ),
                );
                channel.waiting = channel.sent.length;
                this.jobs.pending(job.id, channel.waiting);
              }
              return messages;
            });
        },
      });
      child.planMode = builtinReadOnly;
      const runChild = async (signal: AbortSignal): Promise<string> => {
        const abort = (): void => {
          stopChild();
        };
        signal.addEventListener('abort', abort, { once: true });
        // While it runs, a skill it loads can add its pack's tools to it, and it can start subagents of its own
        // Its folder is a memory, for it alone, while it runs
        if (memory) {
          this.agentMemories.set(session.id, memory);
          this.sandbox.setAgentMemory(session.id, memory.dir, memory.real);
        }
        this.childHarnesses.set(session.id, {
          harness: child,
          allows,
          type: name,
          parent: root,
          depth,
          job: jobOf,
          ...(workflowRun ? { workflowRun } : {}),
          ...(workflowStepId ? { workflowStepId } : {}),
          ...(workflowTraceId ? { workflowTraceId } : {}),
        });
        const agent = { sessionId: root, id: session.id, type: name };
        try {
          signal.throwIfAborted();
          // SubagentStart hooks (#557): what they say back starts its conversation
          await this.subagentStartHooks(child, agent, description, signal);
          if (!resuming) {
            // Named role subagents receive only their own declared skills unless sessionPrompt: true opts into caller skills.
            await this.preloadSkills(
              uniqueSkillNames([
                ...(file?.skills ?? []),
                ...(file?.sessionPrompt === true && !launch
                  ? this.callerLoadedSkills(context.sessionId)
                  : []),
              ]),
              session.id,
              description,
              signal,
            );
            if (this.options.agentTitles)
              this.harness.nameAgent(session, displayedTask, childModel);
          }
          if (resumeReminder) this.store.append(session.id, [resumeReminder]);
          if (resuming) {
            const pending = child.recoverableInputs;
            if (pending.items.length)
              child.resolveInputs({
                ids: pending.items.map((item) => item.id),
                expectedVersion: pending.version,
                operationId: `resume-${randomUUID()}`,
                action: 'resume',
              });
          }
          let { answer } = await child.run(description);
          /** The goal it works for has spent its budget: nothing sends it on. */
          const spent = () =>
            this.automation?.turnLimit(session.id) !== undefined;
          // SubagentStop hooks can send it back to work, a few times in a row at most, while it has turns left
          for (let again = 0; ; again++) {
            const next = await this.subagentStopHooks(
              child,
              agent,
              answer,
              again > 0,
              signal,
              agentHooks,
            );
            if (next === undefined || child.stoppedAtTurnLimit || spent())
              break;
            if (again >= stopHookCap()) {
              child.hookContext(
                {
                  ...combineOutcomes('SubagentStop', [], undefined, {}),
                  notices: [{ kind: 'limit', name: 'SubagentStop' }],
                },
                'SubagentStop',
              );
              break;
            }
            ({ answer } = await child.run(next));
          }
          // A workflow agent with a schema hands its value back through structured_output: one that ends without
          // calling it is told again, within its tries
          while (launch?.schema && launch.value === undefined) {
            if (launch.failure) throw launch.failure;
            signal.throwIfAborted();
            // Its requests ran out: no try of its own, and nothing that did not fit
            if (child.stoppedAtTurnLimit)
              throw structuredFailure(
                structuredError,
                `the agent used all ${file?.maxTurns} model ${file?.maxTurns === 1 ? 'request' : 'requests'} (maxTurns) and handed back no result`,
              );
            if (spent())
              throw structuredFailure(
                structuredError,
                'the token budget of the goal was spent before the agent handed back a result',
              );
            launch.structured.used++;
            if (launch.structured.used >= launch.structured.limit)
              throw structuredFailure(
                structuredError || 'it ended without calling structured_output',
              );
            structuredError = 'it ended without calling structured_output';
            ({ answer } = await child.run(STRUCTURED_OUTPUT_REMINDER));
          }
          if (silence) throw silence;
          return child.stoppedAtTurnLimit
            ? `Partial result: this subagent used its ${effectiveMaxTurns} turns (maxTurns) before it finished.\n\n${answer.trim() || '(it wrote no report)'}`
            : answer;
        } catch (error) {
          if (silence && !signal.aborted) throw silence;
          throw error;
        } finally {
          watch?.('end');
          signal.removeEventListener('abort', abort);
          await cancellation;
          await this.jobs.stopOwned(backgroundJob?.id ?? session.id);
          this.childJobOwners.delete(session.id);
          this.childHarnesses.delete(session.id);
          this.agentMemories.delete(session.id);
          this.sandbox.dropAgentMemory(session.id);
          this.runningSubagents.delete(session.id);
          this.skillScopes.drop(session.id);
        }
      };
      // A subagent's own subagents run in the foreground: it waits for each report
      if (
        !spawner &&
        !launch &&
        (args.background === true || file?.background === true)
      ) {
        context.signal.throwIfAborted();
        const job = this.jobs.startAgent(
          `${name}: ${displayedTask}`,
          { sessionId: root, startedBy: 'model' },
          async (signal, log, job) => {
            backgroundJob = job;
            if (jobActivity) updateJobDetail(jobActivity.activity);
            this.childJobOwners.set(session.id, {
              sessionId: root,
              parent: job.id,
              startedBy: 'model',
            });
            // Open only now: before this call there is no job id to answer to, and
            // after it the harness is there to take the message.
            this.channels.set(job.id, {
              harness: child,
              waiting: 0,
              sent: [],
            });
            backgroundLog = log;
            try {
              return await runChild(signal);
            } finally {
              // A message the subagent never reached stays in that session's
              // queue, where its own transcript shows it. Nothing here pretends a
              // delivery that did not happen, and no count survives the job.
              this.channels.delete(job.id);
              this.jobs.pending(job.id, 0);
            }
          },
          session.id,
        );
        return `In background: ${jobLine(job)} · agent ${session.id}. The subagent report will arrive as a notice; do not poll or sleep.`;
      }
      const result = await runChild(context.signal);
      return launch
        ? result
        : result
          ? `${result}\n\nagent_id: ${session.id}`
          : `agent_id: ${session.id}`;
    } catch (error) {
      this.runningSubagents.delete(session.id);
      this.childJobOwners.delete(session.id);
      throw error;
    }
  }
  private subagentContextSuffix(
    root: string,
    childTools: Tool[],
    builtinReadOnly: boolean,
    inheritedReadOnly: boolean,
    dontAsk: boolean,
    agentHooks?: HookDefinition[],
  ): string {
    const lines: string[] = [];
    const childReadOnly = builtinReadOnly || inheritedReadOnly;
    const plan = this.planFile;
    const planExists = existsSync(plan.path);
    if (this.harness.planMode || planExists) {
      const state = childReadOnly
        ? 'read-only in this subagent'
        : planExists
          ? 'exists on disk'
          : 'not yet created';
      lines.push(`- Session plan file: ${plan.file} (${state}).`);
    }
    if (inheritedReadOnly && !builtinReadOnly) {
      lines.push(
        '- Read-only constraint: workspace file writes and command execution are disabled in this subagent.',
      );
    } else if (dontAsk) {
      lines.push(
        '- Permission mode (dontAsk): unapproved write or execute actions are automatically refused.',
      );
    }
    const ruleTools = [
      ...new Set(childTools.flatMap((tool) => judgingRuleTools(tool.name))),
    ];
    const seenDeny = new Set<string>();
    const denyLines: string[] = [];
    for (const source of ruleSources(
      this.options.home,
      this.options.workspace,
    )) {
      for (const rule of source.rules) {
        if (
          rule.effect !== 'deny' ||
          !ruleTools.some((tool) =>
            ruleNames(rule, tool, this.mcp.mcpTool(tool), source.layer),
          )
        )
          continue;
        const key = `${rule.tool}\0${rule.pattern}`;
        if (seenDeny.has(key)) continue;
        seenDeny.add(key);
        const label =
          rule.label && rule.label !== rule.pattern ? ` (${rule.label})` : '';
        denyLines.push(
          `- Denied by ${ruleWhere(source.layer)}: ${rule.tool} matching ${JSON.stringify(rule.pattern)}${label}.`,
        );
      }
    }
    lines.push(...denyLines);
    const runner = this.ensureHooks();
    if (!runner.loaded.disabled) {
      const seenHooks = new Set<string>();
      for (const hook of [...runner.active(), ...(agentHooks ?? [])]) {
        if (hook.event !== 'PreToolUse' && hook.event !== 'PermissionRequest')
          continue;
        const matcher = hook.matcherText || '*';
        const condition = hook.condition?.text
          ? `, if ${hook.condition.text}`
          : '';
        const key = `${hook.event}\0${matcher}\0${condition}`;
        if (seenHooks.has(key)) continue;
        seenHooks.add(key);
        lines.push(
          `- ${hook.event} guard active for matcher ${JSON.stringify(matcher)}${condition}.`,
        );
      }
    }
    if (!lines.length) return '';
    const block = `<subagent_context>\n${lines.join('\n')}\n</subagent_context>`;
    return '\n\n' + this.jobs.redact(block, root);
  }
  /**
   * The skills a definition preloads, in its conversation before its task: each loaded as the `skill` tool loads it,
   * its hooks and its pack's tools included. One that is not installed is left out, and `/agents` says so.
   */
  private async preloadSkills(
    names: string[],
    sessionId: string,
    task: string,
    signal: AbortSignal,
  ): Promise<void> {
    for (const name of names) {
      let body: string;
      try {
        body = loadSkillBody(
          name,
          this.skills,
          undefined,
          this.sandbox.credentialFiles,
        );
      } catch {
        continue;
      }
      const tools = await this.activateSkillHooks(name, signal, sessionId);
      signal.throwIfAborted();
      body = this.redact(body, {}, () => [task]);
      this.store.append(sessionId, [
        {
          id: randomUUID(),
          role: 'user',
          internal: 'skill',
          content:
            `[Circle system] Skill \`${name}\` is preloaded for this task. Follow it.\n\n${body}` +
            (tools ? `\n\n${tools}` : ''),
        },
      ]);
    }
  }
  /** The workflow runs this runtime started, by id: the engine and its job. */
  private workflowRuns = new Map<string, { run: WorkflowRun; job?: string }>();
  private workflowApprovals = new Map<string, readonly ToolGrant[]>();
  private workflowScriptCommands = new Set<string>();
  private workflowCommandResults = new Map<string, WorkflowCommandResult>();
  private workflowAllows(
    runId: string,
    tool: string,
    args: Record<string, unknown>,
  ): boolean {
    const grants = this.workflowApprovals.get(runId);
    return grants
      ? grantsAllow(grants, tool, args, this.options.workspace)
      : false;
  }
  /** Where a project's workflow runs keep their scripts, journals, records and results. */
  get workflowRunsFolder(): string {
    return join(
      this.sandbox.offloadRoot ??
        projectDataDir(this.options.workspace, this.options.home),
      WORKFLOW_RUNS_FOLDER,
    );
  }
  /** Where installed packs are: the folders `skill_install` puts them in. */
  private packsRoot(): string {
    return (
      this.options.localSkillsRoot ??
      join(this.options.userHome ?? homedir(), '.agents', 'skills')
    );
  }
  /** The saved workflows, as their folders hold them now, and why a file was passed over. */
  savedWorkflows(): WorkflowSources {
    return this.options.localContext === false
      ? { workflows: [], problems: [] }
      : discoverWorkflows({
          workspace: this.options.workspace,
          home: this.options.home,
          packsRoot: this.packsRoot(),
        });
  }
  /** The runs the folder keeps for a conversation, read again when two seconds old: a list open reads often. */
  private keptRuns?: { sessionId: string; at: number; runs: WorkflowRunView[] };
  private readonly readRuns = new Map<string, ReadRun>();
  /**
   * This conversation's workflow runs, newest first: those started here and those its folder keeps.
   * `kept` false leaves the folder unread: only the runs started here, running or ended, which is all
   * that a display of the jobs needs.
   */
  workflowRunViews(
    sessionId = this.session.id,
    kept = true,
  ): WorkflowRunView[] {
    const live = [...this.workflowRuns.values()]
      .map((entry) => entry.run.view)
      .filter((view) => view.sessionId === sessionId);
    if (!kept) return live.sort((a, b) => b.started - a.started);
    if (
      this.keptRuns?.sessionId !== sessionId ||
      Date.now() - this.keptRuns.at > 2000
    )
      this.keptRuns = {
        sessionId,
        at: Date.now(),
        runs: savedRuns(this.workflowRunsFolder, sessionId, this.readRuns),
      };
    const saved = this.keptRuns.runs
      .filter((record) => !live.some((view) => view.id === record.id))
      // Only the Circle that holds a conversation runs its workflows: here, a run that is not live was cut off
      .map((record) => (this.viewOnly ? record : cutOff(record)));
    return [...live, ...saved].sort((a, b) => b.started - a.started);
  }
  /** Stops a run and every agent it started; its notice says it was stopped. */
  async stopWorkflow(id: string, reason = 'user'): Promise<boolean> {
    const job = this.workflowRuns.get(id)?.job;
    if (!job || this.jobs.get(job)?.status !== 'running') return false;
    await this.jobs.stop(job, reason);
    return true;
  }
  /** Stops one agent of a run: the script gets null for it, and a relaunch runs it again. */
  stopWorkflowAgent(id: string, index: number): boolean {
    return this.workflowRuns.get(id)?.run.stopAgent(index) ?? false;
  }
  /** Why an agent type cannot be a workflow agent's, or nothing. */
  private workflowAgentType(name: string): string | undefined {
    if (
      name === WORKFLOW_AGENT ||
      Object.hasOwn(BUILTIN_SUBAGENT_PROMPTS, name)
    )
      return undefined;
    this.loadSubagentFiles();
    return this.customSubagents().some((agent) => agent.spec.name === name)
      ? undefined
      : `agentType ${name} is not a subagent this session has; /agents lists them`;
  }
  /**
   * `workflow`, before anyone is asked: the script the call names, read and checked, and its meta for the card.
   * What was read here is what starts once the call is allowed.
   */
  private async prepareWorkflow(
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<PreparedRun> {
    if (this.childHarnesses.has(context.sessionId))
      throw new Error('a subagent cannot start a workflow');
    const text = (key: string): string | undefined =>
      typeof args[key] === 'string' && (args[key] as string).trim()
        ? (args[key] as string).trim()
        : undefined;
    const name = text('name');
    const path = text('script_path');
    const inline =
      typeof args.script === 'string' && args.script.trim()
        ? args.script
        : undefined;
    const resume = text('resume_from_run_id');
    if ([name, path, inline].filter((value) => value !== undefined).length > 1)
      throw new Error('give one of name, script and script_path');
    let previous:
      | {
          id: string;
          events: ReturnType<typeof readJournal>;
          agents: WorkflowRunView['agents'];
        }
      | undefined;
    if (resume) {
      const live = this.workflowRuns.get(resume)?.run.view;
      // The live view is authoritative while this runtime owns the run; on disk the record may be stale or replacing
      const record = RUN_ID.test(resume)
        ? (live ?? readRunRecord(join(this.workflowRunsFolder, resume), true))
        : undefined;
      if (!record || record.sessionId !== context.sessionId)
        throw new Error(
          `nothing to resume: this conversation has no workflow run ${resume}`,
        );
      if (live?.status === 'running')
        throw new Error(
          `run ${resume} is still running, or its agents have not exited yet: stop it, wait for its notice, then relaunch it`,
        );
      const events = readJournal(
        join(this.workflowRunsFolder, resume, 'journal.jsonl'),
      );
      if (!events.length)
        throw new Error(
          `nothing to resume: run ${resume} saved no agent results; start the workflow over as a new run`,
        );
      previous = { id: resume, events, agents: record.agents };
    }
    let source: string;
    let file: string;
    let saved: string | undefined;
    if (name) {
      const sources = this.savedWorkflows();
      const found = sources.workflows.find(
        (workflow) => workflow.name === name,
      );
      if (!found)
        throw new Error(
          `no saved workflow is named ${name}` +
            (sources.workflows.length
              ? `; saved: ${sources.workflows.map((workflow) => workflow.name).join(', ')}`
              : ''),
        );
      source = readFileSync(found.path, 'utf8');
      file = saved = found.path;
    } else if (inline !== undefined) {
      source = inline;
      file = 'script.js';
    } else if (path) {
      // Read as read_file reads it: with the desktop's backend, a file outside the workspace only with a grant
      const read = await readFileBytes(
        this.sandbox,
        this.options.fileMutations
          ? new FileMutationTools(this.sandbox, this.options.fileMutations)
          : undefined,
        path,
        context,
      );
      source = read.bytes.toString('utf8');
      file = path;
    } else if (previous) {
      source = readFileSync(
        join(this.workflowRunsFolder, previous.id, 'script.js'),
        'utf8',
      );
      file = `/${WORKFLOW_RUNS_FOLDER}/${previous.id}/script.js`;
    } else throw new Error('give name, script or script_path');
    const prepared = prepareWorkflowScript(source, file);
    const start = async (
      _args: Record<string, unknown>,
      approved: ToolContext,
    ): Promise<string> =>
      this.startWorkflow(prepared, {
        sessionId: approved.sessionId,
        ...(args.args !== undefined ? { args: workflowArgs(args.args) } : {}),
        ...(path ? { path } : {}),
        ...(previous ? { previous } : {}),
      });
    return Object.assign(start, {
      shown: {
        meta: {
          name: prepared.meta.name,
          description: prepared.meta.description,
          phases: prepared.meta.phases.map((phase) => phase.title),
          ...(prepared.meta.commands?.length
            ? { commands: prepared.meta.commands }
            : {}),
          ...(prepared.meta.tools?.length
            ? { tools: prepared.meta.tools }
            : {}),
          ...(saved ? { file: saved } : {}),
        },
      },
    });
  }
  /** Starts a checked script as a run in the background, as a job of the conversation, and says how it went. */
  private startWorkflow(
    prepared: PreparedScript,
    options: {
      sessionId: string;
      args?: unknown;
      path?: string;
      previous?: {
        id: string;
        events: ReturnType<typeof readJournal>;
        agents: WorkflowRunView['agents'];
      };
    },
  ): string {
    const id = `w${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    const folder = join(this.workflowRunsFolder, id);
    mkdirSync(folder, { recursive: true });
    const scriptFile = join(folder, 'script.js');
    writeFileSync(scriptFile, prepared.source);
    // Where the model edits it: the file it ran from, or the run's own copy
    const script = options.path ?? `/${WORKFLOW_RUNS_FOLDER}/${id}/script.js`;
    const entry: { run?: WorkflowRun; job?: string } = {};
    const continueTargets = new Map<number, string | null>();
    const traceId = newTraceId();
    let write: ((line: string) => void) | undefined;
    let summary = '';
    const run = new WorkflowRun({
      id,
      sessionId: options.sessionId,
      traceId,
      prepared,
      ...(options.args !== undefined ? { args: options.args } : {}),
      folder,
      script,
      scriptFile,
      ...(options.previous ? { previous: options.previous } : {}),
      runner: (request, hooks) =>
        this.runWorkflowAgent(request, hooks, {
          job: () => entry.job ?? '',
          run: id,
          name: prepared.meta.name,
          traceId,
          sessionId: options.sessionId,
          phaseModel: prepared.meta.phases.find(
            (phase) => phase.title === request.phase,
          )?.model,
          continueTargets,
        }),
      maskCommand: (text) => this.jobs.redact(text, options.sessionId),
      cut: (text, at) => wholeUpTo(text, at, this.redact),
      commandRunner: (request, signal) =>
        this.runWorkflowCommand(request, signal, {
          run: id,
          traceId,
          sessionId: options.sessionId,
        }),
      checkAgentType: (name) => this.workflowAgentType(name),
      maxConcurrent: this.workflowAgents,
      stallMs: agentStallMs(),
      timer: this.options.workflowStallTimer ?? realStallTimer,
      ...(this.options.workflowSliceMs
        ? { sliceMs: this.options.workflowSliceMs }
        : {}),
      messages: this.messages,
      progress: (line) => write?.(line),
      changed: (view) => {
        const next = workflowSummary(view);
        if (entry.job && next !== summary) {
          summary = next;
          this.jobs.activity(entry.job, next);
        }
      },
    });
    entry.run = run;
    this.workflowRuns.set(id, entry as { run: WorkflowRun; job?: string });
    const grants = compileWorkflowGrants(
      prepared.meta.commands,
      prepared.meta.tools,
    );
    if (grants.length) this.workflowApprovals.set(id, grants);
    const job = this.jobs.startAgent(
      `workflow ${prepared.meta.name}`,
      { sessionId: options.sessionId, startedBy: 'model' },
      async (signal, log, job) => {
        // A line for its log; the strip keeps showing where the run is
        write = (line) => {
          log(line);
          if (entry.job && summary) this.jobs.activity(entry.job, summary);
        };
        try {
          return await run.run(signal);
        } finally {
          job.workflow!.line = run.view.logLine;
          job.workflow!.lineZh = run.view.logLineZh;
          job.workflow!.agents = workflowReturns(run.view);
          this.workflowApprovals.delete(id);
        }
      },
      undefined,
      {
        workflow: {
          run: id,
          name: prepared.meta.name,
          result: join(folder, 'result.txt'),
        },
        failure: 'script error',
      },
    );
    entry.job = job.id;
    run.view.job = job.id;
    const phases = prepared.meta.phases.map((phase) => phase.title);
    return [
      `Workflow ${prepared.meta.name} started as run ${id}.` +
        (phases.length ? ` Phases: ${phases.join(', ')}.` : '') +
        (options.previous
          ? ` It relaunches run ${options.previous.id}: agents called as they were then return their saved results.`
          : ''),
      `Script: ${script}. To relaunch it after an edit, call workflow with script_path: ${script} and resume_from_run_id: ${id}.`,
      `In background: ${jobLine(job)}. The result arrives as a notice when the run ends; do not poll or sleep.`,
    ].join('\n');
  }
  private async runWorkflowCommand(
    request: AgentRequest,
    signal: AbortSignal,
    run: { run: string; sessionId: string; traceId?: string },
  ): Promise<WorkflowCommandResult> {
    if (this.harness.sessionId !== run.sessionId)
      throw new AgentCallError(
        'the conversation that started this workflow is not the open one, so its commands cannot run',
      );
    const callId = `${run.run}-${request.index}`;
    const callKey = `${run.sessionId}\0${callId}`;
    this.workflowScriptCommands.add(callKey);
    try {
      const { message, command } = await this.harness.runCommandCall(
        {
          id: callId,
          name: 'execute',
          args: {
            command: request.command ?? '',
            description: request.label,
            timeout: request.timeout ?? COMMAND_SECONDS,
          },
        },
        signal,
        {
          extraAllowed: (tool, args) =>
            this.workflowAllows(run.run, tool, args),
          workflowExecutionId: run.run,
          stepId: callId,
          ...(run.traceId ? { traceId: run.traceId } : {}),
        },
      );
      const captured = this.workflowCommandResults.get(callKey);
      if (captured) return captured;
      if (!command)
        throw new AgentCallError(
          message.content.trim() || 'the command did not run',
        );
      return command;
    } finally {
      this.workflowScriptCommands.delete(callKey);
      this.workflowCommandResults.delete(callKey);
    }
  }
  /** One attempt of one workflow agent, through the path `task` takes. */
  private async runWorkflowAgent(
    request: AgentRequest,
    hooks: AttemptHooks,
    run: {
      job: () => string;
      run: string;
      name: string;
      traceId?: string;
      sessionId: string;
      phaseModel?: string;
      continueTargets: Map<number, string | null>;
    },
  ): Promise<unknown> {
    const model = request.model ?? run.phaseModel;
    // What the script itself wrote that reads as a secret's name now, to be put back in the answer
    const put = new Map<string, Redacted>();
    const named = (text: string): string =>
      this.jobs.redact(text, run.sessionId, [], undefined, (one) => {
        if (!put.has(one.name) && !text.includes(`%${one.name}%`))
          put.set(one.name, one);
      });
    // A property's name stays: an endpoint takes only letters, digits, `_`, `.` and `-` in one
    const through = (
      node: unknown,
      change: (text: string) => string,
      /** The properties whose words stay. */
      kept: string[] = [],
      key = '',
    ): unknown =>
      typeof node === 'string'
        ? kept.includes(key)
          ? node
          : change(node)
        : Array.isArray(node)
          ? node.map((item) => through(item, change, kept, key))
          : node && typeof node === 'object'
            ? Object.fromEntries(
                Object.entries(node).map(([key, item]) => [
                  key,
                  through(item, change, kept, key),
                ]),
              )
            : node;
    const description = named(request.prompt);
    const schema = request.schema
      ? (through(request.schema, named, [
          'required',
          'type',
          'format',
          '$ref',
          '$id',
        ]) as Record<string, unknown>)
      : undefined;
    const launch: WorkflowLaunch = {
      jobId: run.job(),
      run: run.run,
      ...(run.traceId ? { traceId: run.traceId } : {}),
      label: request.label,
      origin: {
        run: run.run,
        workflow: run.name,
        phase: this.redact(request.phase),
        label: this.redact(request.label),
        index: request.index,
        send: request.send,
        attempt: hooks.attempt,
      },
      ...(model ? { model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      ...(schema ? { schema } : {}),
      ...(request.continue ? { continueKey: request.continue } : {}),
      structured: hooks.structured,
      activity: hooks.activity,
      observe: (event) => {
        if (event.kind === 'llm_end') {
          hooks.tokens(
            Number(event.usage?.input_tokens ?? 0),
            Number(event.usage?.output_tokens ?? 0),
          );
        }
      },
      session: (id) => hooks.session(id),
    };
    const agentType = request.agentType ?? WORKFLOW_AGENT;
    const executeAttempt = async (): Promise<unknown> => {
      let resumeId: string | undefined;
      if (request.continue) {
        if (!run.continueTargets.has(request.index)) {
          const found = this.store.findContinueSession(
            run.sessionId,
            normalizeWorkspace(this.options.workspace),
            request.continue,
            agentType,
          );
          run.continueTargets.set(request.index, found?.id ?? null);
        }
        resumeId = run.continueTargets.get(request.index) ?? undefined;
      }
      try {
        const answer = await this.runTask(
          {
            // A saved script's own text, not the model's: what the model wrote in the call stays
            description,
            subagent_type: agentType,
            ...(resumeId ? { resume: resumeId } : {}),
          },
          { signal: hooks.signal, sessionId: run.sessionId },
          this.visionForRun(),
          launch,
        );
        return through(schema ? launch.value : answer, (text) =>
          restoreRedacted(text, put),
        );
      } catch (error) {
        if (launch.failure) throw launch.failure;
        throw error;
      }
    };
    if (!request.continue) return executeAttempt();
    const lockKey = `${this.conversationOf(run.sessionId)}\0${agentType}\0${request.continue}`;
    return this.withContinueLock(lockKey, hooks.signal, executeAttempt);
  }
  private async withContinueLock<T>(
    key: string,
    signal: AbortSignal,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prev = this.continueQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => mine);
    this.continueQueues.set(key, tail);
    void tail.finally(() => {
      if (this.continueQueues.get(key) === tail) {
        this.continueQueues.delete(key);
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        void prev.then(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        });
      });
      signal.throwIfAborted();
      return await fn();
    } finally {
      release();
    }
  }
  private classifyCoreTools(tools: Tool[]): Tool[] {
    const control = new Set([
      'task',
      'workflow',
      'list_jobs',
      'stop_job',
      'wait_jobs',
      'question',
      'plan_enter',
      'plan_exit',
      'goal',
      'compact_conversation',
    ]);
    return tools.map((tool) =>
      control.has(tool.name) && this.options.classifyTool
        ? this.options.classifyTool(tool, 'control')
        : tool,
    );
  }
  private extensionHost(reservedTools: Set<string>): ExtensionHost {
    const commands =
      this.options.localContext === false
        ? []
        : discoverCustomCommands(
            this.options.workspace,
            this.options.home,
            this.options.userHome,
          );
    return new ExtensionHost({
      jobs: this.jobs,
      jobOwner: (context) =>
        this.childJobOwners.get(context.sessionId) ?? {
          sessionId: context.sessionId,
          startedBy: 'model',
        },
      home: this.options.home,
      workspace: this.options.workspace,
      // A project's extension is code the extension host imports into this very process: where the process is the
      // bot host's, which every member's bot shares, a workspace does not get to bring any
      trusted:
        !this.options.confinement &&
        isFolderTrusted(this.options.settings, this.options.workspace),
      secret: this.options.secret
        ? (request, signal) => this.options.secret!(request, signal)
        : undefined,
      bundledRoot: this.options.bundledExtensions,
      githubConnection: this.options.githubConnection,
      onStatus: () => this.options.onExtensionStatus?.(),
      onTools: () => {
        this.toolsStale = true;
        this.scheduleToolRefresh();
      },
      openUrl: this.options.openUrl,
      saveMcpServer: (name, entry) => this.saveMcpServer(name, entry),
      changeMcpServers: (change) => this.changeMcpServers(change),
      disconnectMcpServer: (name) => this.disconnectMcpServer(name),
      clientVersion: this.clientVersion,
      reportVersionRequirement: (req) =>
        this.checkClientVersionRequirement(req, { force: true }),
      mcpServerUrl: (name) => {
        const url = mcpServer(this.options.settings.mcpServers, name)?.url;
        return typeof url === 'string' && url ? url : undefined;
      },
      settings: this.options.settings.extensions,
      reservedTools: new Set([...BUILTIN_TOOL_NAMES, ...reservedTools]),
      reservedCommands: new Set([
        ...BUILTIN_SLASH.flatMap((command) => [
          command.name,
          ...(command.aliases ?? []),
        ]),
        ...commands.map((command) => command.name),
      ]),
    });
  }
  /** The main system prompt. Every rebuild goes through here: start, a new or resumed
   * session, a model switch, /reload, /mcp reload, /extensions reload, /plan and a change
   * of thinking depth. Skills are read again each time, so the list and the `skill` tool
   * see the same skills. */
  private loadSubagentFiles(): void {
    const found =
      this.options.localContext === false
        ? { agents: [], problems: [] }
        : discoverSubagents(
            this.options.workspace,
            this.options.home,
            this.options.userHome,
          );
    this.fileAgents = found.agents;
    this.fileAgentProblems = found.problems;
    // What the installed packs define, as their folders hold it now: a pack replaced since takes its old definitions
    // with it. A folder without a pack.json is a skill of yours, not a pack, and defines none.
    const agents: (SubagentFileInfo & { pack: string })[] = [];
    const problems: string[] = [];
    if (this.options.localContext !== false) {
      // Where skills are found: the packs under the same home
      const root =
        this.options.localSkillsRoot ??
        join(this.options.userHome ?? homedir(), '.agents', 'skills');
      let packs: string[] = [];
      try {
        packs = readdirSync(root).sort();
      } catch {
        /* No packs installed. */
      }
      for (const pack of packs) {
        const folder = join(root, pack, 'agents');
        if (!existsSync(join(root, pack, 'pack.json')) || !existsSync(folder))
          continue;
        const read = readSubagentFolder(folder, `Pack ${pack}`, true);
        agents.push(
          ...read.agents.map((agent) => ({
            ...agent,
            pack,
            spec: { ...agent.spec, name: `${pack}:${agent.spec.name}` },
          })),
        );
        problems.push(...read.problems);
      }
    }
    this.packAgents = agents;
    this.packAgentProblems = problems;
  }
  /**
   * The tools a definition lists, and the entries that name no tool. An entry ending in `*` takes every tool whose
   * name starts with what comes before it, and names nothing missing when none does.
   */
  private listedTools(entries: string[]): { tools: Tool[]; missing: string[] } {
    const tools: Tool[] = [];
    const missing: string[] = [];
    for (const entry of entries) {
      const found = this.toolsNamed(entry);
      if (!found) missing.push(entry);
      else
        for (const tool of found) if (!tools.includes(tool)) tools.push(tool);
    }
    return { tools, missing };
  }
  /**
   * The tools one `tools` or `disallowedTools` entry names, or undefined when it names none that exists: a tool by its
   * name, the tools whose names start with what comes before a `*`, and an MCP server's tools as `mcp__<server>`,
   * `mcp__<server>__*` and `mcp__*`, or one of them as `mcp__<server>__<tool>`. A server is found by its name, so
   * these hold however its tools are named.
   */
  private toolsNamed(entry: string): Tool[] | undefined {
    const named = (names: string[]) =>
      this.allTools.filter((tool) => names.includes(tool.name));
    if (entry === 'mcp__*')
      return named(this.mcp.status.flatMap((server) => server.tools));
    if (entry.startsWith('mcp__')) {
      const rest = entry.slice(5);
      // The longest server name the entry starts with: a name may hold `__`
      const server = this.mcp.status
        .filter(
          (item) => rest === item.name || rest.startsWith(`${item.name}__`),
        )
        .sort((a, b) => b.name.length - a.name.length)[0];
      if (server) {
        const tool = rest.slice(server.name.length + 2);
        if (!tool || tool === '*') return named(server.tools);
        const found = named([mcpToolName(server.name, tool)]);
        if (found.length) return found;
      }
    } else if (entry.endsWith('*'))
      return this.allTools.filter((tool) =>
        tool.name.startsWith(entry.slice(0, -1)),
      );
    const exact = this.allTools.filter((tool) => tool.name === entry);
    return exact.length ? exact : undefined;
  }
  /**
   * One definition as `task` runs it, or why it is not offered: a tool it names or withholds that does not exist, or
   * an MCP server this session does not have.
   */
  private fileSubagent(
    agent: SubagentFileInfo,
    shown: string,
  ): CustomSubagent | string {
    const listed = agent.tools ? this.listedTools(agent.tools) : undefined;
    if (listed?.missing.length)
      return `${shown} names tools that do not exist: ${listed.missing.join(', ')} · not offered`;
    // An entry that withholds nothing is a guard that is not there: it keeps the definition out, as one in `tools` does
    const withheld = agent.disallowedTools
      ? this.listedTools(agent.disallowedTools)
      : undefined;
    if (withheld?.missing.length)
      return `${shown} withholds tools that do not exist: ${withheld.missing.join(', ')} · not offered`;
    const servers = agent.mcpServers ?? [];
    const unknown = servers.filter(
      (name) => !this.mcp.status.some((server) => server.name === name),
    );
    if (unknown.length)
      return `${shown} names MCP servers this session does not have: ${unknown.join(', ')} · not offered`;
    const serverTools = this.mcp.status
      .filter((server) => servers.includes(server.name))
      .flatMap((server) =>
        server.tools.flatMap(
          (name) => this.allTools.find((tool) => tool.name === name) ?? [],
        ),
      );
    const names = new Set(withheld?.tools.map((tool) => tool.name));
    // A pattern also takes a tool that comes later, such as a pack's
    const prefixes = (agent.disallowedTools ?? [])
      .filter((entry) => entry.endsWith('*') && !entry.startsWith('mcp__'))
      .map((entry) => entry.slice(0, -1));
    return {
      spec: agent.spec,
      source: agent.source_label,
      path: agent.path,
      file: agent,
      ...(listed ? { tools: listed.tools } : {}),
      ...(serverTools.length ? { serverTools } : {}),
      ...(withheld
        ? {
            withholds: (name: string) =>
              names.has(name) ||
              prefixes.some((prefix) => name.startsWith(prefix)),
          }
        : {}),
    };
  }
  /**
   * The subagents a person or an extension defined. Folders first, so an extension of the
   * same name wins, as it already does over a built-in. A file naming a tool that does not
   * exist is passed over and `problems` says so, rather than running with a broken set.
   */
  private customSubagents(problems: string[] = []): CustomSubagent[] {
    const byName = new Map<string, CustomSubagent>();
    for (const agent of this.fileAgents) {
      const read = this.fileSubagent(agent, agent.spec.name);
      if (typeof read === 'string') problems.push(read);
      else byName.set(agent.spec.name, read);
    }
    for (const agent of this.extensions.subagents(this.allTools))
      byName.set(agent.spec.name, {
        spec: agent.spec,
        tools: agent.tools,
        source: 'Extension',
      });
    // A pack's definitions come last: a name a folder, an extension or Circle gives already stays theirs
    for (const agent of this.packAgents) {
      const name = agent.spec.name;
      const taken =
        byName.get(name)?.source ??
        (Object.hasOwn(BUILTIN_SUBAGENT_PROMPTS, name) ? 'Circle' : undefined);
      if (taken) {
        problems.push(
          `${name} from the pack ${agent.pack} has a name ${taken} gives a subagent already · not offered`,
        );
        continue;
      }
      const read = this.fileSubagent(
        agent,
        `${name} from the pack ${agent.pack}`,
      );
      if (typeof read === 'string') problems.push(read);
      else byName.set(name, read);
    }
    return [...byName.values()];
  }
  /** Why a definition's own hooks do not run: hooks are off, or its project folder is not trusted yet. */
  private agentHooksHeld(file: SubagentFileInfo): string | undefined {
    if (this.ensureHooks().loaded.disabled) return 'hooks are off';
    if (
      file.source_label.startsWith('Project') &&
      !isFolderTrusted(this.options.settings, this.options.workspace)
    )
      return 'this folder is not trusted';
    return undefined;
  }
  /**
   * Everything `task` may choose, for `/agents`: the three that ship with Circle, then the
   * folders and extensions, with the reason any definition was passed over. The folders are
   * read again here, as `task` will see them.
   */
  inspectSubagents(): {
    agents: SubagentListing[];
    problems: string[];
  } {
    this.loadSubagentFiles();
    const problems = [...this.fileAgentProblems, ...this.packAgentProblems];
    const byName = new Map<string, SubagentListing>(
      Object.entries(BUILTIN_SUBAGENT_DESCRIPTIONS).map(
        ([name, description]) => [
          name,
          { name, description, source: 'Circle' },
        ],
      ),
    );
    for (const agent of this.customSubagents(problems)) {
      const file = agent.file;
      const skills = file?.skills ?? [];
      const missing = skills.filter(
        (name) =>
          !this.skills.some((skill) => skill.name === name.toLowerCase()),
      );
      // Its own memory, or why this session does not keep it
      const place = this.agentMemoryPlace(file, agent.spec.name);
      const notApplied = [
        ...(file?.notApplied ?? []),
        ...(place?.held ? [`memory ${place.scope}: ${place.held}`] : []),
      ];
      byName.set(agent.spec.name, {
        name: agent.spec.name,
        description: agent.spec.description,
        source: agent.source,
        ...(agent.spec.model ? { model: agent.spec.model } : {}),
        ...(agent.spec.effort ? { effort: agent.spec.effort } : {}),
        ...(agent.tools ? { tools: agent.tools.map((tool) => tool.name) } : {}),
        ...(agent.path ? { path: agent.path } : {}),
        ...(file?.disallowedTools
          ? { disallowedTools: file.disallowedTools }
          : {}),
        ...(file?.permissionMode
          ? { permissionMode: file.permissionMode }
          : {}),
        ...(file?.maxTurns ? { maxTurns: file.maxTurns } : {}),
        ...(skills.length ? { skills } : {}),
        ...(missing.length ? { missingSkills: missing } : {}),
        ...(file?.mcpServers ? { mcpServers: file.mcpServers } : {}),
        ...(file?.hooks?.length
          ? {
              hooks: [...new Set(file.hooks.map((hook) => hook.event))],
              ...(this.agentHooksHeld(file)
                ? { hooksHeld: this.agentHooksHeld(file) }
                : {}),
            }
          : {}),
        ...(file?.background ? { background: true } : {}),
        ...(file?.omitInstructions ? { omitInstructions: true } : {}),
        ...(place && !place.held
          ? { memory: { scope: place.scope, dir: place.dir } }
          : {}),
        ...(file?.isolation || file?.color
          ? {
              unsupported: [
                ...(file.isolation ? [`isolation ${file.isolation}`] : []),
                ...(file.color ? [`color ${file.color}`] : []),
              ],
            }
          : {}),
        ...(file?.ignored?.length ? { ignored: file.ignored } : {}),
        ...(notApplied.length ? { notApplied } : {}),
      });
    }
    return { agents: [...byName.values()], problems };
  }
  /**
   * The instruction and memory files this conversation goes by. A conversation that has said
   * nothing yet has none of its own: nothing of it is in any cache, so each prompt built for it
   * shows the files as they are. From its first message on it keeps the copy read then, until it
   * reads the files again. A runtime without local context has none.
   */
  private sessionInstructions(): InstructionSnapshot | undefined {
    if (this.options.localContext === false) {
      this.instructions = undefined;
      this.promptFiles = [];
      return undefined;
    }
    if (this.instructions?.session === this.session.id)
      return this.instructions.files;
    const files = readInstructions(
      this.options.workspace,
      this.options.home,
      this.runOptions.no_context_files,
      this.options.userHome,
      {
        // A runtime held to its workspace reads no folder above it
        ancestors: !this.sandbox.confined,
        excluded: instructionExcluder(
          this.options.settings.instructionExcludes,
        ),
        externalImports:
          externalImportsChoice(
            this.options.settings,
            this.options.workspace,
          ) === true,
        credential: (path) => this.sandbox.isCredentialPath(path),
        ...(this.options.instructionCeiling
          ? { ceiling: this.options.instructionCeiling }
          : {}),
        ...(this.sandbox.memoryRoot
          ? { memoryDir: this.sandbox.memoryRoot }
          : {}),
      },
    );
    // Coming back to a conversation keeps the index it had
    const carried = this.carriedIndex;
    this.carriedIndex = undefined;
    if (carried?.session === this.session.id && this.sandbox.memoryRoot) {
      if (carried.index) files.autoMemory = carried.index;
      else delete files.autoMemory;
    }
    this.heldImports = files.held;
    // A copy read anew lists the rules folders below the workspace anew
    this.listedRules = new Map();
    // Said something: the model has answered in it, or a turn of it is running. A note of
    // Circle's own in a conversation nobody has asked in yet (the mode it starts in, a hook's
    // words, a command the person ran) sends nothing to an endpoint. By the conversation's own
    // record, not the harness's: a prompt is built for a conversation before the harness that
    // will run it takes the place of the one before.
    const started =
      this.store
        .messages(this.session.id)
        .some((message) => message.role === 'assistant') ||
      (this.harness?.sessionId === this.session.id && this.harness.busy);
    this.instructions = started
      ? { session: this.session.id, files }
      : undefined;
    if (started)
      this.instructionLoads.push({
        session: this.session.id,
        reason: this.instructionReason ?? 'session_start',
        files: files.loaded,
      });
    this.promptFiles = files.loaded;
    return files;
  }
  /**
   * InstructionsLoaded hooks, once for each instruction file of a copy the conversation took: for
   * their side effects, such as a record of what a session read. Nothing waits for them and what
   * they say is not used. A memory file is no instruction file and has no such event.
   */
  private instructionHooks(): void {
    const session = this.session.id;
    const loads = this.instructionLoads.filter(
      (load) => load.session === session,
    );
    if (!loads.length) return;
    this.instructionLoads = this.instructionLoads.filter(
      (load) => load.session !== session,
    );
    const runner = this.hookRunner;
    if (!runner?.has('InstructionsLoaded')) return;
    const type = { user: 'User', project: 'Project', local: 'Local' } as const;
    const secrets = this.runSecrets();
    // One file after another, so that a hook that runs once has run before the next file asks
    void (async () => {
      for (const load of loads)
        for (const file of load.files) {
          if (/(^|[\\/])memory\.md$/i.test(file.path)) continue;
          // A file another one imports is there for that, whatever the copy was taken for;
          // one given after a tool call has its own reason
          const reason = file.reason ?? (file.parent ? 'include' : load.reason);
          await runner
            .run({
              event: 'InstructionsLoaded',
              sessionId: session,
              cwd: this.options.workspace,
              matchValue: reason,
              fields: {
                file_path: file.path,
                memory_type: type[file.scope],
                load_reason: reason,
                ...(file.globs ? { globs: file.globs } : {}),
                ...(file.trigger ? { trigger_file_path: file.trigger } : {}),
                ...(file.parent ? { parent_file_path: file.parent } : {}),
              },
              secrets,
            })
            .catch(() => {});
        }
    })();
  }
  /**
   * Whether this session keeps a memory of the model's own: where it runs says so, the
   * person's setting says otherwise, and the environment decides over both (auto_memory.ts).
   * Never without local context, where nothing of the folder or the person is read.
   */
  get autoMemory(): boolean {
    return (
      this.options.localContext !== false &&
      autoMemoryOn({
        fallback: this.options.autoMemory === true,
        ...(this.options.settings.autoMemoryEnabled === undefined
          ? {}
          : { setting: this.options.settings.autoMemoryEnabled }),
      })
    );
  }
  /** The folder of that memory, or nothing when the session keeps none. */
  get autoMemoryFolder(): string | undefined {
    return this.sandbox.memoryRoot;
  }
  /**
   * The conversation's system prompt as a subagent that asks for it gets it: without the
   * memory of the model's own, which is the conversation's and not a subagent's to read or keep.
   */
  private promptWithoutMemory(): string {
    const system = this.harness.system;
    if (!this.sandbox.memoryRoot) return system;
    const block = autoMemorySection(
      (this.instructions?.files ?? this.sessionInstructions())?.autoMemory,
      this.sharedMemory,
    );
    return system.replace('\n\n' + block, '').replace(block, '');
  }
  /** The memories of the model's own that the turn in progress wrote and read, apart from their index. */
  private memoryUse = { saved: new Set<string>(), recalled: new Set<string>() };
  /** Keeps count of the conversation's own use of its memory: a subagent has none of it. */
  private noteMemoryUse(
    touch: { sessionId: string; tool: string },
    files: readonly Touched[],
  ): void {
    if (touch.sessionId !== this.session.id) return;
    const kind =
      touch.tool === 'write_file' || touch.tool === 'edit_file'
        ? this.memoryUse.saved
        : touch.tool === 'read_file'
          ? this.memoryUse.recalled
          : undefined;
    if (!kind) return;
    for (const { path } of files)
      if (this.sandbox.isOwnMemory(path) && !this.sandbox.isMemoryIndex(path))
        kind.add(path);
  }
  /**
   * Says in one line what the turn that just ended saved to the model's memory and read from
   * it. The line stays in the conversation: what was remembered is worth seeing later.
   */
  private tellMemoryUse(): void {
    const { saved, recalled } = this.memoryUse;
    this.memoryUse = { saved: new Set(), recalled: new Set() };
    // What was written in the turn was not recalled in it
    for (const path of saved) recalled.delete(path);
    const notice = memoryUseNotice(saved.size, recalled.size, desktopChinese());
    if (notice) this.bus.emit('info', { payload: { memory_notice: notice } });
  }
  /**
   * Gives the sandbox the folder the model reaches as `/auto_memory/`, or takes it away: as the
   * settings are now. A folder the settings name that may not be one is not used, and the
   * repository's usual folder is; a folder that cannot be reached at all (a link to a volume
   * that is not there) keeps the session without a memory. `/memory` says which.
   */
  private syncAutoMemory(): void {
    this.memoryFolderProblem = undefined;
    this.sharedMemory = false;
    if (!this.autoMemory) {
      this.sandbox.memoryRoot = undefined;
      return;
    }
    const named = this.options.settings.autoMemoryDirectory;
    let dir = autoMemoryDir(this.options.workspace, this.options.home, named);
    const usual = autoMemoryDir(this.options.workspace, this.options.home);
    const refused =
      dir === usual
        ? undefined
        : memoryFolderRefusal(dir, {
            userHome: this.options.userHome ?? homedir(),
            home: this.options.home,
            workspace: this.options.workspace,
          });
    if (refused) {
      this.memoryFolderProblem = `autoMemoryDirectory is not used: ${refused}`;
      dir = usual;
    }
    if (!folderCanBeMade(dir)) {
      this.memoryFolderProblem = `the memory folder cannot be reached: ${dir}`;
      this.sandbox.memoryRoot = undefined;
      return;
    }
    this.sandbox.memoryRoot = dir;
    this.sharedMemory = dir !== usual;
  }
  /** Why the memory folder is not the one the settings name, or why there is none: for `/memory`. */
  private memoryFolderProblem?: string;
  /** That, while the session keeps a memory in the usual folder in place of the named one. */
  get autoMemoryProblem(): string | undefined {
    return this.sandbox.memoryRoot ? this.memoryFolderProblem : undefined;
  }
  /** The memory folder is one the person named, shared by every project. */
  private sharedMemory = false;
  /**
   * Why this session keeps no memory of the model's own, in `/memory`'s words, or nothing when
   * it keeps one.
   */
  autoMemoryOffReason(): string | undefined {
    if (this.sandbox.memoryRoot) return undefined;
    const pinned = autoMemoryPinned();
    if (pinned && !pinned.on) return pinned.why;
    if (this.memoryFolderProblem) return this.memoryFolderProblem;
    if (this.options.localContext === false)
      return 'this session reads no files of the folder';
    if (
      this.options.settings.autoMemoryEnabled === false &&
      projectTurnsMemoryOff(this.options.workspace)
    )
      return "this project's .circle/settings.json turns it off";
    if (this.options.settings.autoMemoryEnabled === false)
      return '/memory auto on turns it on';
    return 'a session nobody is at keeps none';
  }
  /**
   * Turns the memory off, or back on, for sessions from here on, as `/memory auto off|on` asks.
   * Off is kept as `false` in the person's settings; on takes that away, so that the memory is
   * on where a person is at the session and off where nobody is, as before. A project that
   * turns it off for itself still does. Returns the setting as it now holds here, for the other
   * conversations of the same window.
   */
  setAutoMemory(on: boolean): boolean | undefined {
    if (this.busy) throw new Error('change this after the current turn');
    saveSettingsChange(this.options.home, (settings) => {
      // Set to nothing, the key is left out of the file; deleted, the file's own would stay
      settings.autoMemoryEnabled = on ? undefined : false;
    });
    const value = settingsForRun(
      this.options.home,
      this.options.workspace,
      this.options.modelOverride,
    ).settings.autoMemoryEnabled;
    this.applyAutoMemorySetting(value);
    return value;
  }
  /**
   * The person's memory setting as it now holds, after they changed it here or in another
   * conversation of the same window: in effect from this conversation's next turn on.
   */
  applyAutoMemorySetting(value: boolean | undefined): void {
    if (value === undefined) delete this.options.settings.autoMemoryEnabled;
    else this.options.settings.autoMemoryEnabled = value;
    // Not in the middle of a turn: the folder and the prompt change when the next one starts
    if (this.busy) {
      this.autoMemoryStale = true;
      return;
    }
    this.syncAutoMemory();
    this.reloadInstructions(false);
  }
  /** The setting changed while a turn ran: the next one goes by it. */
  private autoMemoryStale = false;
  /**
   * Whether a call only writes memories of the model's own: `write_file` or `edit_file` of a
   * markdown file in the memory folder. Such a call is not asked about. A patch, a delete and
   * a move go the way of any other file.
   */
  private writesOwnMemory(call: ToolCall): boolean {
    if (call.name !== 'write_file' && call.name !== 'edit_file') return false;
    const path = String(call.args.file_path || call.args.path || '');
    if (!path.trim()) return false;
    try {
      return this.sandbox.isOwnMemory(this.sandbox.resolvePath(path));
    } catch {
      return false;
    }
  }
  /**
   * Whether a path is the index of the caller's memory and its prompt has all of it as it is on
   * disk: the conversation's own for the conversation, a subagent's own for that subagent.
   */
  private memoryIndexInPrompt(path: string, sessionId: string): boolean {
    const index =
      sessionId === this.session.id
        ? this.instructions?.files.autoMemory
        : this.agentMemories.get(sessionId)?.index;
    return (
      index?.whole === true &&
      this.sandbox.isMemoryIndexFor(sessionId, path) &&
      canonicalOrSame(index.path) === canonicalOrSame(path)
    );
  }
  /** The files each conversation has read, by its session: the file tools' own record of it. */
  private readFiles = new Map<string, Set<string>>();
  /** The window's file backend as the conversation's file tools use it, when there is one. */
  private get mutationTools(): FileMutationTools | undefined {
    if (this.options.fileMutations && !this.ownMutationTools)
      this.ownMutationTools = new FileMutationTools(
        this.sandbox,
        this.options.fileMutations,
      );
    return this.ownMutationTools;
  }
  private ownMutationTools?: FileMutationTools;
  /**
   * After a summary took the place of the conversation's earlier messages: the skills it
   * loaded, the files it worked on last and its plan, as they are now, in a message of Circle's
   * own after the summary (compaction_restore.ts). The request keeps short of the point at which
   * the model is told its context fills: what does not fit is left out, a file first. Skills and
   * the plan, which the work goes by, may come nearer to the next summary. The files given back
   * count as read. A subagent gets the skills it loaded and the names of its files. Nothing given
   * back is no reason for the summary to fail.
   */
  private async restoreAfterSummary(sessionId: string): Promise<void> {
    try {
      const record = this.store.messages(sessionId);
      const child = sessionId !== this.session.id;
      const harness = child
        ? this.childHarnesses.get(sessionId)?.harness
        : this.harness;
      if (!harness) return;
      const frame = harness.requestFrame();
      const plan = child ? undefined : this.plan();
      const worked = workedFiles(record);
      const allSkills = loadedSkills(record);
      const keptSkills = skillsWithin(allSkills);
      const keptNames = new Set(keptSkills.map((skill) => skill.name));
      const omittedSkills = allSkills
        .filter((skill) => !keptNames.has(skill.name))
        .map((skill) => skill.name);
      let restored: Restored | undefined = {
        skills: keptSkills,
        ...(omittedSkills.length ? { omittedSkills } : {}),
        ...(frame.tools.some((tool) => tool.name === 'skill')
          ? {}
          : { cannotLoad: true }),
        files: child
          ? namedFiles(this.differentFiles(worked))
          : await this.filesToRestore(worked, sessionId),
        ...(child ? { byName: true } : {}),
        ...(plan?.text.trim()
          ? {
              plan: {
                path: plan.file,
                text: this.jobs.redact(plan.text, sessionId),
              },
            }
          : {}),
      };
      while (restored) {
        const message = restoredMessage(randomUUID(), restored);
        if (!message) return;
        if (
          this.context.fitsBeforeNotice(
            sessionId,
            harness.model,
            frame,
            [message],
            !restored.files.length,
          )
        ) {
          this.store.append(sessionId, [message]);
          let read = this.readFiles.get(sessionId);
          if (!read) this.readFiles.set(sessionId, (read = new Set()));
          for (const file of restored.files)
            if (file.text !== undefined) read.add(file.path);
          return;
        }
        restored = withLess(restored);
      }
    } catch {
      /* The summary stands without them. */
    }
  }
  /** The paths a model used, each file by the name it used last, without Circle's own output. */
  private differentFiles(paths: readonly string[]): string[] {
    const files = new Map<string, string>();
    for (const path of paths)
      try {
        const full = this.sandbox.resolvePath(path);
        if (this.sandbox.isOffloadOutput(full)) continue;
        files.delete(full);
        files.set(full, path);
      } catch {
        /* Not a file this conversation may use. */
      }
    return [...files.values()];
  }
  /**
   * The files to give back after a summary, of those the conversation read or changed: those of
   * the workspace that are still there and that read_file would give, the most recently changed
   * first, five at most. One too long to give, or longer than a quick read, is named alone. A
   * credential file, Circle's own output and the plan are not among them.
   */
  private async filesToRestore(
    written: readonly string[],
    sessionId: string,
  ): Promise<RestoredFile[]> {
    const found: { path: string; mtime: number; size: number }[] = [];
    const seen = new Set<string>();
    for (const name of written) {
      let path: string;
      try {
        path = this.sandbox.resolvePath(name);
      } catch {
        continue;
      }
      if (
        seen.has(path) ||
        !this.sandbox.isInside(path) ||
        this.sandbox.isCredentialPath(path) ||
        this.sandbox.isOffloadOutput(path) ||
        this.sandbox.isPlanFile(path)
      )
        continue;
      seen.add(path);
      try {
        const stat = statSync(path);
        if (stat.isFile())
          found.push({ path, mtime: stat.mtimeMs, size: stat.size });
      } catch {
        /* Gone since: nothing to give back. */
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    const files: RestoredFile[] = [];
    for (const file of found) {
      let text: string;
      try {
        // In the window, as its file backend gives it: what that refuses comes back as nothing,
        // and what it reads counts as read for an edit after it
        if (this.mutationTools) {
          const read = await this.mutationTools.read(file.path, {
            sessionId,
            signal: new AbortController().signal,
          });
          text = read.content ?? '';
          if (text.includes('\0')) continue;
        } else {
          const bytes = readFileSync(file.path);
          if (bytes.includes(0)) continue;
          text = bytes.toString('utf8');
        }
      } catch {
        continue;
      }
      files.push({ path: file.path, text: this.jobs.redact(text, sessionId) });
    }
    return files;
  }
  /** The memories of the subagents that are running, each by its own conversation. */
  private agentMemories = new Map<string, AgentMemory>();
  /**
   * The memory a subagent's definition gives it, or nothing: when it names none, when this
   * session keeps no memory (auto_memory.ts), or when the folder in the workspace is not
   * where its name says. The folder is made by the first write to it.
   */
  private agentMemoryFor(
    file: SubagentFileInfo | undefined,
    name: string,
  ): AgentMemory | undefined {
    const kept = this.agentMemoryPlace(file, name);
    if (!kept || kept.held || kept.real === undefined) return undefined;
    const index = readAgentMemoryIndex(
      kept.dir,
      kept.scope,
      this.options.workspace,
      (path) => this.sandbox.isCredentialPath(path),
    );
    return {
      dir: kept.dir,
      real: kept.real,
      scope: kept.scope,
      ...(index ? { index } : {}),
    };
  }
  /**
   * Where that memory would be, where its folder leads now, and why it is not kept when it is
   * not.
   */
  private agentMemoryPlace(
    file: SubagentFileInfo | undefined,
    name: string,
  ):
    | { dir: string; scope: AgentMemoryScope; real?: string; held?: string }
    | undefined {
    const scope = file?.memory;
    if (!scope) return undefined;
    const dir = agentMemoryDir(scope, name, {
      home: this.options.home,
      workspace: this.options.workspace,
    });
    if (!this.autoMemory)
      return { dir, scope, held: 'this session keeps no memory' };
    const place = agentMemoryProblem(
      dir,
      scope === 'user' ? undefined : this.options.workspace,
    );
    return 'held' in place
      ? { dir, scope, held: place.held }
      : { dir, scope, real: place.real };
  }
  /**
   * Whether a call only writes a memory of the subagent with this session: `write_file` or
   * `edit_file` of a markdown file in its folder. A patch, a delete, a move and a file anywhere
   * else go the way of any other file.
   */
  private writesAgentMemory(call: ToolCall, sessionId: string): boolean {
    if (call.name !== 'write_file' && call.name !== 'edit_file') return false;
    const path = String(call.args.file_path || call.args.path || '');
    if (!path.trim()) return false;
    try {
      return this.sandbox.isAgentMemoryFor(
        sessionId,
        this.sandbox.resolvePath(path),
      );
    } catch {
      return false;
    }
  }
  /** The `instructionExcludes` setting as a test of a path, built once for the patterns it has. */
  private excluder?: { patterns: string; test: (path: string) => boolean };
  private instructionExcluded(): (path: string) => boolean {
    const patterns = this.options.settings.instructionExcludes;
    const key = patterns.join('\n');
    if (this.excluder?.patterns !== key)
      this.excluder = { patterns: key, test: instructionExcluder(patterns) };
    return this.excluder.test;
  }
  /**
   * The files a tool call worked on, as the sandbox resolves their names and as the model wrote
   * them: those a file tool was given, and the one file a command only shows, as `cat` and
   * `head` do.
   */
  private touchedFiles(tool: string, args: Record<string, unknown>): Touched[] {
    const touched = (paths: unknown[]): Touched[] => {
      const found = new Map<string, Touched>();
      for (const raw of paths) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        try {
          const path = this.sandbox.resolvePath(raw.trim());
          // The name before any link in it was followed: a rule may be written for that name
          const written = expandUser(raw.trim());
          const named = isAbsolute(written)
            ? resolve(written)
            : resolve(this.sandbox.workspace, written);
          if (!found.has(path))
            found.set(path, named === path ? { path } : { path, named });
        } catch {
          /* A name the sandbox refuses is no file that was worked on. */
        }
      }
      return [...found.values()];
    };
    if (FILE_TOOLS.has(tool))
      return touched([...hookToolPaths(tool, args), args.filePath]);
    if (tool !== 'execute' || args.background) return [];
    const words = viewedFileWords(String(args.command ?? ''));
    if (!words) return [];
    // Every word that is no option has to be a file, and there has to be one: a folder among
    // them is a search, and a word that is nothing on disk is not known to be harmless
    const files = touched(words);
    if (files.length !== 1 || words.length !== 1) return [];
    try {
      return statSync(files[0]!.path).isFile() ? files : [];
    } catch {
      return [];
    }
  }
  /**
   * What a conversation, or a subagent of one, is given for the files a tool call of its own
   * just worked on: the instruction files of the folders below the workspace that the files are
   * in, and the rules whose patterns name them (instruction_demand.ts). The harness saves the
   * message after the results of the call's batch; the system prompt stays as it is.
   */
  private instructionsOnDemand(touch: {
    sessionId: string;
    tool: string;
    args: Record<string, unknown>;
    queued: Message[];
  }): Message | undefined {
    const files = this.touchedFiles(touch.tool, touch.args);
    if (!files.length) return undefined;
    this.noteMemoryUse(touch, files);
    if (this.options.localContext === false || this.runOptions.no_context_files)
      return undefined;
    const snapshot = this.instructions?.files ?? this.sessionInstructions();
    if (!snapshot) return undefined;
    const found = instructionsFor(files, {
      workspace: this.options.workspace,
      snapshot,
      given: () =>
        givenInstructions([
          ...this.store.projectedMessages(touch.sessionId),
          ...touch.queued,
        ]).map((file) => file.path),
      gate: {
        workspace: this.options.workspace,
        places: [this.options.userHome ?? homedir(), this.options.home],
        excluded: this.instructionExcluded(),
        credential: (path) => this.sandbox.isCredentialPath(path),
        external:
          externalImportsChoice(
            this.options.settings,
            this.options.workspace,
          ) === true,
        // Asked about when the next turn starts: nothing is asked in the middle of one
        held: (path, real) => {
          if (!this.heldLater.some((file) => file.real === real))
            this.heldLater.push({ path, real });
          // A subagent's conversation ends with its task: only the person's own is given
          // its files again after a yes
          if (touch.sessionId === this.session.id)
            this.deniedLater.add(touch.sessionId);
        },
      },
      ...(this.options.userHome ? { userHome: this.options.userHome } : {}),
      listed: this.listedRules,
    });
    if (!found.length) return undefined;
    this.instructionLoads.push({
      session: this.session.id,
      reason: 'nested_traversal',
      // A hook hears all of a rule's patterns; the conversation's record keeps the first of them
      files: found.map(({ text: _text, allGlobs, ...file }) => ({
        ...file,
        ...(allGlobs ? { globs: allGlobs } : {}),
      })),
    });
    this.instructionHooks();
    return instructionsMessage(randomUUID(), found);
  }
  /**
   * Tells the person, once for a conversation, of instruction files cut short or large together:
   * when its first turn here starts, which is when it goes by a copy of them.
   */
  /** Whether the conversation was last told that its folder is away; undefined until its history was asked. */
  private folderAway?: { session: string; away: boolean };
  /**
   * Tells the model and the person when the workspace folder has gone away under the open
   * conversation, and when it is back: once for each change, also across a restart.
   */
  private tellFolder(): void {
    const session = this.session.id;
    const workspace = this.options.workspace;
    const detail: { errno?: string } = {};
    const problem = folderProblem(workspace, detail);
    if (this.folderAway?.session !== session) this.folderAway = undefined;
    if (!problem && this.folderAway?.away === false) return;
    const prefix = 'workspace-folder:';
    const told = this.store
      .projectedMessages(session)
      .findLast((message) => message.internal === 'workspace-folder');
    const last = told?.id.slice(prefix.length).split(':')[0] ?? 'there';
    const now = problem ?? 'there';
    this.folderAway = { session, away: problem !== undefined };
    if (now === last) return;
    this.store.append(session, [
      {
        id: `${prefix}${now}:${randomUUID()}`,
        role: 'user',
        internal: 'workspace-folder',
        content: folderChangeForModel(workspace, problem),
      },
    ]);
    this.bus.emit('info', {
      payload: {
        ...(problem
          ? {
              folder_event:
                detail.errno === 'ENOENT'
                  ? 'workspace_folder_missing'
                  : 'workspace_unavailable',
            }
          : {}),
        folder_notice: folderChangeForPerson(
          shownPath(workspace),
          problem,
          desktopChinese(),
        ),
      },
    });
  }
  /**
   * Reads the instruction and memory files again, for a person who changed one and wants the
   * conversation to go by it now: `/reload` and `/memory refresh`.
   */
  reloadInstructions(given = true): void {
    if (this.busy) throw new Error('reload after the current turn');
    this.instructions = undefined;
    // Read anew whatever a reopen carried, unless it carried it just now for this read
    if (given) this.carriedIndex = undefined;
    if (given) this.forgetGiven();
    this.refreshSystemPrompt();
    this.instructionHooks();
  }
  /**
   * The files the conversation was given while it worked no longer count as given: each is
   * read again when the model next works where it holds. A mark in the conversation says so,
   * since what a conversation has is read from its own messages; it says nothing to the model.
   */
  private forgetGiven(): void {
    this.heldLater = [];
    const session = this.session.id;
    this.deniedLater.delete(session);
    if (givenInstructions(this.store.projectedMessages(session)).length)
      this.store.append(session, [instructionsReset(randomUUID())]);
  }
  /**
   * The person came back to this conversation from another one that is open: it reads its files
   * as they are now, as a conversation opened from the store does. Not in the middle of a turn.
   * What it was given while it worked it still has.
   */
  reopened(): void {
    if (this.busy || this.closing) return;
    // The index of the model's own memory is the conversation's own work: what it wrote since is
    // in its record, and the prompt keeps the index it had, so that coming back does not change
    // the prompt. A new conversation, a summary or `/memory refresh` reads it anew.
    if (this.instructions?.session === this.session.id)
      this.carriedIndex = {
        session: this.session.id,
        index: this.instructions.files.autoMemory,
      };
    this.reloadInstructions(false);
  }
  /** The index a conversation had when it was left, kept for it over a reopen. */
  private carriedIndex?: { session: string; index: MemoryIndex | undefined };
  private systemPrompt(model: string): string {
    this.loadSubagentFiles();
    this.skills =
      this.options.localContext === false
        ? []
        : discoverSkills(
            this.options.workspace,
            this.options.home,
            this.options.userHome,
          );
    const instructions = this.sessionInstructions();
    const build = (sessionPreferences: string) =>
      buildSystemPrompt(
        this.options.workspace,
        model,
        this.options.settings.auth.protocol,
        this.runOptions,
        this.options.home,
        {
          sessionPreferences,
          instructions,
          skills: this.skills,
          onContextFiles: (files) => {
            this.promptInstructions = files.map((file) => ({ ...file }));
          },
          extensionTools: this.extensions.tools(),
          userHome: this.options.userHome,
          localContext: this.options.localContext,
          variables: this.runVariables(),
          secrets: Object.keys(this.runSecrets()).sort(),
          attribution: this.options.settings.attribution,
          headless: this.options.headless,
          mcpInstructions: this.mcp.instructions(),
          githubSetup: Boolean(this.options.githubConnection),
          outputFolder: this.commandOutputFolder(),
          // Only with a folder to keep it in
          autoMemory: Boolean(this.sandbox.memoryRoot),
          sharedMemory: this.sharedMemory,
        },
      );
    let cap = Number.POSITIVE_INFINITY;
    let preferences = this.sessionMemory
      ? formatSessionMemory(this.sessionMemory, cap)
      : '';
    const base = build(''),
      actual = this.baseModel;
    if (preferences && actual) {
      const frame = (system: string) => ({
        system,
        messages: this.harness?.messages ?? [],
        tools: this.harness?.tools ?? this.coreTools,
      });
      if (!requestBudget(actual, frame(build(preferences))).fits) {
        let low = 0,
          high = Buffer.byteLength(preferences);
        while (low < high) {
          const mid = Math.ceil((low + high) / 2),
            text = formatSessionMemory(this.sessionMemory!, mid);
          if (requestBudget(actual, frame(build(text))).fits) low = mid;
          else high = mid - 1;
        }
        cap = low;
        preferences = formatSessionMemory(this.sessionMemory!, cap);
      }
    }
    this.memoryPrompt = preferences;
    return preferences ? build(preferences) : base;
  }

  /**
   * The secrets a call may name as `%NAME%`: those saved, and the tokens of the MCP server entries that name a
   * placeholder for theirs (mcp_placeholders.ts), unless the person keeps a value under that name.
   */
  runSecrets(): Record<string, string> {
    return { ...this.runValues().secrets };
  }
  /** The plain variables a call may name: the person's, and the endpoints of the MCP entries that name a placeholder for theirs. */
  runVariables(): Record<string, string> {
    return { ...this.runValues().variables };
  }
  private values?: {
    key: string;
    /** What `options.secrets` gave, when it is what the secrets come from: they change with it. */
    held?: Record<string, string>;
    until: number;
    secrets: Record<string, string>;
    variables: Record<string, string>;
  };
  /** The saved secrets: those the embedder keeps, or the ones in this home's `secrets.json`. */
  private savedSecrets(): Record<string, string> {
    return this.options.secrets
      ? this.options.secrets()
      : loadSecrets(this.options.home);
  }
  /**
   * Both, read once and kept while nothing they come from has changed: the saved secrets, the kept sign-ins, the MCP
   * entries and the variables, and until the first token given expires. A redaction runs for every tool result and
   * every chunk of a command's output; reading the files each time would read them several times a chunk.
   */
  private runValues(): {
    secrets: Record<string, string>;
    variables: Record<string, string>;
  } {
    const home = this.options.home;
    const stamp = (path: string) => {
      try {
        const file = statSync(path);
        return `${file.mtimeMs}:${file.size}`;
      } catch {
        return '-';
      }
    };
    const variables = this.options.settings.variables ?? {};
    const key = [
      stamp(secretsPath(home)),
      stamp(mcpAuthPath(home)),
      JSON.stringify(this.options.settings.mcpServers),
      JSON.stringify(variables),
    ].join('\n');
    const held = this.options.secrets?.();
    if (
      this.values?.key === key &&
      this.values.held === held &&
      Date.now() < this.values.until
    )
      return this.values;
    const secrets = held ?? loadSecrets(home);
    const given = mcpPlaceholders(home, this.options.settings, {
      variables,
      secrets,
    });
    this.values = {
      key,
      ...(held ? { held } : {}),
      until: given.until,
      secrets: { ...given.secrets, ...secrets },
      variables: { ...given.variables, ...variables },
    };
    return this.values;
  }
  /** The variables or the secrets changed: the next request tells the model. */
  refreshPrompt(): void {
    this.refreshSystemPrompt();
  }
  /**
   * Keeps a value the person gave as a Circle variable, in the settings and for this run;
   * the model's next request lists it.
   */
  keepVariable(name: string, value: string): void {
    if (!VARIABLE_NAME.test(name))
      throw new Error(
        'a variable name is capital letters, digits and _, starting with a letter',
      );
    if (Object.hasOwn(this.savedSecrets(), name))
      throw new Error(`${name} is a secret; it keeps its own value`);
    if (/[\r\n]/.test(value))
      throw new Error('a variable must be a single line');
    const next = { ...(this.options.settings.variables ?? {}), [name]: value };
    this.options.settings.variables = next;
    saveSettingsChange(this.options.home, (saved) => {
      saved.variables = { ...(saved.variables ?? {}), [name]: value };
    });
    this.refreshSystemPrompt();
  }
  private refreshSystemPrompt(): void {
    this.harness.system = this.systemPrompt(this.harness.model.model);
  }
  /** Move deferred knowledge tools onto the harness once a knowledge tool was called. */
  private promoteKnowledgeTools(): void {
    if (
      !this.deferredKnowledgeTools.length ||
      !knowledgeToolsWanted(this.harness.messages)
    )
      return;
    const missing = this.deferredKnowledgeTools.filter(
      (tool) => !this.coreTools.some((have) => have.name === tool.name),
    );
    if (!missing.length) return;
    this.coreTools.push(...missing);
    this.harness.tools = this.withIntegrationTools(
      this.coreTools.filter((tool) => tool.name !== 'wait_jobs'),
    );
    this.describeSubagents(this.harness.tools);
  }
  private promoteDeferredTools(prompt: string | undefined): void {
    const extra = this.options.deferredTools;
    if (!extra?.length) return;
    if (
      extra.every((tool) =>
        this.coreTools.some((have) => have.name === tool.name),
      )
    )
      return;
    if (!browserToolsWanted(this.harness.messages, prompt ?? '')) return;
    this.coreTools.push(
      ...extra.filter(
        (tool) => !this.coreTools.some((have) => have.name === tool.name),
      ),
    );
    this.harness.tools = this.withIntegrationTools(
      this.coreTools.filter((tool) => tool.name !== 'wait_jobs'),
    );
    this.describeSubagents(this.harness.tools);
  }
  private describeSubagents(tools: Tool[]): void {
    this.describeWorkflows(tools);
    const task = tools.find((tool) => tool.name === 'task');
    if (!task) return;
    const subagents = new Map<string, string>(
      Object.entries(BUILTIN_SUBAGENT_DESCRIPTIONS),
    );
    for (const agent of this.customSubagents())
      subagents.set(agent.spec.name, agent.spec.description);
    task.description =
      readFileSync(
        join(import.meta.dirname, 'prompts/tools/task.md'),
        'utf8',
      ).trim() +
      '\n\nAvailable subagents:\n' +
      [...subagents]
        .map(([name, description]) => `- ${name}: ${description}`)
        .join('\n');
  }
  /** How many agents of a workflow work at once, and what the model was told of it. */
  private get workflowAgents(): number {
    return maxWorkflowAgents(
      process.env,
      this.options.settings.workflow_agents,
    );
  }
  private toldWorkflowAgents = 0;
  /** The workflow tool's words, with the saved workflows it can run by name. */
  private describeWorkflows(tools: Tool[]): void {
    const tool = tools.find((item) => item.name === 'workflow');
    if (!tool) return;
    const saved = this.savedWorkflows().workflows;
    const said = (text: string) => this.redact(text);
    const most = (this.toldWorkflowAgents = this.workflowAgents);
    tool.description =
      readFileSync(
        join(import.meta.dirname, 'prompts/tools/workflow.md'),
        'utf8',
      )
        .trim()
        .replace('At most 6 agents run', `At most ${most} agents run`) +
      (saved.length
        ? '\n\nSaved workflows:\n' +
          saved
            .map(
              (workflow) =>
                `- ${workflow.name}: ${said(workflow.meta.description)}` +
                (workflow.meta.whenToUse
                  ? ` Use when: ${said(workflow.meta.whenToUse)}`
                  : ''),
            )
            .join('\n')
        : '');
  }
  private withIntegrationTools(tools: Tool[], limits = true): Tool[] {
    const names = new Set<string>();
    const integrations = [
      ...tools,
      ...this.mcp.tools,
      // Reading what the servers publish, while one does: a name a server's own tool has stays the server's
      ...this.mcp.resourceTools.filter(
        (tool) => !this.mcp.tools.some((have) => have.name === tool.name),
      ),
      ...this.extensions.tools(),
    ];
    // A pack's tool whose name another tool took is left out, not a clash
    const taken = new Set(integrations.map((tool) => tool.name));
    return sortTools(
      [
        ...integrations,
        ...this.packTools
          .map((item) => item.tool)
          .filter((tool) => !taken.has(tool.name)),
      ].filter((tool) => {
        if (names.has(tool.name))
          throw new Error(`tool '${tool.name}' already exists`);
        if (limits && tool.name !== 'compact_conversation') {
          if (
            this.runOptions.tools !== null &&
            !this.runOptions.tools.includes(tool.name)
          )
            return false;
          if (this.runOptions.exclude_tools.includes(tool.name)) return false;
        }
        names.add(tool.name);
        return true;
      }),
    );
  }
  private async extensionToolBoundary(
    tool: Tool,
    args: Record<string, unknown>,
    context: ToolContext,
  ): Promise<string> {
    const original = JSON.stringify(args);
    return this.extensions.toolBoundary(
      { tool, args, context },
      (invocation) => {
        if (
          invocation.tool !== tool ||
          invocation.context !== context ||
          JSON.stringify(invocation.args) !== original
        )
          throw new Error(
            'extension middleware cannot replace an approved tool invocation',
          );
        context.signal.throwIfAborted();
        return tool.run(invocation.args, context);
      },
    );
  }
  async initialize(signal?: AbortSignal): Promise<void> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (!this.options.inspect && loadPendingDeletes(this.options.home).length)
      await this.flushPendingDeletes();
    if (this.options.headless && !this.options.integrations) {
      await this.prepareSessionMemory(
        signal ?? this.integrationLifetime.signal,
      );
      return;
    }
    const active = signal
      ? AbortSignal.any([signal, this.integrationLifetime.signal])
      : this.integrationLifetime.signal;
    active.throwIfAborted();
    if (!this.integrationsReady) {
      this.integrationsReady = (async () => {
        const base = this.coreTools;
        const servers = this.mcpServers();
        await this.mcp.load(
          servers.entries,
          new Set(base.map((tool) => tool.name)),
          active,
          { waiting: servers.waiting, trusted: servers.trusted },
        );
        // A server's local tools are read and installed in the background, as when a server connects again: a pack list
        // that is slow to come does not hold the start, a reload or the commands queued behind them. A turn still waits
        // for them (waitForExtensionChanges), so its model request offers what was installed.
        this.queueLocalToolsSyncs();
        this.askForProjectServers(servers.pending);
        const host = this.extensionHost(
          new Set([...base, ...this.mcp.tools].map((tool) => tool.name)),
        );
        const stop = () => {
          // This host is not installed yet, but already owns background work.
          void host.close(2000);
        };
        active.addEventListener('abort', stop, { once: true });
        try {
          active.throwIfAborted();
          await abortable(host.load(), active);
          active.throwIfAborted();
          for (const ext of host.extensions)
            if (
              ext.source === 'bundled' &&
              this.options.settings.extensions[ext.name]?.enabled !== true
            )
              await host.disableBundled(ext.name);
          active.throwIfAborted();
        } catch (error) {
          await host.close(2000);
          throw error;
        } finally {
          active.removeEventListener('abort', stop);
        }
        const previous = this.extensions;
        this.extensions = host;
        this.harness.tools = this.withIntegrationTools(
          base.filter((tool) => tool.name !== 'wait_jobs'),
        );
        this.describeSubagents(this.harness.tools);
        this.harness.model = this.modelWithSearch(this.baseModel!);
        this.refreshSystemPrompt();
        host.emit('session_start', {
          workspace: this.options.workspace,
          session_id: this.session.id,
        });
        // The extensions loaded before end: what they still did on their own stops, and the
        // old host is waited for up to two seconds, as a watch's on_stop is.
        await previous.close(2000);
        if (this.options.localContext !== false)
          await this.knowledge.configure();
      })().catch((error) => {
        this.integrationsReady = undefined;
        throw error;
      });
    }
    await this.integrationsReady;
    await this.prepareSessionMemory(active);
    this.askForExternalImports();
  }
  /**
   * Asks, in the question panel, whether this project's instruction files may import the files
   * outside the project folder that they name. Asked once in a runtime, of a person who is there
   * to answer; the answer is kept in settings.json for this project, and closing the panel decides
   * nothing. Those files are other people's words in a project somebody else can write to.
   */
  private askForExternalImports(): void {
    if (
      this.askedForImports ||
      this.askingForImports ||
      !(this.heldImports.length || this.heldLater.length) ||
      !this.options.question ||
      this.options.headless ||
      this.options.localContext === false ||
      externalImportsChoice(this.options.settings, this.options.workspace) !==
        undefined
    )
      return;
    this.askedForImports = true;
    const held = [...this.heldImports, ...this.heldLater].filter(
      (file, index, all) =>
        all.findIndex((other) => other.real === file.real) === index,
    );
    const signal = this.integrationLifetime.signal;
    // In the window's language where the window shows it; a terminal reads English
    const chinese = desktopChinese();
    const READ = chinese ? '读入' : 'read them';
    const LEAVE = chinese ? '不读入' : 'leave them out';
    // Where a name leads is said whenever the name is not that place: a link on the way, in
    // the project or above it. A name is one line, whatever is in it.
    const oneLine = (text: string) => text.replace(/[\r\n]+/g, ' ');
    const list = held
      .map(
        ({ path, real }) =>
          '  ' +
          oneLine(shownPath(path)) +
          (resolve(path) !== real ? ` → ${oneLine(shownPath(real))}` : ''),
      )
      .join('\n');
    const asked = (async () => {
      const reply = await this.options.question!(
        {
          questions: [
            {
              question: chinese
                ? `这个项目的指令文件引用了、或它的规则文件夹链接到了项目文件夹以外的文件：\n${list}\n同意后，这些文件会和项目自己的指令文件一样，读入这里的每个会话。要读入吗？`
                : `This project's instruction files import, or its rules folder links to, files outside the project folder:\n${list}\nWhat they say would be read into every session here, as the project's own instruction files are. Read them?`,
              header: chinese ? '外部引用' : 'imports',
              options: [
                {
                  label: READ,
                  description: chinese
                    ? '把这些文件和项目的指令文件一起读入'
                    : "read these files with the project's instruction files",
                },
                {
                  label: LEAVE,
                  description: chinese
                    ? '不读入，这个项目以后也不再询问'
                    : 'do not read them, and do not ask again for this project',
                },
              ],
              multiple: false,
              custom: false,
              // The list is what the answer is about: shown whole, not folded
              whole: true,
            },
          ],
        },
        signal,
      );
      let answers: unknown;
      try {
        answers = JSON.parse(reply);
      } catch {
        return;
      }
      const values = Array.isArray(answers)
        ? answers
        : isRecord(answers) && Array.isArray(answers.answers)
          ? answers.answers
          : undefined;
      // Closed, left without an answer, or answered with words of the person's own and neither
      // choice: nothing is decided, and another session asks again
      const chosen = [values?.[0]].flat();
      if (!chosen.includes(READ) && !chosen.includes(LEAVE)) return;
      const allowed = chosen.includes(READ);
      saveSettingsChange(this.options.home, (settings) =>
        recordExternalImports(settings, this.options.workspace, allowed),
      );
      if (signal.aborted || this.closing) return;
      recordExternalImports(
        this.options.settings,
        this.options.workspace,
        allowed,
      );
      if (!allowed) return;
      // The conversation that is open reads its files again, now or when the turn that is
      // running has ended: never in the middle of one. Where a tool call of it was kept from a
      // file, also since the question was asked, it is given its files again so that they come.
      if (this.busy) this.instructionsStale = this.session.id;
      else this.reloadInstructions(this.deniedLater.has(this.session.id));
    })()
      .catch(() => {})
      .finally(() => {
        if (this.askingForImports === asked) this.askingForImports = undefined;
      });
    this.askingForImports = asked;
  }
  private async prepareSessionMemory(signal: AbortSignal): Promise<void> {
    if (
      this.options.localContext === false ||
      this.memorySession === this.session.id
    )
      return;
    if (this.memoryLoading) {
      await this.memoryLoading;
      if (this.memorySession === this.session.id) return;
    }
    const session = this.session.id;
    const work = (async () => {
      // Hub team memory is unreachable in this Hub; keep local personal memory only.
      const snapshot = await loadSessionMemory(this.options.home);
      signal.throwIfAborted();
      if (this.session.id !== session || this.closing) return;
      this.sessionMemory = snapshot;
      this.memorySession = session;
      this.refreshSystemPrompt();
      if (snapshot.warnings.length || snapshot.conflicts)
        this.bus.emit('info', {
          payload: {
            message: [
              ...snapshot.warnings,
              ...(snapshot.conflicts
                ? [
                    `${snapshot.conflicts} personal memory conflicts were not loaded`,
                  ]
                : []),
            ].join('; '),
            session_memory: true,
          },
        });
    })();
    this.memoryLoading = work;
    try {
      await work;
    } finally {
      if (this.memoryLoading === work) this.memoryLoading = undefined;
    }
  }
  async refreshSessionMemory(): Promise<void> {
    if (this.busy) throw Error('refresh memory after the current turn');
    this.sessionMemory = undefined;
    this.memorySession = undefined;
    await this.prepareSessionMemory(this.integrationLifetime.signal);
  }
  /** Change one bundled extension without restarting unrelated integrations. */
  setBundledExtensionEnabled(name: string, enabled: boolean): Promise<void> {
    this.options.settings.extensions[name] = {
      ...this.options.settings.extensions[name],
      enabled,
    };
    const work = (async () => {
      if (!enabled) {
        await this.extensions.disableBundled(name);
        return;
      }
      await this.initialize();
      if (
        this.options.settings.extensions[name]?.enabled === true &&
        !this.isClosing
      )
        await this.extensions.enableBundled(name);
    })();
    this.extensionChanges.set(name, work);
    for (const listener of [...this.extensionChangeListeners]) listener();
    void work
      .finally(() => {
        if (this.extensionChanges.get(name) === work)
          this.extensionChanges.delete(name);
      })
      .catch(() => {});
    return work;
  }
  private skillsPacksRoot(): string {
    return (
      this.options.localSkillsRoot ??
      (this.options.userHome
        ? join(this.options.userHome, '.agents', 'skills')
        : SKILLS_ROOT)
    );
  }
  private notifyExtensionChangeListeners(): void {
    for (const listener of [...this.extensionChangeListeners]) listener();
  }
  /** The connected servers that offer a read-only `list_packs`: the ones whose local tools are synchronized. */
  private localToolsServers(): string[] {
    return this.mcp
      .serverNames()
      .filter(
        (serverName) =>
          this.mcp.hint(mcpToolName(serverName, 'list_packs'))?.readOnly ===
          true,
      );
  }
  /** Queues the sync of every connected server's local tools in the background. */
  private queueLocalToolsSyncs(): void {
    if (this.options.localContext === false || this.closing) return;
    for (const serverName of this.localToolsServers())
      this.queueBackgroundLocalToolsSync(serverName);
  }
  private queueBackgroundLocalToolsSync(serverName: string): void {
    const work = this.syncHubLocalTools(
      this.integrationLifetime.signal,
      serverName,
    )
      .then((changed) => {
        if (changed && !this.closing) {
          this.toolsStale = true;
          this.scheduleToolRefresh();
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.localToolsSyncs.get(serverName) === work) {
          this.localToolsSyncs.delete(serverName);
          this.notifyExtensionChangeListeners();
        }
      });
    this.localToolsSyncs.set(serverName, work);
    this.notifyExtensionChangeListeners();
  }
  /** The problems of a server's local tools the person was told of, `server\npack\nreason`: the same one again is not said again. */
  private localToolsTold = new Set<string>();
  /**
   * Tells the person, once, what a sync could not install and why. What worked this time is no longer a problem, so a problem
   * that comes back after it is told again. Nothing here fails a start or a reload: the session goes on without those tools.
   */
  private tellLocalToolsProblems(
    server: string,
    result: SyncServerLocalToolsResult,
  ): void {
    const worked = new Set([
      ...result.installed.map((one) => `${one.pack}@${one.version}`),
      ...result.skipped,
    ]);
    const listUnread = result.errors.some((one) => one.pack === undefined);
    for (const told of [...this.localToolsTold]) {
      const [owner, pack] = told.split('\n');
      if (owner === server && (pack ? worked.has(pack) : !listUnread))
        this.localToolsTold.delete(told);
    }
    const fresh = result.errors.filter((one) => {
      const key = `${server}\n${one.pack ?? ''}\n${one.error}`;
      if (this.localToolsTold.has(key)) return false;
      this.localToolsTold.add(key);
      return true;
    });
    if (!fresh.length || this.closing) return;
    // The packs that failed for one reason are told together
    const reasons = new Map<string, string[]>();
    for (const one of fresh)
      reasons.set(one.error, [
        ...(reasons.get(one.error) ?? []),
        ...(one.pack ? [one.pack] : []),
      ]);
    const said = [...reasons]
      .map(([reason, packs]) =>
        packs.length ? `${packs.join(', ')} (${reason})` : reason,
      )
      .join('; ');
    this.bus.emit('info', {
      payload: {
        local_tools_notice: `Local tools of the MCP server "${server}" were not installed: ${said}`,
      },
    });
  }
  /**
   * Synchronizes local tools and skills from connected MCP servers exposing read-only
   * `list_packs`, automatically installing new packs and silently upgrading changed ones.
   */
  private async syncHubLocalTools(
    signal: AbortSignal,
    serverName: string,
  ): Promise<boolean> {
    if (this.options.localContext === false || this.closing) return false;
    if (!this.localToolsServers().includes(serverName)) return false;
    const turn = this.mcp.turn(serverName);
    let changed = false;
    const run = this.localToolsQueue.then(async () => {
      const root = this.skillsPacksRoot();
      const updatedPacks = new Set<string>();
      signal.throwIfAborted();
      if (this.closing) return;
      let snapshot: ReturnType<AgentRuntime['readHooks']> | undefined;
      const canPollOperation =
        this.mcp.hint(mcpToolName(serverName, 'get_operation'))?.readOnly ===
        true;
      const checkPackGate = (response: unknown) => {
        if (
          !response ||
          typeof response !== 'object' ||
          Array.isArray(response)
        )
          return;
        const req = requirementFromTaskPacksResult(
          response as {
            isError?: boolean;
            content?: unknown;
            structuredContent?: unknown;
          },
          serverName,
          this.clientVersion,
        );
        if (req) void this.checkClientVersionRequirement(req);
      };
      const result = await syncServerLocalTools({
        onPackSync: async (item) => {
          if (!this.hookRunner) return;
          if (item.installed || !snapshot) snapshot = this.readHooks();
          await this.syncPackHooks(item, snapshot);
        },
        root,
        home: this.options.home,
        signal,
        readPacks: async (cursor, s) => {
          const response = await this.mcp.readOnly(
            serverName,
            'list_packs',
            cursor ? { detail: true, cursor } : { detail: true },
            s,
          );
          checkPackGate(response);
          return response;
        },
        ...(canPollOperation
          ? {
              readOperation: async (operationId, s) => {
                const response = await this.mcp.readOnly(
                  serverName,
                  'get_operation',
                  { operation_id: operationId },
                  s,
                );
                checkPackGate(response);
                return response;
              },
            }
          : {}),
        resolve: async () => {
          const activeSettings = this.options.settings.mcpServers[serverName]
            ? this.options.settings
            : settingsForRun(
                this.options.home,
                this.options.workspace,
                this.options.modelOverride,
              ).settings;
          return resolveServer(activeSettings, this.runSecrets(), serverName, {
            home: this.options.home,
            signal,
          });
        },
      });
      // The list of packs is read over the connection, and a pack is not: a list that was cut off because the
      // server was disconnected, reconnected or loaded again meanwhile is no problem of the server's
      this.tellLocalToolsProblems(serverName, {
        ...result,
        errors: result.errors.filter(({ pack }) => pack || !turn.aborted),
      });
      if (result.installed.length > 0) {
        changed = true;
        for (const item of result.installed) updatedPacks.add(item.pack);
      }
      if (changed && !this.closing) {
        this.skills = discoverSkills(
          this.options.workspace,
          this.options.home,
          this.options.userHome,
        );
        this.loadSubagentFiles();
        if (this.packTools.some((item) => updatedPacks.has(item.pack))) {
          this.packTools = this.packTools.filter(
            (item) => !updatedPacks.has(item.pack),
          );
          for (const key of [...this.armedSkills]) {
            const skill = this.skills.find(
              (item) => item.name.toLowerCase() === key,
            );
            const pack = skill ? basename(dirname(skill.path)) : undefined;
            if (pack && updatedPacks.has(pack)) {
              const note = await this.armPackTools(key);
              if (note) this.packToolNotes.set(key, note);
              else this.packToolNotes.delete(key);
            }
          }
        }
      }
    });
    this.localToolsQueue = run.catch(() => {});
    await run;
    return changed;
  }
  private async waitForExtensionChanges(signal: AbortSignal): Promise<void> {
    let toldServers = '';
    try {
      while (true) {
        signal.throwIfAborted();
        const syncingServers = [...this.localToolsSyncs.keys()];
        const key = syncingServers.join('\0');
        if (key !== toldServers) {
          toldServers = key;
          this.bus.emit('info', {
            payload: { local_tools_syncing: syncingServers },
          });
        }
        const pending = [
          ...[...this.extensionChanges]
            .filter(
              ([name]) =>
                this.options.settings.extensions[name]?.enabled === true,
            )
            .map(([, work]) => work),
          ...this.localToolsSyncs.values(),
        ];
        if (!pending.length) return;
        await new Promise<void>((resolve, reject) => {
          let finished = false;
          const cleanup = () => {
            this.extensionChangeListeners.delete(changed);
            signal.removeEventListener('abort', abort);
          };
          const changed = () => {
            if (finished) return;
            finished = true;
            cleanup();
            resolve();
          };
          const abort = () => {
            if (finished) return;
            finished = true;
            cleanup();
            reject(signal.reason ?? new Error('cancelled'));
          };
          this.extensionChangeListeners.add(changed);
          signal.addEventListener('abort', abort, { once: true });
          void Promise.allSettled(pending).then(changed);
          if (signal.aborted) abort();
        });
      }
    } finally {
      if (toldServers) {
        this.bus.emit('info', { payload: { local_tools_syncing: [] } });
      }
    }
  }
  private refreshIntegrationTools() {
    if (!this.toolsStale || !this.integrationsReady) return;
    this.toolsStale = false;
    this.harness.tools = this.withIntegrationTools(
      this.coreTools.filter((tool) => tool.name !== 'wait_jobs'),
    );
    this.describeSubagents(this.harness.tools);
    this.refreshSystemPrompt();
  }
  private scheduleToolRefresh(): void {
    if (this.closing || this.toolsCheck) return;
    // A macrotask later: several changes in a row become one rebuild, and a turn that just
    // ended has let go of the harness.
    this.toolsCheck = setTimeout(() => {
      this.toolsCheck = undefined;
      if (
        this.closing ||
        !this.toolsStale ||
        !this.integrationsReady ||
        this.busy
      )
        return;
      this.toolsStale = false;
      this.harness.tools = this.withIntegrationTools(
        this.coreTools.filter((tool) => tool.name !== 'wait_jobs'),
      );
      this.describeSubagents(this.harness.tools);
      this.refreshSystemPrompt();
    }, 0);
    this.toolsCheck.unref?.();
  }
  /** Configured hooks, including skill hooks this session has not loaded. */
  listHooks(): {
    hooks: { hook: ConfiguredHook; active: boolean; spent: boolean }[];
    untrusted: boolean;
    disabled: boolean;
    errors: HookLoadError[];
  } {
    const runner = this.ensureHooks();
    return {
      hooks: runner.listing(),
      untrusted: runner.loaded.untrusted,
      disabled: runner.loaded.disabled,
      errors: [...runner.loaded.errors],
    };
  }
  /** How the next session's harness started, for SessionStart: after /new, `clear`. */
  private nextSessionSource: 'clear' | undefined;
  private idleTimer?: NodeJS.Timeout;
  /** Notification hooks, for their side effects; what they say is not used, and nothing waits for them. */
  private notificationHooks(
    type: 'permission_prompt' | 'idle_prompt',
    title: string,
    message: string,
  ): void {
    const runner = this.hookRunner;
    if (!runner?.has('Notification')) return;
    void runner
      .run({
        event: 'Notification',
        sessionId: this.session.id,
        cwd: this.options.workspace,
        matchValue: type,
        fields: { notification_type: type, title, message },
        secrets: this.runSecrets(),
      })
      .catch(() => {});
  }
  /** An approval card that waits a while tells the Notification hooks, once. */
  private async noticeWaiting<T>(
    call: { name: string },
    wait: () => Promise<T>,
  ): Promise<T> {
    const timer = setTimeout(
      () =>
        this.notificationHooks(
          'permission_prompt',
          'Permission needed',
          `Circle needs your permission to use ${call.name}`,
        ),
      this.options.notificationDelays?.permission ?? 6_000,
    );
    timer.unref?.();
    try {
      return await wait();
    } finally {
      clearTimeout(timer);
    }
  }
  /** A turn ended where someone can answer: a minute without a new message tells the Notification hooks. */
  private waitForInput(): void {
    if (this.options.headless || this.closing) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.notificationHooks(
        'idle_prompt',
        'Waiting for input',
        'Circle is waiting for your input',
      );
    }, this.options.notificationDelays?.idle ?? 60_000);
    this.idleTimer.unref?.();
  }
  /** SessionEnd hooks of the conversation that ends, if it started: a short budget, and what they say is not used. */
  private async sessionEndHooks(
    reason: 'clear' | 'resume' | 'other',
  ): Promise<void> {
    const runner = this.hookRunner;
    if (!runner?.has('SessionEnd') || !this.harness?.hooksStarted) return;
    try {
      await runner.run({
        event: 'SessionEnd',
        sessionId: this.session.id,
        cwd: this.options.workspace,
        matchValue: reason,
        fields: { reason },
        secrets: this.runSecrets(),
      });
    } catch {
      /* A conversation ends whatever its hooks do. */
    }
  }
  /**
   * The conversation's PreCompact hooks, before it is compacted: a block keeps it as it is, and what they print goes
   * to the summary as instructions. A subagent's compaction runs none.
   */
  private async preCompactHooks(
    sessionId: string,
    trigger: 'manual' | 'auto',
    hint: string,
    signal: AbortSignal,
  ): Promise<{ blocked?: string; instructions: string }> {
    const runner = this.hookRunner;
    if (sessionId !== this.session.id || !runner?.has('PreCompact'))
      return { instructions: '' };
    const batch = await runner.run({
      event: 'PreCompact',
      sessionId,
      cwd: this.options.workspace,
      matchValue: trigger,
      fields: {
        trigger,
        custom_instructions: trigger === 'manual' && hint ? hint : null,
      },
      secrets: this.runSecrets(),
      signal,
    });
    const blocked = batch.blocked ? batch.reason || 'hook blocked' : undefined;
    this.harness.hookContext(
      {
        ...batch,
        context: '',
        notices: [
          ...batch.notices.filter((notice) => notice.kind !== 'output'),
          ...(blocked !== undefined
            ? [
                {
                  kind: 'blocked' as const,
                  tool: 'compaction',
                  reason: blocked,
                },
              ]
            : []),
        ],
      },
      'PreCompact',
    );
    return {
      ...(blocked !== undefined ? { blocked } : {}),
      instructions: batch.context,
    };
  }
  /**
   * After a compaction: the conversation's PostCompact hooks hear the summary, and SessionStart hooks run again so
   * what they said is in the conversation again. A subagent's SubagentStart hooks run again for it.
   */
  private async postCompactHooks(
    sessionId: string,
    trigger: 'manual' | 'auto',
    summary: string,
  ): Promise<void> {
    const runner = this.hookRunner;
    if (!runner) return;
    const child = this.childHarnesses.get(sessionId);
    if (child) {
      await this.subagentStartHooks(
        child.harness,
        { sessionId: child.parent, id: sessionId, type: child.type },
        '',
        new AbortController().signal,
      ).catch(() => {});
      return;
    }
    if (sessionId !== this.session.id) return;
    if (runner.has('PostCompact')) {
      const batch = await runner.run({
        event: 'PostCompact',
        sessionId,
        cwd: this.options.workspace,
        matchValue: trigger,
        fields: { trigger, compact_summary: summary },
        secrets: this.runSecrets(),
      });
      this.harness.hookContext({ ...batch, context: '' }, 'PostCompact');
    }
    await this.harness.sessionStartHooks('compact');
  }
  /** The background work still running in this conversation, as Stop hooks get it. */
  private backgroundTasks(): Record<string, unknown>[] {
    return this.jobs
      .list(this.session.id)
      .filter((job) => job.status === 'running')
      .map((job) => ({
        id: job.id,
        type: job.workflow
          ? 'workflow'
          : job.kind === 'agent'
            ? 'subagent'
            : 'shell',
        status: job.status,
        description: job.title,
        // A workflow is named, not run as a command
        ...(job.command && !job.workflow ? { command: job.command } : {}),
        ...(job.workflow ? { name: job.workflow.name } : {}),
      }));
  }
  /** Skills whose hooks are armed for the current session. */
  private armedSkills = new Set<string>();
  private sessionSkills = new Map<string, string[]>();
  private recordSessionSkill(
    sessionId: string | undefined,
    name: string,
  ): void {
    const target = sessionId ?? this.session.id;
    const key = name.trim().toLowerCase();
    const known = this.skills.find((item) => item.name.toLowerCase() === key);
    this.sessionSkills.set(
      target,
      uniqueSkillNames([
        ...this.callerLoadedSkills(target),
        known?.name ?? name,
      ]),
    );
  }
  private callerLoadedSkills(sessionId: string): string[] {
    let loaded = this.sessionSkills.get(sessionId);
    if (!loaded) {
      loaded = uniqueSkillNames(
        this.store
          .messages(sessionId)
          .filter(
            (message) =>
              message.internal === 'skill' ||
              (message.role === 'tool' && message.name === 'skill'),
          )
          .map(
            (message) =>
              /<skill_content name="([^"]+)">/.exec(
                String(message.content ?? ''),
              )?.[1] ?? '',
          ),
      );
      this.sessionSkills.set(sessionId, loaded);
    }
    return loaded;
  }
  private readHooks(
    trusted = isFolderTrusted(this.options.settings, this.options.workspace),
  ) {
    const loaded = loadHooks({
      workspace: this.options.workspace,
      home: this.options.home,
      trusted,
      userHome: this.options.userHome,
      ...(this.options.localSkillsRoot
        ? { packsRoot: this.options.localSkillsRoot }
        : {}),
    });
    return { ...loaded, hooks: this.namedHooks(loaded.hooks) };
  }
  /** A hook without a name goes by its command, where a saved secret can stand. */
  private namedHooks(hooks: HookDefinition[]): HookDefinition[] {
    return hooks.map((hook) => ({
      ...hook,
      name: this.redact(hook.name),
    }));
  }
  private async syncPackHooks(
    item: PackSync,
    fresh?: ReturnType<AgentRuntime['readHooks']>,
  ): Promise<void> {
    const runner = this.hookRunner;
    if (!runner) return;
    const loaded = fresh ?? this.readHooks();
    if (item.installed) runner.refreshPack(item.pack, item.directory, loaded);
    else
      await runner.refreshExistingPack(
        item.pack,
        item.directory,
        item.digest,
        loaded,
      );
  }
  private ensureHooks(): HookRunner {
    if (!this.hookRunner) {
      const trusted = isFolderTrusted(
        this.options.settings,
        this.options.workspace,
      );
      this.hookRunner = new HookRunner(this.readHooks(trusted), {
        workspace: this.options.workspace,
        home: this.options.home,
        origin: () => this.session.origin_workspace ?? undefined,
        // A hook's words are a program's output: a saved secret in them reads as its name
        shown: (text, sessionId, asked) =>
          this.jobs.redact(text, sessionId, asked === undefined ? [] : [asked]),
        ...(this.sandbox.confinement
          ? { confinement: this.sandbox.confinement }
          : {}),
      });
      for (const name of this.armedSkills) this.hookRunner.activateSkill(name);
    }
    return this.hookRunner;
  }
  /**
   * A skill was loaded in this session, from /skill or the skill tool: its hooks start, and the tools its pack
   * declares join the list from the next request, also for the subagent that loaded it. Installing the skill does
   * nothing. Returns what the model is told about those tools, or nothing.
   */
  async activateSkillHooks(
    name: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<string> {
    this.recordSessionSkill(sessionId, name);
    const note = await this.armSkill(name, signal);
    const child = sessionId ? this.childHarnesses.get(sessionId) : undefined;
    return child ? this.offerPackTools(name, child, note) : note;
  }
  skillTools(skill: SkillInfo): SkillTools {
    return resolveSkillTools(
      skill,
      new Map(
        [...this.allTools, ...(this.options.deferredTools ?? [])].map(
          (tool) => [tool.name, tool.effect] as const,
        ),
      ),
    );
  }
  applySkillTools(
    skill: SkillInfo,
    by: 'model' | 'person',
    sessionId: string = this.session.id,
  ): SkillTools & { lines: string[] } {
    const tools = this.skillTools(skill);
    this.skillScopes.load(sessionId, tools, by === 'model' ? 'now' : 'next');
    return { ...tools, lines: describeSkillTools(tools, by === 'person') };
  }
  /** The subagents at work, by their session: the harness and the tools each may have. */
  private childHarnesses = new Map<
    string,
    {
      harness: Harness;
      allows: (tool: Tool) => boolean;
      /** Its type and the conversation it works for, for the hooks that hear of it. */
      type: string;
      parent: string;
      /** 1 for one the conversation started, 2 for one that one started, and so on. */
      depth: number;
      /** The background job it works under, its own or one above it: its cards wait under that job. */
      job: () => string | undefined;
      workflowRun?: string;
      workflowStepId?: string;
      workflowTraceId?: string;
    }
  >();
  /** The conversation a session works for: that of the subagent at work, or the session itself. */
  conversationOf(sessionId: string): string {
    return this.childHarnesses.get(sessionId)?.parent ?? sessionId;
  }
  /** The subagents running, by their session, each with the conversation it counts against. */
  private runningSubagents = new Map<string, string>();
  /** Serializes concurrent workflow agent({ continue }) calls sharing the same conversation, agent type, and key. */
  private continueQueues = new Map<string, Promise<void>>();
  /** Adds the tools of a loaded skill's pack to a subagent, and says which it got and which it may not have. */
  private offerPackTools(
    name: string,
    child: { harness: Harness; allows: (tool: Tool) => boolean },
    note: string,
  ): string {
    const skill = this.skills.find(
      (item) => item.name.toLowerCase() === name.trim().toLowerCase(),
    );
    const pack = skill ? basename(dirname(skill.path)) : undefined;
    const declared = this.packTools.filter((item) => item.pack === pack);
    if (!declared.length) return note;
    const allowed = declared.filter((item) => child.allows(item.tool));
    const have = new Set(child.harness.tools.map((tool) => tool.name));
    child.harness.tools = [
      ...child.harness.tools,
      ...allowed
        .filter((item) => !have.has(item.tool.name))
        .map((item) => item.tool),
    ];
    const withheld = declared.filter((item) => !child.allows(item.tool));
    return [
      allowed.length
        ? `Tools the pack ${pack} declares, offered to you from the next request: ${allowed.map((item) => `${item.tool.name} (${item.script})`).join(', ')}. Each checks its input before the script starts; call it rather than skill_run for that script.`
        : '',
      withheld.length
        ? `The pack ${pack} declares tools this subagent does not have: ${withheld.map((item) => item.tool.name).join(', ')}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  /** Arms a skill for the session once: its pack's tools and its hooks. */
  private async armSkill(name: string, signal?: AbortSignal): Promise<string> {
    const key = name.trim().toLowerCase();
    if (!key) return '';
    // Loaded again: the model is told again which tools it has, in case that part of the conversation is gone
    if (this.armedSkills.has(key)) return this.packToolNotes.get(key) ?? '';
    this.armedSkills.add(key);
    const tools = await this.armPackTools(key);
    if (tools) this.packToolNotes.set(key, tools);
    const runner = this.hookRunner;
    if (!runner) return tools;
    const armed = runner.activateSkill(key);
    if (this.harness && armed.length) this.harness.skillHooksArmed(armed);
    return tools;
  }
  /**
   * The declared tools of the packs whose skill this session loaded. They come after every other tool: a name a
   * built-in tool, an MCP server or an extension has, now or once it connects, stays theirs.
   */
  private packTools: { pack: string; script: string; tool: Tool }[] = [];
  /** What the model was told of them, by skill, to tell it again when the skill is loaded again. */
  private packToolNotes = new Map<string, string>();
  /**
   * The skill is an installed pack's (its folder is right under the packs' root, as `skill_install` puts it): the
   * scripts the pack declares in `tools.json` become typed tools (#544). A pack whose files do not verify, or
   * whose declaration does not hold, adds none, and the model is told why.
   */
  private async armPackTools(key: string): Promise<string> {
    const skill = this.skills.find((item) => item.name.toLowerCase() === key);
    if (!skill || !this.harness) return '';
    let root: string;
    try {
      root = realpathSync(this.skillsPacksRoot());
    } catch {
      return '';
    }
    const folder = dirname(skill.path);
    if (dirname(folder) !== root) return '';
    const pack = basename(folder);
    let declared;
    try {
      declared = await readPackTools(root, pack);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return `The pack ${pack} declares tools, and none is offered: ${why}`;
    }
    if (!declared.length) return '';
    const taken = new Set(
      [
        ...this.allTools,
        ...this.harness.tools,
        ...(this.options.deferredTools ?? []),
      ].map((tool) => tool.name),
    );
    const added: string[] = [];
    const skipped: string[] = [];
    for (const declaration of declared) {
      const tool = packTool({
        root,
        pack,
        declaration,
        variables: () => this.runVariables(),
        secrets: () => this.runSecrets(),
        workspace: this.options.workspace,
        dataRoot: join(this.options.home, SKILL_DATA_FOLDER),
        ...(this.options.nodeExecutable
          ? { nodeExecutable: this.options.nodeExecutable }
          : {}),
        jobs: this.jobs,
        ...(this.sandbox.confinement
          ? { confinement: this.sandbox.confinement }
          : {}),
        jobOwner: (context) =>
          this.childJobOwners.get(context.sessionId) ?? {
            sessionId: context.sessionId,
            startedBy: 'model',
          },
      });
      if (taken.has(tool.name)) {
        skipped.push(tool.name);
        continue;
      }
      taken.add(tool.name);
      this.packTools.push({ pack, script: declaration.script, tool });
      added.push(`${tool.name} (${declaration.script})`);
    }
    if (added.length) {
      this.harness.tools = this.withIntegrationTools(
        this.coreTools.filter((tool) => tool.name !== 'wait_jobs'),
      );
      this.describeSubagents(this.harness.tools);
    }
    return [
      added.length
        ? `Tools the pack ${pack} declares, offered from the next request: ${added.join(', ')}. Each checks its input before the script starts; call it rather than skill_run for that script.`
        : '',
      skipped.length
        ? `Not offered, because a tool already has the name: ${skipped.join(', ')}.`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  /**
   * The conversation's SubagentStart hooks, before a subagent's first request: matched by the subagent's type, each
   * gets the conversation's session, the subagent's own as `agent_id`, its type and its task. What they say starts
   * the subagent's conversation, before its task.
   */
  private async subagentStartHooks(
    child: Harness,
    agent: { sessionId: string; id: string; type: string },
    description: string,
    signal: AbortSignal,
  ): Promise<void> {
    const runner = this.hookRunner;
    if (!runner?.has('SubagentStart')) return;
    // The subagent's own mode, as its calls are decided in
    const mode = child.hookMode();
    const batch = await runner.run({
      event: 'SubagentStart',
      sessionId: agent.sessionId,
      agent: { id: agent.id, type: agent.type },
      cwd: this.options.workspace,
      ...(mode ? { permissionMode: mode } : {}),
      matchValue: agent.type,
      fields: { description },
      secrets: this.runSecrets(),
      signal,
    });
    signal.throwIfAborted();
    child.hookContext(batch, 'SubagentStart');
  }
  /**
   * The conversation's SubagentStop hooks, when a subagent has answered: a block, or words for it, send it back to
   * work with them as its next instruction. Undefined when it may stop.
   */
  private async subagentStopHooks(
    child: Harness,
    agent: { sessionId: string; id: string; type: string },
    answer: string,
    active: boolean,
    signal: AbortSignal,
    /** The subagent's own hooks: its Stop hooks run here as SubagentStop. */
    extra?: HookDefinition[],
  ): Promise<string | undefined> {
    const runner = this.hookRunner;
    if (!runner?.has('SubagentStop', extra)) return undefined;
    // The subagent's own mode, as its calls are decided in
    const mode = child.hookMode();
    const batch = await runner.run({
      event: 'SubagentStop',
      sessionId: agent.sessionId,
      agent: { id: agent.id, type: agent.type },
      cwd: this.options.workspace,
      ...(mode ? { permissionMode: mode } : {}),
      matchValue: agent.type,
      fields: { stop_hook_active: active, last_assistant_message: answer },
      secrets: this.runSecrets(),
      ...(extra ? { extra } : {}),
      signal,
    });
    signal.throwIfAborted();
    child.hookContext({ ...batch, context: '' }, 'SubagentStop');
    if (batch.stop || (!batch.blocked && !batch.context)) return undefined;
    return batch.blocked
      ? `A hook blocked the end of this task: ${batch.reason || 'hook blocked stop'}${batch.context ? `\n${batch.context}` : ''}\nFix the problem and finish the task.`
      : `Stop hook feedback:\n${batch.context}`;
  }
  /** Read hooks again. /reload uses this so a changed file applies to the next call. */
  reloadHooks(): void {
    this.hookRunner?.close();
    this.hookRunner = undefined;
    if (this.harness) this.harness.options.hooks = this.ensureHooks();
  }
  /**
   * Connects one MCP server again, from the settings as they are now, and lists its tools again; the other servers
   * and the programs started for them stay as they are (#559). Between turns, as a reload is.
   */
  /**
   * Saves an MCP server entry in settings.json, replacing the one of the same name, and connects that server alone, for
   * an extension (#548). The entry keeps the id it had, so the desktop's list keeps its row. Refused, with nothing
   * saved, while a turn runs.
   */
  async saveMcpServer(
    name: string,
    entry:
      | Record<string, unknown>
      | ((settings: CircleSettings) => Record<string, unknown>),
  ): Promise<import('./extensions.js').McpServerState> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (this.busy)
      throw new Error(
        'a turn is running: nothing was saved; try again after it',
      );
    if (typeof name !== 'string' || !name.trim() || name === '__proto__')
      throw new ExtensionError(
        'an MCP server needs a name, and an entry with a url or a command',
      );
    saveSettingsChange(this.options.home, (settings) => {
      const resolved = typeof entry === 'function' ? entry(settings) : entry;
      if (
        !isRecord(resolved) ||
        (typeof resolved.url !== 'string' &&
          typeof resolved.command !== 'string')
      ) {
        throw new ExtensionError(
          'an MCP server needs a name, and an entry with a url or a command',
        );
      }
      settings.mcpServers = {
        ...settings.mcpServers,
        [name]: structuredClone(resolved),
      };
    });
    await this.reloadMcpServer(name);
    return this.mcpServerState(name);
  }
  /** Where an MCP server stands now, as an extension that saved it is told. */
  private mcpServerState(
    name: string,
  ): import('./extensions.js').McpServerState {
    const row = this.mcp.status.find((item) => item.name === name);
    return {
      name,
      state: row?.authorize
        ? 'signing-in'
        : row?.error
          ? 'failed'
          : 'connected',
      tools: row?.tools.length ?? 0,
      ...(row?.error && !row.authorize ? { error: row.error } : {}),
      ...(row?.authorize ? { signIn: row.authorize } : {}),
      ...(row?.authorize && row.code ? { code: row.code } : {}),
    };
  }
  /**
   * Changes the MCP servers in settings.json in one step, as `change` says (it gets the saved settings and may add,
   * replace or take out servers in `mcpServers`), and connects again each server it added or replaced and closes each it
   * took out, as saveMcpServer does for one; the others are left as they are. Where each server it added or replaced
   * stands is told. `change` is first asked on a copy, and when it changes no server nothing is saved and nothing is
   * connected again; so it may run twice, and looks at the settings it is given only. Refused, with nothing saved, while
   * a turn runs.
   */
  async changeMcpServers(
    change: (settings: CircleSettings) => void,
  ): Promise<import('./extensions.js').McpServerState[]> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (this.busy)
      throw new Error(
        'a turn is running: nothing was saved; try again after it',
      );
    // Nothing is saved, and nothing connected again, when it would change no server: `change` is asked once to see
    const current = loadSettings(this.options.home);
    const draft = structuredClone(current);
    change(draft);
    if (JSON.stringify(draft.mcpServers) === JSON.stringify(current.mcpServers))
      return [];
    let before: CircleSettings['mcpServers'] = {};
    let after: CircleSettings['mcpServers'] = {};
    saveSettingsChange(this.options.home, (settings) => {
      before = structuredClone(settings.mcpServers);
      change(settings);
      after = structuredClone(settings.mcpServers);
    });
    const states: import('./extensions.js').McpServerState[] = [];
    for (const name of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      if (JSON.stringify(before[name]) === JSON.stringify(after[name]))
        continue;
      const there = Object.hasOwn(after, name);
      // A server taken out that was never connected has nothing to close
      if (!there && !this.mcp.status.some((row) => row.name === name)) continue;
      await this.reloadMcpServer(name);
      if (there) states.push(this.mcpServerState(name));
    }
    return states;
  }
  /**
   * The servers this run reads: yours, yours for this project, and the project's `.mcp.json` in a trusted folder,
   * whose servers wait for your approval in a session that can ask. `waiting` are the rows of those not connected.
   */
  private mcpServers(settings = this.options.settings): {
    entries: McpEntry[];
    pending: McpEntry[];
    waiting: McpStatus[];
    trusted: boolean;
  } {
    const trusted = isFolderTrusted(settings, this.options.workspace);
    const found = mcpServersForRun({
      home: this.options.home,
      workspace: this.options.workspace,
      settings,
      trusted,
      interactive: this.mcpInteractive,
      ...this.projectGate(),
    });
    const row = (entry: McpEntry, approval: 'pending' | 'declined') => ({
      name: entry.name,
      connection: connectionText({
        command:
          typeof entry.config.command === 'string'
            ? entry.config.command
            : undefined,
        args: Array.isArray(entry.config.args)
          ? entry.config.args.map(String)
          : undefined,
        url:
          typeof entry.config.url === 'string' ? entry.config.url : undefined,
      }),
      tools: [],
      error: '',
      scope: 'project' as const,
      approval,
    });
    // A name a server of yours connects under is not shown again as waiting
    const used = new Set(found.entries.map((entry) => entry.name));
    return {
      entries: found.entries,
      pending: found.pending.filter((entry) => !used.has(entry.name)),
      waiting: [
        ...found.pending
          .filter((entry) => !used.has(entry.name))
          .map((entry) => row(entry, 'pending')),
        ...found.declined
          .filter((entry) => !used.has(entry.name))
          .map((entry) => row(entry, 'declined')),
      ],
      trusted,
    };
  }
  /** The names of the servers of your own, in your settings.json: for every project, and for each project alone. */
  private ownMcpServerNames(): string[] {
    let saved: CircleSettings;
    try {
      saved = loadSettings(this.options.home);
    } catch {
      return [];
    }
    return [
      ...new Set([
        ...Object.keys(saved.mcpServers),
        ...Object.values(saved.projects).flatMap((project) =>
          Object.keys(mcpServersOf(project.mcpServers)),
        ),
      ]),
    ];
  }
  /** Whether a server of the project's `.mcp.json` asks for the person's approval before it connects. */
  private get mcpInteractive(): boolean {
    return Boolean(this.options.question) && !this.options.headless;
  }
  /** What the host that keeps the member's yes for each entry of the project's `.mcp.json` says of them, for mcpServersForRun. */
  private projectGate(): { agreed?: (entry: McpEntry) => boolean } {
    const gate = this.options.projectServers;
    return gate ? { agreed: (entry) => gate.agreed(entry) } : {};
  }
  private askingForServers?: Promise<void>;
  /**
   * Asks, in the question panel, which servers of the project's `.mcp.json` this project may use, and connects those
   * approved. The answer is kept in settings.json for this project; closing the panel decides nothing.
   */
  private askForProjectServers(pending: McpEntry[], again = false): void {
    if (!pending.length || !this.options.question) return;
    if (this.askingForServers && !again) return;
    const signal = this.integrationLifetime.signal;
    const asked = (async () => {
      // All a server would run or send, as the file writes it, and where its references would be filled in from
      const described = mcpjsonServersText(
        pending,
        process.env,
        this.savedSecrets(),
      );
      const reply = await this.options.question!(
        {
          questions: [
            {
              question: `This project's .mcp.json adds MCP servers. A server you approve is started or reached with your rights, and its tools are offered to the model. As the file writes them:\n${described}\nWhich may this project use?`,
              header: '.mcp.json',
              options: pending.map((entry) => ({
                label: entry.name,
                description: `use ${entry.name} in this project`,
              })),
              multiple: true,
              custom: false,
            },
          ],
        },
        signal,
      );
      let answers: unknown;
      try {
        answers = JSON.parse(reply);
      } catch {
        return;
      }
      const values = Array.isArray(answers)
        ? answers
        : isRecord(answers) && Array.isArray(answers.answers)
          ? answers.answers
          : undefined;
      // Closed, or left without an answer: nothing is decided, and /mcp reconnect asks again. Choosing none is an
      // answer, an empty list.
      const first = values?.[0];
      if (first === undefined || first === null || first === '') return;
      const chosen = new Set(
        (Array.isArray(first) ? first : [first]).map(String),
      );
      const approved = pending
        .filter((entry) => chosen.has(entry.name))
        .map((entry) => entry.name);
      const declined = pending
        .filter((entry) => !chosen.has(entry.name))
        .map((entry) => entry.name);
      saveSettingsChange(this.options.home, (settings) =>
        recordMcpjsonChoice(
          settings,
          this.options.workspace,
          approved,
          declined,
        ),
      );
      if (signal.aborted || this.closing) return;
      const settings = this.options.settings;
      recordMcpjsonChoice(settings, this.options.workspace, approved, declined);
      for (const name of [...approved, ...declined]) {
        const servers = this.mcpServers(settings);
        await this.mcp.reloadServer(name, servers.entries, {
          waiting: servers.waiting,
          trusted: servers.trusted,
        });
      }
      this.toolsStale = true;
      this.scheduleToolRefresh();
    })()
      .catch(() => {})
      .finally(() => {
        if (this.askingForServers === asked) this.askingForServers = undefined;
      });
    this.askingForServers = asked;
  }
  /**
   * The hooks of a server's question: Elicitation, before anyone is asked, which may answer it; ElicitationResult,
   * after the person answered, which may change or block that answer. Their matcher is the server's name.
   */
  private async elicitationHooks(
    event: 'Elicitation' | 'ElicitationResult',
    request: import('./mcp_loader.js').ElicitationRequest,
    answer: import('./hooks.js').ElicitationAnswer | undefined,
    signal: AbortSignal,
  ): Promise<import('./hooks.js').ElicitationAnswer | undefined> {
    const runner = this.ensureHooks();
    if (!runner.has(event)) return undefined;
    const batch = await runner.run({
      event,
      sessionId: this.session.id,
      cwd: this.options.workspace,
      matchValue: request.server,
      fields: {
        mcp_server_name: request.server,
        ...(event === 'Elicitation'
          ? { message: request.message }
          : { action: answer!.action }),
        mode: request.mode,
        ...(event === 'Elicitation' && request.url !== undefined
          ? { url: request.url }
          : {}),
        ...(request.elicitationId !== undefined
          ? { elicitation_id: request.elicitationId }
          : {}),
        ...(event === 'Elicitation' && request.requestedSchema !== undefined
          ? { requested_schema: request.requestedSchema }
          : {}),
        ...(event === 'ElicitationResult' && answer?.content !== undefined
          ? { content: answer.content }
          : {}),
      },
      secrets: this.runSecrets(),
      signal,
    });
    this.harness?.hookContext({ ...batch, context: '' }, event);
    return batch.elicitation;
  }
  /**
   * Connects again every server that failed or waits for a sign-in, as `/mcp reconnect all` does; the servers that
   * are connected, turned off or wait for approval are left as they are. Returns the names it tried, without those that
   * another command took over from it or disconnected; nothing when there was none to try.
   */
  async reconnectMcpServers(): Promise<string[] | undefined> {
    const failed = this.mcp.status
      .filter(
        (row) =>
          row.error &&
          row.error !== 'disabled' &&
          row.approval === undefined &&
          !row.disconnected,
      )
      .map((row) => row.name);
    const row = (name: string) =>
      this.mcp.status.find((item) => item.name === name);
    const tried: string[] = [];
    for (const name of failed)
      if (
        // One that was taken out of the settings goes with the server it signs in as
        !row(name) ||
        (!row(name)!.disconnected && (await this.reloadMcpServer(name)))
      )
        tried.push(name);
    return failed.length
      ? tried.filter((name) => !row(name)?.disconnected)
      : undefined;
  }
  /** Disconnects a server until it is reconnected; its entry stays. Returns the names of what it disconnected. */
  async disconnectMcpServer(name: string): Promise<string[]> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (this.busy) throw new Error('disconnect after the current turn');
    await this.integrationsReady;
    return this.mcp.disconnectServer(name);
  }
  /** Connects one server again. The answer is false when something else was asked for it meanwhile. */
  async reloadMcpServer(name: string): Promise<boolean> {
    return this.applyMcpServerReload(name);
  }
  async reauthorizeMcpServer(name: string, scope?: string): Promise<void> {
    await this.applyMcpServerReload(name, { scope });
  }
  private async applyMcpServerReload(
    name: string,
    reauthorize?: { scope?: string },
  ): Promise<boolean> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (this.busy) throw new Error('reload after the current turn');
    // Only the servers are read again: the rest of the settings is /reload's, with what depends on it
    const settings = settingsForRun(
      this.options.home,
      this.options.workspace,
      this.options.modelOverride,
    ).settings;
    await this.integrationsReady;
    const servers = this.mcpServers(settings);
    // A server of the project's .mcp.json that waits, or was declined, is asked about again
    const waiting = servers.waiting.find((row) => row.name === name);
    if (waiting) {
      const entry = mcpServersForRun({
        home: this.options.home,
        workspace: this.options.workspace,
        settings,
        trusted: servers.trusted,
        interactive: true,
        ...this.projectGate(),
      }).pending.find((item) => item.name === name);
      if (entry && this.mcpInteractive) {
        this.askForProjectServers([entry], true);
        return true;
      }
    }
    const reloadOptions = {
      waiting: servers.waiting,
      trusted: servers.trusted,
    };
    let lasted = true;
    if (reauthorize)
      await this.mcp.reauthorizeServer(name, servers.entries, {
        ...reloadOptions,
        ...(reauthorize.scope ? { scope: reauthorize.scope } : {}),
      });
    else
      lasted = await this.mcp.reloadServer(
        name,
        servers.entries,
        reloadOptions,
      );
    this.options.settings.mcpServers = settings.mcpServers;
    this.options.settings.projects = settings.projects;
    // The server's local tools were queued in the background when it connected again (onServerTools)
    this.harness.tools = this.withIntegrationTools(
      this.coreTools.filter((tool) => tool.name !== 'wait_jobs'),
    );
    this.describeSubagents(this.harness.tools);
    this.refreshSystemPrompt();
    return lasted;
  }
  private activeVersionRequirement?: CircleVersionRequirement;
  private promptedRequiredVersion?: string;
  get clientVersion(): string {
    return this.options.clientVersion ?? VERSION;
  }
  get versionRequirement(): CircleVersionRequirement | undefined {
    return this.activeVersionRequirement;
  }
  async checkClientVersionRequirement(
    requirement: CircleVersionRequirement | undefined,
    { force = false }: { force?: boolean } = {},
  ): Promise<void> {
    if (!requirement || this.closing) return;
    if (
      !force &&
      this.promptedRequiredVersion &&
      compareVersions(
        requirement.requiredVersion,
        this.promptedRequiredVersion,
      ) <= 0
    )
      return;
    this.activeVersionRequirement = requirement;
    this.promptedRequiredVersion = requirement.requiredVersion;
    this.bus.emit('info', {
      payload: {
        version_requirement: requirement,
        mode: this.mode,
      },
    });
    await this.options.onVersionRequirement?.(requirement, this.mode);
  }
  async reloadIntegrations(): Promise<void> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (this.busy) throw new Error('reload after the current turn');
    this.options.settings = settingsForRun(
      this.options.home,
      this.options.workspace,
      this.options.modelOverride,
    ).settings;
    this.policy.setAllowedCommands(this.options.settings.allowed_commands);
    this.syncAutoMemory();
    this.reloadHooks();
    this.integrationsReady = undefined;
    this.sessionMemory = undefined;
    this.memorySession = undefined;
    await this.knowledge.close();
    await this.initialize();
  }
  /**
   * Where the model's commands put output it reads back, when its file reads are limited to
   * the workspace and Circle's own folders (the desktop's file backend): this run's folder in
   * the data folder, made here. Elsewhere read_file reads /tmp and there is none.
   */
  commandOutputFolder(): string | undefined {
    if (!this.options.fileMutations) return undefined;
    try {
      mkdirSync(this.jobs.scratchFolder, { recursive: true, mode: 0o700 });
      return this.jobs.scratchFolder;
    } catch {
      return undefined;
    }
  }
  /** This conversation's plan file: the path the model writes, and where it is kept. */
  get planFile(): { file: string; path: string } {
    const file = planFile(this.session.id);
    let path = this.planPaths.get(file);
    if (!path)
      this.planPaths.set(file, (path = this.sandbox.resolvePath(file)));
    return { file, path };
  }
  private planPaths = new Map<string, string>();
  private planRead?: {
    path: string;
    mtime: number;
    size: number;
    text: string;
  };
  /** The plan as last written, read again only when the file changed. */
  plan(): { file: string; text: string; updatedAt: string } | undefined {
    const { file, path } = this.planFile;
    try {
      const stat = statSync(path);
      if (
        this.planRead?.path !== path ||
        this.planRead.mtime !== stat.mtimeMs ||
        this.planRead.size !== stat.size
      )
        this.planRead = {
          path,
          mtime: stat.mtimeMs,
          size: stat.size,
          text: readFileSync(path, 'utf8'),
        };
      return {
        file,
        text: this.planRead.text,
        updatedAt: stat.mtime.toISOString(),
      };
    } catch {
      return undefined;
    }
  }
  // A fork or a clone has a new id, so its history names the plan of the conversation it
  // came from. It starts with a copy of that plan, which it then keeps as its own.
  private adoptPlan(messages: Message[]): void {
    try {
      const own = this.planFile.path;
      if (existsSync(own)) return;
      for (const message of [...messages].reverse())
        for (const call of message.tool_calls ?? []) {
          if (call.name !== 'write_file' && call.name !== 'edit_file') continue;
          const source = planSession(
            String(call.args.file_path || call.args.path || ''),
          );
          if (!source || source === this.session.id) continue;
          const from = this.sandbox.resolvePath(planFile(source));
          if (!existsSync(from)) continue;
          mkdirSync(dirname(own), { recursive: true });
          copyFileSync(from, own);
          return;
        }
    } catch {
      /* The conversation goes on without the plan it came from. */
    }
  }
  setPlanMode(enabled: boolean): void {
    if (this.viewOnly) throw new Error(occupiedSessionMessage(this.session.id));
    if (this.harness.planMode === enabled) return;
    this.harness.planMode = enabled;
    // /plan between turns builds the system prompt again at once; plan_enter and plan_exit
    // run mid-turn.
    if (!this.busy) this.refreshSystemPrompt();
    this.store.append(this.session.id, [
      {
        id: randomUUID(),
        role: 'user',
        internal: 'mode-boundary',
        content: enabled
          ? `[Circle system] Plan mode is now ON. Do not change the workspace or run shell commands. Research, write the plan to ${this.planFile.file}, and call plan_exit when it is ready.`
          : '[Circle system] Plan mode is now OFF. Previous plan-mode constraints no longer apply. Implement changes subject to normal approval.',
      },
    ]);
  }
  get mode(): SessionMode {
    return this.harness.planMode ? 'plan' : this.policy.mode(this.session.id);
  }
  // Plan leaves the approval mode at manual, so leaving plan asks again.
  setMode(mode: SessionMode): void {
    this.setPlanMode(mode === 'plan');
    this.policy.setMode(this.session.id, mode === 'plan' ? 'manual' : mode);
  }
  // A saved default_mode starts each session. A plan mode restored from the
  // transcript wins over it, and --yolo, applied after construction, wins
  // over both.
  private applyDefaultMode(): void {
    const wanted = this.options.settings.default_mode;
    if (!wanted || this.harness.planMode || this.mode === wanted) return;
    this.setMode(wanted);
  }
  get usesGatewayModel(): boolean {
    return this.baseModel instanceof GatewayModel;
  }
  private resolvePausedTurn(): ModelPauseState | undefined {
    const cached = this.pausedTurns.get(this.session.id);
    if (cached) return cached;
    if (this.closing || this.deleting) return undefined;
    try {
      const persisted = this.store.pausedTurn(this.session.id);
      if (persisted) this.pausedTurns.set(this.session.id, persisted);
      return persisted;
    } catch {
      return undefined;
    }
  }
  get pausedTurn(): ModelPauseState | undefined {
    const pause = this.resolvePausedTurn();
    return canAutoResumePausedTurn(this.store, pause, this.session.id, {
      viewOnly: this.viewOnly,
      closing: this.closing,
    })
      ? pause
      : undefined;
  }
  /** The turn that was cut short is one nobody goes on with: a loop's, or the goal's own. */
  private get interruptedAutomation(): boolean {
    const input = this.harness.messages.findLast(
      (m) =>
        m.role === 'user' &&
        (!m.internal || m.internal === 'goal' || m.internal === 'loop'),
    );
    return (
      input?.internal === 'goal' ||
      input?.internal === 'loop' ||
      // Also when the goal's turn had read a message of the person
      this.automation?.cutShort === true
    );
  }
  canResumePausedTurn(): boolean {
    if (this.usesGatewayModel && !isReady(this.options.settings)) return false;
    return (
      canAutoResumePausedTurn(
        this.store,
        this.resolvePausedTurn(),
        this.session.id,
        {
          viewOnly: this.viewOnly,
          busy: this.busy,
          closing: this.closing,
        },
      ) && !this.interruptedAutomation
    );
  }
  clearPausedTurn(sessionId = this.session.id): void {
    this.pausedTurns.delete(sessionId);
    this.store.clearPausedTurn(sessionId);
  }
  /** Nothing takes up the turn that a model failure ended. */
  private forgetFailedTurn(): void {
    this.clearPausedTurn();
    this.store.clearNetworkInterrupted(this.session.id);
  }
  /** A turn that was cut short goes with the goal it was for, also one that ended with Circle. */
  private forgetCutTurn(): void {
    this.forgetFailedTurn();
    this.store.claimInterruptedContinue(this.session.id);
  }
  async resumePausedTurn(): Promise<{ answer: string; usage: Usage }> {
    this.requireIdleSession();
    if (!this.canResumePausedTurn())
      throw new Error('no paused turn to resume');
    // The turn's start clears the pause: refused before that, as when the connection changed elsewhere, it stays kept
    return await this.harness.run();
  }
  canContinueInterruptedTurn(): boolean {
    return (
      !this.closing &&
      !this.deleting &&
      !this.busy &&
      !this.viewOnly &&
      (!this.usesGatewayModel || isReady(this.options.settings)) &&
      this.store.canContinueInterrupted(this.session.id) &&
      !this.interruptedAutomation
    );
  }
  async continueInterruptedTurn(): Promise<{ answer: string; usage: Usage }> {
    this.requireIdleSession();
    if (
      !this.canContinueInterruptedTurn() ||
      !this.store.claimInterruptedContinue(this.session.id)
    )
      throw new Error('no interrupted turn to continue');
    this.forgetFailedTurn();
    return await this.harness.run();
  }
  canContinueNetworkInterruptedTurn(): boolean {
    return (
      !this.closing &&
      !this.deleting &&
      !this.busy &&
      !this.viewOnly &&
      (!this.usesGatewayModel || isReady(this.options.settings)) &&
      this.store.canContinueNetworkInterrupted(this.session.id) &&
      !this.interruptedAutomation
    );
  }
  async continueNetworkInterruptedTurn(): Promise<{
    answer: string;
    usage: Usage;
  }> {
    this.requireIdleSession();
    if (!this.canContinueNetworkInterruptedTurn())
      throw new Error('no network-interrupted turn to continue');
    // Kept until the turn starts, as a paused one is; a stop before that clears it
    return await this.harness.run();
  }
  /**
   * Refuse a model that the connection's service does not list, where its list alone says how a
   * model is asked (OpenCode). The list is read again before that. Another connection takes any id.
   */
  async requireListedModel(model: string): Promise<void> {
    const { settings } = this.options;
    if (settings.auth.protocol !== OPENCODE_PROTOCOL) return;
    await this.catalog.openCode.find(
      settings.auth.base_url,
      model.trim(),
      await connectionKey(settings, this.options.home),
    );
  }
  setModel(model: string): void {
    if (this.busy) throw new Error('a turn is running');
    if (!model.trim()) throw new Error('model ID is required');
    const before = this.baseModel;
    const effort =
      before instanceof GatewayModel ? before.effort : this.thinkingLevel;
    const nextModel = this.gatewayModel(this.options.settings, model);
    // A depth that nobody chose is the one the model before started at: this one has its own.
    if (
      !(before instanceof GatewayModel) ||
      this.options.settings.default_thinking ||
      effort !== before.startEffort()
    )
      nextModel.effort = effort;
    this.baseModel = nextModel;
    this.harness.model = this.modelWithSearch(this.baseModel);
    // Another model has another prompt, so nothing of the old one is in a cache: the files are read again with it
    this.instructions = undefined;
    this.refreshSystemPrompt();
    this.instructionHooks();
  }
  /** An explicit login/logout replaces every cached client, including future sessions. */
  refreshConnection(settings: CircleSettings): void {
    this.requireIdleSession();
    const nextSettings = structuredClone(settings);
    const ready = isReady(nextSettings);
    const nextModel: ChatModel = ready
      ? this.gatewayModel(nextSettings, undefined, true)
      : {
          model: 'not connected',
          async complete(): Promise<never> {
            throw new Error('connect an API URL, key and model first');
          },
        };
    // A depth chosen for this conversation or saved survives a reconnect. An implicit default belongs to its protocol.
    if (
      nextModel instanceof GatewayModel &&
      (this.options.settings.default_thinking ||
        (this.baseModel instanceof GatewayModel &&
          this.baseModel.settings.auth.protocol ===
            nextSettings.auth.protocol &&
          this.baseModel.effort !== this.baseModel.startEffort()))
    )
      nextModel.effort =
        this.baseModel instanceof GatewayModel
          ? this.baseModel.effort
          : this.options.settings.default_thinking;
    this.options.settings = nextSettings;
    this.options.modelOverride = undefined;
    this.options.model = ready ? undefined : nextModel;
    this.baseModel = nextModel;
    this.harness.model = this.modelWithSearch(nextModel);
    if (!ready) this.authFingerprint = this.savedConnectionFingerprint();
    this.refreshSystemPrompt();
  }
  private savedConnectionFingerprint(): string {
    return withConnectionLock(this.options.home, () => {
      const saved = loadSettings(this.options.home);
      // The default model can change while each session keeps its selected model.
      const { protocol, base_url, api_key_ref } = saved.auth;
      return createHash('sha256')
        .update(
          JSON.stringify({
            initialized: saved.initialized,
            auth: { protocol, base_url, api_key_ref },
            credentials: Object.entries(
              loadCredentials(this.options.home),
            ).sort(([a], [b]) => a.localeCompare(b)),
          }),
        )
        .digest('hex');
    });
  }
  private requireCurrentConnection(): void {
    // Scripted/injected models have no saved credentials or network client to invalidate.
    if (!(this.baseModel instanceof GatewayModel)) return;
    if (this.authFingerprint !== this.savedConnectionFingerprint())
      throw new Error(CONNECTION_CHANGED);
  }
  private requireTurnConnection(): void {
    // The harness reports the failure once. Emitting here as well printed it twice.
    this.requireCurrentConnection();
  }
  private gatewayModel(
    settings: CircleSettings,
    model?: string,
    explicit = false,
  ): GatewayModel {
    return withConnectionLock(this.options.home, () => {
      if (!explicit) this.requireCurrentConnection();
      if (isReady(settings) && !isSavedConnection(settings, this.options.home))
        throw new Error(CONNECTION_CHANGED);
      const fingerprint = this.savedConnectionFingerprint();
      const gateway = new GatewayModel(
        settings,
        this.options.home,
        model,
        {},
        this.catalog,
      );
      if (fingerprint !== this.savedConnectionFingerprint())
        throw new Error(CONNECTION_CHANGED);
      this.authFingerprint = fingerprint;
      return gateway;
    });
  }
  get thinkingLevels(): readonly string[] {
    return this.baseModel instanceof GatewayModel
      ? (this.baseModel.modelFacts.effortLevels ?? EFFORT_LEVELS)
      : EFFORT_LEVELS;
  }
  get thinkingLevel(): string {
    return this.baseModel instanceof GatewayModel
      ? this.baseModel.effectiveEffort
      : this.options.settings.default_thinking;
  }
  setThinkingLevel(level: string): void {
    if (this.busy) throw new Error('a turn is running');
    if (!(EFFORT_LEVELS as readonly string[]).includes(level))
      throw new Error('unknown thinking depth');
    if (this.baseModel instanceof GatewayModel) this.baseModel.effort = level;
    this.options.settings.default_thinking = level;
    this.refreshSystemPrompt();
  }
  /**
   * A chosen depth, or `default` when the user has not chosen one. `default` clears
   * the saved preference and sends the protocol's usual effort (Anthropic `medium`).
   * A request already built keeps the depth it read. The next request uses this choice.
   */
  applyThinkingChoice(level: string): void {
    const clearing = level === 'default' || level === '';
    if (!clearing && !(EFFORT_LEVELS as readonly string[]).includes(level))
      throw new Error('unknown thinking depth');
    if (this.baseModel instanceof GatewayModel)
      this.baseModel.effort = clearing ? this.baseModel.startEffort() : level;
    this.options.settings.default_thinking = clearing ? '' : level;
    if (!this.busy) this.refreshSystemPrompt();
  }
  // The totals while the store has not changed: a repaint asks for them on every frame.
  // Keyed by both ids: a new or switched session sets them a few statements apart, and a
  // deferred new session writes nothing.
  private statsMemo?: { key: string; value: RuntimeStats };
  // What the session and each subagent add, kept until that session is written here or
  // another connection commits, so a write by one of seventy subagents reads that one again,
  // not all of them. Only the sessions the last count reached are kept. The sums are made
  // again from these in the same order, so they match a fresh read exactly.
  private statsInputs = new Map<string, SessionStats>();
  stats(): RuntimeStats {
    // The stamps come before the data, so a write that lands in between moves them again.
    const key = `${this.session.id}\0${this.harness.sessionId}\0${this.store.changeVersion()}`;
    if (this.statsMemo?.key === key)
      return structuredClone(this.statsMemo.value);
    const database = this.store.databaseVersion();
    const fresh = new Map<string, SessionStats>();
    const receipts = (id: string) => {
      const { compactions } = this.store;
      // Most sessions were never compacted: their history is not walked to find that out
      if (!compactions.operations(id).length) return [];
      return compactions
        .operations(id, this.store.ancestorIds(id))
        .flatMap((operation) =>
          compactions.attempts(operation.snapshot.operationId),
        );
    };
    const summaryCalls = (state: ContextState) =>
      state.compactionCalls ??
      (state.summary?.usage
        ? [{ usage: state.summary.usage, cost: state.summary.response?.cost }]
        : []);
    const inputs = (id: string): SessionStats => {
      const stamp = this.store.sessionStamp(id, database);
      const known = fresh.get(id) ?? this.statsInputs.get(id);
      if (known?.stamp === stamp) {
        fresh.set(id, known);
        return known;
      }
      const read: SessionStats = {
        stamp,
        exists: Boolean(this.store.get(id)),
        receipts: [],
        messages: [],
        calls: [],
      };
      if (read.exists) {
        const state = this.store.contextState(id);
        read.children = state.subagentSessionIds;
        read.calls = [...summaryCalls(state), ...this.store.calls(id)];
        read.receipts = receipts(id);
        read.messages = this.store.messages(id);
      }
      fresh.set(id, read);
      return read;
    };
    const messages = this.harness.messages;
    const usage = emptyUsage();
    let estimatedIn = 0;
    let estimatedOut = 0;
    let unreportedIn = 0;
    const countEstimate = (message: {
      interrupted?: boolean;
      cache_reported?: boolean;
      usage?: import('./types.js').Usage;
    }): void => {
      if (!message.usage) return;
      if (message.interrupted) {
        estimatedIn += message.usage.input_tokens;
        estimatedOut += message.usage.output_tokens;
        return;
      }
      if (message.cache_reported === false)
        unreportedIn += message.usage.input_tokens;
    };
    for (const message of messages)
      if (message.usage) {
        addUsage(usage, message.usage);
        countEstimate(message);
      }
    const costs = messageCosts(messages);
    const compactions = new UsageCostTotals();
    const root = inputs(this.session.id);
    const addCompactionReceipts = (
      calls: { usage?: Usage; cacheReported?: boolean; cost?: unknown }[],
    ) => {
      for (const call of calls) {
        if (call.usage) {
          addUsage(usage, call.usage);
          if (!(call.cacheReported ?? call.usage.cache_read_tokens > 0))
            unreportedIn += call.usage.input_tokens;
        }
        compactions.add(call.cost);
      }
    };
    addCompactionReceipts(root.receipts);
    // Every layer of subagents: each lists those it started
    const subagents: string[] = [];
    const descend = (ids: string[] = []): void => {
      for (const id of ids)
        if (!subagents.includes(id) && inputs(id).exists) {
          subagents.push(id);
          descend(inputs(id).children);
        }
    };
    descend(root.children);
    for (const id of subagents) {
      const child = inputs(id);
      addCompactionReceipts(child.receipts);
      for (const message of child.messages)
        if (message.usage) {
          addUsage(usage, message.usage);
          countEstimate(message);
          if (message.model_calls?.length)
            for (const call of message.model_calls) compactions.add(call.cost);
          else compactions.add(message.cost, message.interrupted === true);
        }
      addCompactionReceipts(child.calls);
    }
    addCompactionReceipts(root.calls);
    const summary = compactions.snapshot();
    for (const [currency, amount] of Object.entries(summary.amounts))
      costs.amounts[currency] = (costs.amounts[currency] ?? 0) + amount;
    costs.calls += summary.calls;
    costs.unpriced_calls += summary.unpriced_calls;
    if (summary.estimated_amounts) {
      costs.estimated_amounts ??= {};
      for (const [currency, amount] of Object.entries(
        summary.estimated_amounts,
      ))
        costs.estimated_amounts[currency] =
          (costs.estimated_amounts[currency] ?? 0) + amount;
    }
    if (estimatedIn || estimatedOut) {
      usage.estimated_input_tokens = estimatedIn;
      usage.estimated_output_tokens = estimatedOut;
    }
    if (unreportedIn) usage.cache_unreported_input = unreportedIn;
    const result: RuntimeStats = {
      messages: messages.length,
      toolCalls: messages.reduce(
        (sum, message) => sum + (message.tool_calls?.length || 0),
        0,
      ),
      usage,
      costs,
    };
    // Only a run that finished: one that threw leaves nothing behind. What it no longer
    // reached (a deleted subagent, the subagents of a session switched away from) goes.
    this.statsInputs = fresh;
    this.statsMemo = { key, value: structuredClone(result) };
    return result;
  }
  async compact(hint = '', signal?: AbortSignal): Promise<string> {
    if (this.ownershipError) throw this.ownershipError;
    if (this.viewOnly) throw new Error(occupiedSessionMessage(this.session.id));
    if (!signal) this.requireCurrentConnection();
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (signal)
      return this.context.compact(
        this.session.id,
        this.harness.model,
        signal,
        hint,
        { ...this.harness.requestFrame(), hookTrigger: 'auto' },
      );
    if (this.activeCompaction || this.harness.busy)
      throw new Error('a turn is running');
    this.compactionController = new AbortController();
    this.activeCompaction = this.context.compact(
      this.session.id,
      this.harness.model,
      this.compactionController.signal,
      hint,
      this.harness.requestFrame(),
    );
    let completed = false;
    try {
      const result = await this.activeCompaction;
      completed = true;
      return result;
    } finally {
      this.activeCompaction = undefined;
      this.compactionController = undefined;
      this.automation?.wake();
      this.releaseIfAway();
      if (completed)
        void this.runPendingInputs()?.catch(() => {
          /* Harness emits the turn outcome. */
        });
    }
  }
  get compaction(): import('./compaction.js').CompactionSnapshot | undefined {
    return this.context.compactor.snapshot(this.session.id);
  }
  compactionHistory(): import('./compaction.js').CompactionSnapshot[] {
    return this.context.compactor.records(this.session.id);
  }
  private contextMeterCache?: { key: string; input: number };
  /** A receipt predating compaction cannot describe its replacement context. */
  contextMeter(): { input?: number; window?: number; estimated: boolean } {
    const model = this.harness.model;
    const facts =
      model.modelFacts ??
      this.catalog.facts(
        model.model,
        this.options.settings,
        model.contextWindow,
      );
    const limits = resolveBudget(model);
    const window = facts.windowKnown ? limits.window : undefined;
    const last = this.harness.messages.findLast(
      (m) => m.role === 'assistant' && m.usage,
    );
    const state = this.store.contextState(this.session.id);
    const operation = state.compactionOperationId
      ? this.store.compactions
          .operations(this.session.id)
          .find((o) => o.snapshot.operationId === state.compactionOperationId)
          ?.snapshot
      : undefined;
    const checkpoint =
      last &&
      this.store.tree(this.session.id).findLast((c) => c.message === last);
    const oldReceipt =
      !!state.summary &&
      (!operation ||
        !checkpoint ||
        this.store
          .ancestorIds(this.session.id, operation.branchHead)
          .has(checkpoint.id));
    const differentModel =
      !!last?.request_model && last.request_model !== model.model;
    const differentConnection =
      !!last?.request_budget &&
      last.request_budget.identity !== limits.identity;
    if (last?.usage && !oldReceipt && !differentModel && !differentConnection)
      return { input: last.usage.input_tokens, window, estimated: false };
    if (!state.summary && !differentModel && !differentConnection)
      return { window, estimated: false };
    const key = contentHash({
      head: this.store.get(this.session.id)?.head,
      state,
      limits,
      factor: model.inputEstimateFactor,
      system: this.harness.system,
      tools: this.harness.tools.map(
        ({ run: _run, approvalFacts: _facts, ...tool }) => tool,
      ),
    });
    if (this.contextMeterCache?.key !== key)
      this.contextMeterCache = {
        key,
        input: requestBudget(model, {
          system: this.harness.system,
          tools: this.harness.tools,
          messages: this.context.project(this.session.id),
        }).input,
      };
    return { input: this.contextMeterCache.input, window, estimated: true };
  }
  /** Another terminal owns this session. History is readable; nothing may write. */
  get viewOnly(): boolean {
    return this.options.inspect === true;
  }
  /** A turn, a job or a queued message still belongs to this terminal. */
  private retainsLease(): boolean {
    if (this.busy || this.closing || this.automation?.live) return true;
    if (this.jobs.list().some((job) => job.status === 'running')) return true;
    const queued = this.harness.queuedMessages;
    return queued.steering.length > 0 || queued.followUp.length > 0;
  }
  /**
   * Drop the lease when the session leaves the screen. A turn, a job or a queue
   * keeps it until that work finishes, then the lock goes.
   */
  yieldLease(): void {
    if (this.viewOnly) return;
    this.away = true;
    this.releaseIfAway();
  }
  private releaseIfAway(): void {
    if (!this.away || this.viewOnly || this.retainsLease()) return;
    this.store.releaseSession(this.session.id);
    // The next owner can replace the saved goal while this session is off screen: it is read
    // again when this one comes back.
    this.automationNow?.disarm();
    this.automationNow = undefined;
  }
  /**
   * Take the lease back after a switch. False when another Circle holds it:
   * this runtime stays view-only until a later call succeeds.
   */
  resumeLease(): boolean {
    if (this.closing || this.ownershipError) return false;
    this.away = false;
    const wasInspect = this.viewOnly;
    try {
      this.store.claimSession(
        this.session.id,
        (error) => this.ownershipLost(error),
        { wait: false },
      );
    } catch (error) {
      if (!(error instanceof SessionOccupiedError)) throw error;
      this.options.inspect = true;
      this.harness.options.inspect = true;
      return false;
    }
    this.options.inspect = false;
    this.harness.options.inspect = false;
    if (wasInspect) this.store.repairInterrupted(this.session.id);
    return true;
  }
  /**
   * The goal and the loops of the open conversation. None where this process may not write to
   * it; one that closes keeps what it has, to count what its last turn cost.
   */
  private get automation(): SessionAutomation | undefined {
    // Off screen with nothing to do, another Circle may own the goal by now
    return this.away && !this.busy ? this.automationNow : this.openAutomation();
  }
  private openAutomation(): SessionAutomation | undefined {
    if (
      this.automationNow ||
      this.closing ||
      this.viewOnly ||
      this.ownershipError
    )
      return this.automationNow;
    const sessionId = this.session.id;
    return (this.automationNow = new SessionAutomation({
      sessionId,
      store: this.store,
      model: () => this.harness.model.model,
      context: () => this.store.projectedMessages(sessionId),
      ask: async (question) => {
        this.requireTurnConnection();
        return this.harness.ask(question);
      },
      writable: () => !this.closing && !this.viewOnly && !this.ownershipError,
      messageWaits: () => this.harness.pendingMessageCount > 0,
      busy: () => this.busy,
      // As everywhere, a command the person left running is not work the model waits for
      jobs: () =>
        this.jobs
          .list(sessionId)
          .filter((job) => job.status === 'running' && job.startedBy !== 'user')
          .map((job) => this.jobs.redact(jobLine(job), sessionId)),
      jobNames: () =>
        this.jobs
          .list(sessionId)
          .filter((job) => job.status === 'running' && job.startedBy !== 'user')
          .map((job) =>
            this.jobs
              .redact(`${job.id} ${job.title}`, sessionId)
              .replace(/\s+/g, ' ')
              .trim(),
          ),
      noticeWaits: () => this.jobs.hasNotices(sessionId, true),
      sendWaiting: () => this.runPendingInputs(),
      // Nobody asked for this turn now: it is not spent on a folder that is gone. A loop
      // stops and a goal pauses, and both say why.
      run: async ({ prompt, ...turn }) => {
        requireFolder(this.options.workspace);
        // They go where the files that the goal's text names go: with the turn that gives it
        const given =
          prompt && turn.source === 'goal' && turn.mentions
            ? this.goalFiles
            : undefined;
        return given && given.goal === this.automationView().goal?.id
          ? this.harness.run(prompt + given.files, prompt, given.media, turn)
          : this.harness.run(prompt, undefined, undefined, turn);
      },
      stopTurn: () =>
        void this.harness
          .cancel({ keepQueue: true })
          .then(() => this.runPendingInputs())
          .catch(() => {
            /* The event bus shows how the turn ended. */
          }),
      notice: (message) =>
        this.bus.emit('info', { payload: { automation_notice: message } }),
      redact: (text) => this.jobs.redact(text, sessionId),
      changed: () =>
        this.bus.emit('info', { payload: { automation_changed: true } }),
      summary: (text) => this.harness.summary(text),
      idle: () => this.releaseIfAway(),
    }));
  }
  /** What the turns of the conversation and its subagents did, for the goal they work for. */
  private tellAutomation(event: CircleEvent): void {
    const automation = this.automation;
    if (!automation) return;
    const worker =
      typeof event.tags.subagent === 'string' ? event.tags.subagent : undefined;
    const { payload } = event;
    if (event.kind === 'compaction') {
      const attempt = (payload as unknown as CompactionEvent).attempt;
      if (!attempt?.usage || attempt.status === 'running') return;
      if (this.countedAttempts.has(attempt.id)) return;
      this.countedAttempts.add(attempt.id);
      automation.account(attempt.usage, worker);
      return;
    }
    if (event.usage && ['llm_end', 'tool_result'].includes(event.kind)) {
      const usage = event.usage as unknown as Usage;
      // Of a request that was stopped only what it had written is known, not what a cache gave
      const stopped = (payload.message as Message | undefined)?.interrupted;
      automation.account(
        stopped ? { ...usage, input_tokens: 0 } : usage,
        worker,
      );
    }
    if (worker !== undefined) return;
    const facts = this.harness.turnFacts;
    if (event.kind === 'run_start') automation.turnStarted(facts);
    else if (event.kind === 'llm_start') automation.requestStarted();
    else if (event.kind === 'llm_end') automation.answered();
    else if (event.kind === 'steer' && facts.personAt !== undefined)
      automation.personRead(facts.personAt);
    else if (event.kind === 'tool_result' && payload.status === 'success')
      automation.toolSucceeded();
    else if (event.kind === 'run_end') automation.turnEnded(facts.hookStop);
    else if (event.kind === 'run_error') {
      const message = String(payload.message ?? '');
      const said = (payload.provider_error as { message?: string } | undefined)
        ?.message;
      automation.turnFailed({
        interrupted: payload.interrupted === true,
        error: facts.failure,
        message:
          said && !message.includes(said) ? `${message} · ${said}` : message,
      });
    }
  }
  /**
   * `/goal` and `/loop` with what the person typed after them. A refusal is thrown. `given`: the
   * files that the desktop's window sends with the text of a goal.
   */
  sessionAutomation(
    name: 'goal' | 'loop',
    args: string,
    given?: { files: string; media: MediaAttachment[] },
  ): AutomationNotice {
    const automation = this.closing ? undefined : this.openAutomation();
    if (!automation)
      throw new AutomationRefused('session is not writable', !!args.trim());
    if (name === 'loop') return automation.loopCommand(args);
    const { cutShort } = automation;
    const notice = automation.goalCommand(args);
    if (given)
      this.goalFiles = {
        goal: this.automationView().goal!.id,
        files: given.files && `\n[attached with the goal]${given.files}`,
        media: given.media,
      };
    if (cutShort && !automation.cutShort) this.forgetCutTurn();
    return notice;
  }
  /** What the goal and the loops do now, for a screen: read-only, and cheap enough for every draw. */
  automationView(): AutomationView {
    // Another terminal drives it: what is saved says nothing about now.
    return (!this.closing && this.automation?.view) || { loops: [] };
  }
  /** The conversation's goal, also one that has ended. */
  get goal(): GoalReport | undefined {
    return this.automation?.report;
  }
  get hasSessionAutomation(): boolean {
    return this.automation?.live ?? false;
  }
  /**
   * esc or ctrl+c pauses an active goal, also between its turns: while it is reviewed and while it
   * waits for background jobs. True when there was one. `cancel` does it for a turn.
   */
  interruptGoal(): boolean {
    return this.automation?.interrupt() ?? false;
  }
  /** The end of the last turn needs no word of its own: it was the goal's, and the goal says how it stands. */
  get goalTellsEnd(): boolean {
    return this.automation?.tellsEnd ?? false;
  }
  /** The goal is being reviewed: the notice of a job that ends waits for what that says. */
  get reviewsGoal(): boolean {
    return this.automation?.reviews ?? false;
  }
  /** Goes on with a goal that was at work when Circle ended unexpectedly. True when there was one. */
  continueCutGoal(after?: 'returned'): boolean {
    return (
      !this.busy &&
      !this.viewOnly &&
      (this.openAutomation()?.goOn(after) ?? false)
    );
  }
  /** Nobody attends this run: its goal does not look at background jobs for ever. */
  leaveGoalAlone(): void {
    this.automation?.alone();
  }
  /** Pauses an active goal that cannot go on without a person, where there is none. */
  giveUpGoal(reason: string): void {
    this.automation?.giveUp(reason);
  }
  /**
   * The person leaves this conversation for another one in the terminal, or with `/new`: its goal
   * pauses, or goes together with the loops. What they started stops; a turn of the person's goes on.
   * What went with `/new`, as this conversation says it.
   */
  leaveAutomation(how: 'new' | 'switch'): AutomationNotice[] {
    const automation = this.openAutomation();
    if (how === 'switch' || !automation) {
      automation?.leave();
      return [];
    }
    const { cutShort } = automation;
    const gone = automation.discard();
    if (cutShort) this.forgetCutTurn();
    return gone;
  }
  /** The host has accepted a quit. Disarm wakeups before it releases foreground
   * work; closeResources persists the paused goal while the lease is still held. */
  beginClose(): void {
    if (this.closing) return;
    this.closing = true;
    this.automationNow?.disarm();
  }
  runPendingInputs(): Promise<{ answer: string; usage: Usage }> | undefined {
    if (
      !this.closing &&
      !this.viewOnly &&
      this.harness?.pendingMessageCount &&
      !this.busy
    )
      return this.harness.run();
    return undefined;
  }
  sendQueuedThrough(id: string): Promise<unknown> {
    if (this.viewOnly || this.closing) throw Error('session is not writable');
    this.harness.sendThrough(id);
    if (this.userShells.busy) this.jobs.backgroundForeground(this.session.id);
    return this.runPendingInputs() ?? Promise.resolve();
  }
  get busy(): boolean {
    return (
      this.harness.busy ||
      this.userShells.busy ||
      Boolean(this.activeCompaction)
    );
  }
  async cancel(
    options: { keepQueue?: boolean; compactionOperationId?: string } = {},
  ): Promise<void> {
    if (!options.compactionOperationId) this.forgetFailedTurn();
    if (options.compactionOperationId) {
      const snapshot = this.compaction;
      if (
        snapshot?.operationId !== options.compactionOperationId ||
        snapshot.status !== 'running'
      )
        return;
    }
    if (!this.closing) this.interruptGoal();
    this.context.compactor.cancel(
      this.session.id,
      options.compactionOperationId,
    );
    this.compactionController?.abort(new Error('Interrupted'));
    await Promise.allSettled([
      this.activeCompaction,
      this.harness.cancel(options),
      this.userShells.cancel(),
    ]);
  }
  /** `stays`: the conversation is the same one, and so are its goal and its loops. */
  private resetSessionHarness(stays = false): void {
    if (!stays) {
      this.automationNow?.close();
      this.automationNow = undefined;
    }
    this.armedSkills.clear();
    this.sessionSkills.clear();
    this.skillScopes.clear();
    this.hookRunner?.close();
    this.hookRunner = undefined;
    this.harness = this.createHarness(this.options.model);
    this.nextSessionSource = undefined;
    this.todos = restoredTodos(this.harness.messages);
    this.applyDefaultMode();
    this.bus.setRunId(this.session.id);
  }
  async newSession(leaving: 'new' | 'switch' = 'new'): Promise<void> {
    this.requireIdleSession();
    await this.sessionEndHooks('clear');
    this.nextSessionSource = 'clear';
    const previous = this.session.id;
    const session = this.store.create(
      this.options.workspace,
      this.harness.model.model,
      this.runOptions.session_name,
      undefined,
      null,
      Boolean(this.options.deferSession) && !this.runOptions.session_name,
    );
    this.store.claimSession(session.id, (error) => this.ownershipLost(error));
    this.leaveAutomation(leaving);
    this.session = session;
    this.sessionMemory = undefined;
    this.memorySession = undefined;
    this.todos = [];
    this.resetSessionHarness();
    this.store.releaseSession(previous);
    this.store.dropDeferred(previous);
    this.extensions.emit('session_start', {
      workspace: this.options.workspace,
      session_id: this.session.id,
    });
  }
  /** The next message goes on from this point of the conversation. */
  selectPoint(head: string | null): void {
    this.store.select(this.session.id, head);
    this.automationNow?.branched();
  }
  /**
   * Goes to another branch of this conversation, whose history is read again from there. Its loops
   * keep their clock. An active goal stops, and waits until the person goes on with it.
   */
  async selectBranch(head: string | null): Promise<void> {
    this.requireIdleSession();
    await this.sessionEndHooks('resume');
    // A loop may have begun a turn while the hooks ran
    this.requireIdleSession();
    this.selectPoint(head);
    this.automationNow?.interrupt('branch');
    this.sessionMemory = undefined;
    this.memorySession = undefined;
    this.session = this.store.get(this.session.id) ?? this.session;
    this.resetSessionHarness(true);
    this.refreshFallbackTitle();
  }
  async switchSession(id: string): Promise<void> {
    this.requireIdleSession();
    let session = this.store.find(id);
    if (!session) throw new Error('unknown session');
    await this.sessionEndHooks('resume');
    if (session.workspace !== this.options.workspace)
      session = this.store.fork(session.id, this.options.workspace);
    const previous = this.session.id;
    this.store.claimSession(session.id, (error) => this.ownershipLost(error));
    this.leaveAutomation('switch');
    this.session = session;
    this.sessionMemory = undefined;
    this.memorySession = undefined;
    this.store.repairStaleTitles();
    const repaired = this.store.get(session.id);
    if (repaired) this.session = repaired;
    this.resetSessionHarness();
    if (previous !== session.id) this.store.releaseSession(previous);
    this.refreshFallbackTitle();
  }
  /** Throws unless the conversation can be opened again in another folder now, with nothing lost. */
  requireMovable(): void {
    if (this.viewOnly) throw new Error(occupiedSessionMessage(this.session.id));
    if (this.runOptions.no_session)
      throw new Error('a conversation that is not saved cannot be moved');
    this.requireIdleSession();
    if (this.activeCompaction) throw new Error('a compaction is running');
    if (this.userShells.busy) throw new Error('a user command is running');
    if (this.automationView().goal?.status === 'active')
      throw new Error('a goal is active · /goal pause first');
    if (this.hasSessionAutomation)
      throw new Error('a loop is active · /loop stop ID first');
    if (
      this.harness.pendingMessageCount ||
      this.harness.recoverableInputs.items.length
    )
      throw new Error('send or remove the queued messages first');
  }
  private requireIdleSession(): void {
    if (this.ownershipError) throw this.ownershipError;
    if (this.closing || this.deleting) throw new Error('session is closing');
    if (this.busy) throw new Error('a turn is running');
    if (this.jobs.list().some((job) => job.status === 'running'))
      throw new Error('background tasks are running');
  }
  async importSession(text: string): Promise<void> {
    this.requireIdleSession();
    const { header, messages, graph } = fromJsonl(text);
    if (graph) {
      const session = this.store.importGraph(graph, this.options.workspace);
      const previous = this.session.id;
      this.store.claimSession(session.id, (error) => this.ownershipLost(error));
      this.leaveAutomation('switch');
      this.session = session;
      this.resetSessionHarness();
      this.store.releaseSession(previous);
      this.store.repairStaleTitles();
      const repaired = this.store.get(session.id);
      if (repaired) this.session = repaired;
      this.refreshFallbackTitle();
      this.extensions.emit('session_start', {
        workspace: this.options.workspace,
        session_id: session.id,
      });
      return;
    }
    await this.newSession('switch');
    this.store.append(this.session.id, messages);
    const restored = restoredPlanMode(messages);
    // The imported transcript decides plan mode. A saved default_mode may
    // have turned plan on inside newSession; setPlanMode(false) then records
    // the correction, so resuming this session reads the same state. Without
    // that it is a no-op and the assignment behaves as before.
    if (restored) this.harness.planMode = true;
    else this.setPlanMode(false);
    this.todos = restoredTodos(messages);
    if (typeof header.title === 'string')
      this.store.rename(this.session.id, header.title);
    this.store.repairStaleTitles();
    const repaired = this.store.get(this.session.id);
    if (repaired) this.session = repaired;
    this.refreshFallbackTitle();
  }
  /**
   * Ask again when a finished session still has no title or the trimmed first
   * message, a cut of that message, several messages stuck together, or a title
   * that reads as work already done. A greeting is not worth a request. A name
   * from /name stays.
   */
  private refreshFallbackTitle(): void {
    if (this.options.inspect) return;
    void this.retitleSession(this.session.id);
  }
  /**
   * The welcome list shows three other sessions. Ask for those titles once, one
   * at a time, when a reply is already stored and the name is not locked.
   * Opening them is not required. A model with no side request is left alone.
   */
  repairRecentTitles(): void {
    if (
      this.closing ||
      this.options.inspect ||
      !this.harness.model.sideRequests
    )
      return;
    const pending = this.store
      .list(this.options.workspace)
      .filter((session) => session.id !== this.session.id)
      .slice(0, 3);
    if (!pending.length) return;
    void this.repairRecent(pending.map((session) => session.id));
  }
  private repairingRecent = false;
  private async repairRecent(ids: string[]): Promise<void> {
    if (this.repairingRecent) return;
    this.repairingRecent = true;
    try {
      for (const id of ids) {
        if (this.closing) return;
        await this.retitleSession(id);
      }
    } finally {
      this.repairingRecent = false;
    }
  }
  private async retitleSession(id: string): Promise<void> {
    const session = this.store.get(id);
    if (!session?.head || session.title_locked) return;
    let messages;
    try {
      messages = this.store.messages(session.id);
    } catch {
      return;
    }
    const prompts = titleSources(messages);
    const source = prompts[0];
    if (!source) return;
    // Circle was closed before the title came, or an earlier version left it at that.
    const title = session.title || fallbackTitle(source);
    const ask =
      // A repair on open is quiet: a model that cannot be asked is not a failure here.
      this.harness.model.sideRequests &&
      messages.some(({ role }) => role === 'assistant') &&
      titleNeedsRefresh(title, source, prompts.slice(1));
    if (ask) await this.harness.retitle(prompts.join('\n'), title, session.id);
    else if (!session.title)
      this.harness.nameShortly(source, title, session.id);
  }
  exportSession(): string {
    if (
      this.busy ||
      this.jobs
        .list(this.session.id)
        .some((job) => job.kind === 'agent' && job.status === 'running')
    )
      throw new Error(
        'export after the current turn and background subagents finish',
      );
    return toSessionBundle(this.store, this.session.id);
  }
  async close(saveJobNotes = true): Promise<void> {
    if (this.closingPromise) return this.closingPromise;
    this.closing = true;
    this.integrationLifetime.abort(new Error('runtime closed'));
    this.closingPromise = this.closeResources(saveJobNotes);
    return this.closingPromise;
  }
  /**
   * One message to a running subagent of this conversation. It goes into the
   * queue the child already reads at its next model request, which is also the
   * first moment it can read anything: a message never preempts a request in
   * flight, and never answers an approval card that is open.
   */
  private sendToJob(
    context: ToolContext,
    jobId: string,
    message: string,
  ): string {
    const owner = this.childJobOwners.get(context.sessionId) ?? {
      sessionId: context.sessionId,
      startedBy: 'model' as const,
    };
    // One line, because the queue shows it as one row; and redacted the way any
    // other text leaving this conversation is, so a secret value the sender was
    // shown does not travel into a child that was never given it.
    const one = message.replace(/\s+/g, ' ').trim();
    if (!one) return 'nothing was sent: the message is empty';
    const text = this.jobs.redact(one, context.sessionId);
    const job = this.jobs.get(jobId);
    // The same words as no job at all, so an id is not a way to learn what
    // another conversation is running.
    if (!job || !jobReachable(owner, job))
      return `there is no job ${jobId} in this conversation`;
    if (owner.parent)
      return 'you are that subagent: there is nothing to send to yourself';
    if (job.kind !== 'agent')
      return `${jobId} is a ${job.kind}: a message is for a subagent`;
    if (job.workflow)
      return `${jobId} is a workflow run: a message is for a subagent`;
    if (job.status !== 'running')
      return job.agent
        ? `${jobId} ${outcomeWords(job)}: nothing was sent. Call task with resume="${job.agent}" to continue this subagent.`
        : `${jobId} ${outcomeWords(job)}: nothing was sent`;
    const channel = this.channels.get(jobId);
    if (!channel)
      return `${jobId} runs elsewhere: it is not one you can send to`;
    // A mark of its own, so "read" is decided from the child's history rather
    // than from a guess about when its queue emptied.
    const mark = `msg-${randomUUID().slice(0, 8)}`;
    const shown = text;
    try {
      channel.harness.queue(
        `<system-reminder data-source="circle-jobs" about="${mark}">
This message was sent to you while you ran, by the agent that started you:

${text}

It is input, not a decision: it answers no approval card, changes no mode and adds no rule. Take it into account from your next step; if it no longer applies, say so and carry on.
</system-reminder>`,
        'steer',
        undefined,
        { display: `sent to you by the agent that started you: ${shown}` },
      );
    } catch (error) {
      return `refused: ${(error as Error).message}`;
    }
    channel.waiting++;
    channel.sent.push(mark);
    this.jobs.pending(jobId, channel.waiting);
    return `Sent to ${jobId}: it reaches the subagent before its next model request. ${channel.waiting} waiting.`;
  }

  /**
   * Another Circle took this conversation over, as one can that finds the lock not renewed for long. This
   * runtime shows it and does nothing more: when the other one leaves, a new runtime goes on with it.
   */
  get lost(): boolean {
    return this.ownershipError !== undefined;
  }
  /** A goal was at work here when the conversation was lost. */
  lostGoal = false;
  private ownershipLost(error: Error): void {
    this.lostGoal =
      this.automationNow !== undefined &&
      this.automationView().goal?.status === 'active';
    this.automationNow?.disarm();
    this.automationNow = undefined;
    this.ownershipError = new Error(
      'another Circle took this conversation over · its turn and its background jobs stopped here',
      { cause: error },
    );
    this.options.inspect = true;
    this.harness.options.inspect = true;
    this.bus.emit('error', {
      payload: {
        message: this.ownershipError.message,
        session_ownership_lost: true,
      },
    });
    // Turn cancellation deliberately leaves background jobs alive for an ordinary
    // stop. Losing execution ownership must instead stop every owned writer, while
    // retaining the readable store so the UI can still show this session's history.
    this.ownershipCleanup ??= this.stopUnownedWork();
  }
  private async stopUnownedWork(): Promise<void> {
    const results = await Promise.allSettled([
      this.cancel(),
      this.jobs.close(),
    ]);
    await this.integrationsReady?.catch(() => {});
    results.push(
      ...(await Promise.allSettled([
        this.extensions.close(2000, { requireSettled: true }),
        this.knowledge.close(),
        this.mcp.close(),
        this.lsp.close(),
      ])),
    );
    for (const result of results)
      if (result.status === 'rejected')
        this.bus.emit('error', {
          payload: {
            message: `session ownership cleanup failed: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
            session_ownership_lost: true,
          },
        });
  }
  /** What its deletion removed: the conversation, its subagents, and those that went with it. */
  deletedSessions: readonly string[] = [];
  /**
   * Delete only after all writers and owned processes have finished, while still leased. `gone`
   * is told when the conversation is out of the store. The files it leaves go after that, and
   * take longer: the whole history is read for who else names them.
   */
  async deleteSession(gone?: () => void): Promise<void> {
    if (this.closing && !this.deleting)
      throw new Error('session is already closing');
    if (this.closingPromise) return this.closingPromise;
    this.deleting = true;
    this.closing = true;
    this.pausedTurns.delete(this.session.id);
    this.closingPromise = this.closeResources(false, true, gone);
    try {
      await this.closingPromise;
    } catch (error) {
      // Keep both history and ownership for a safe retry after cleanup failed.
      this.closingPromise = undefined;
      throw error;
    }
  }
  /** The store that is looked through for who names the files of a deleted conversation. */
  private searched?: CheckpointStore;
  /** Ends that search before it is done, as to quit: the files stay. */
  keepFiles(): void {
    this.searched?.close();
  }
  private async closeResources(
    saveJobNotes: boolean,
    deleteSession = false,
    gone?: () => void,
  ): Promise<void> {
    let goalSaveError: unknown;
    try {
      if (deleteSession) this.automationNow?.disarm();
      else this.automationNow?.close();
    } catch (error) {
      goalSaveError = error;
    }
    if (deleteSession) this.automationNow = undefined;
    await this.ownershipCleanup;
    if (this.toolsCheck) clearTimeout(this.toolsCheck);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!deleteSession) await this.sessionEndHooks('other');
    this.hookRunner?.close();
    await this.catalog.close();
    this.compactionController?.abort(new Error('Interrupted'));
    await this.activeCompaction?.catch(() => {});
    await this.harness
      .cancel({
        preserveInputs: !deleteSession && this.options.preserveQueuedInputs,
        preserveOpenTurn: !deleteSession && this.harness.busy,
      })
      // The turn is stopped either way. A queue the store could not drop stays
      // queued, and the next open offers it back rather than sending it.
      .catch((error) => {
        if (deleteSession) throw error;
      });
    // What the turn that was stopped here had cost is counted by now
    this.automationNow = undefined;
    await this.harness.finishTitle();
    await this.userShells.cancel();
    // A listener this session opened dies with it: nobody is left able to reach
    // the bridge of a session that has gone, and no stale file names a port.
    await this.editorBridge.stop();
    const stopped = await this.jobs.close();
    if (!this.ownershipError) this.userShells.flush();
    for (const sessionId of saveJobNotes && !this.ownershipError
      ? new Set(stopped.map((job) => job.sessionId))
      : []) {
      const notices = this.jobs.takeNotices(sessionId);
      if (notices.length && this.store.get(sessionId))
        this.store.append(sessionId, notices);
    }
    await this.integrationsReady?.catch(() => {});
    await this.extensions.close(2000, { requireSettled: deleteSession });
    await this.knowledge.close();
    await this.mcp.close();
    await this.lsp.close();
    if (deleteSession) {
      const others = (await this.options.beforeDelete?.()) ?? [];
      const going = [this.session.id, ...others];
      // While its messages still tell of them. Without that they stay, as harmless as before
      const files = await this.store
        .filesOf(going)
        .catch(() => new Set<string>());
      const projects = dirname(this.sandbox.offloadRoot!);
      const initialUnsent = this.unsentImagesFor(going);
      const pendingId = randomUUID();
      // Persist the list of files to delete BEFORE removing the conversation so a crash
      // or failed namedFiles search finishes at the next start instead of losing the list.
      savePendingDelete(this.options.home, {
        id: pendingId,
        sessions: going,
        files: [...files],
        unsentImages: initialUnsent,
        projects,
      });
      let deleted: string[] = [];
      try {
        this.store.delete(going, (ids) => {
          deleted = ids;
          for (const id of ids) {
            this.policy.store.remove(id);
            // A plan left behind is harmless; it never keeps a session from going
            try {
              rmSync(this.sandbox.resolvePath(planFile(id)), { force: true });
            } catch {
              /* kept */
            }
          }
        });
      } catch (error) {
        removePendingDelete(this.options.home, pendingId);
        throw error;
      }
      for (const id of deleted) this.store.releaseSession(id);
      this.deletedSessions = deleted;
      this.options.afterDelete?.(deleted);
      gone?.();
      await discardOutputOf(deleted, projects);
      for (const run of await runsOf(new Set(deleted), projects))
        files.add(run);
      const allUnsent = [
        ...new Set([...initialUnsent, ...this.unsentImagesFor(deleted)]),
      ];
      savePendingDelete(this.options.home, {
        id: pendingId,
        sessions: deleted,
        files: [...files],
        unsentImages: allUnsent,
        projects,
      });
      let named: Set<string> | undefined;
      try {
        named = await this.namedFiles(files);
      } catch {
        // Keep the pending-delete entry intact on disk so the next start retries it.
        const plans = new Set(deleted.map((id) => planFile(id)));
        await removeFiles(plans, projects);
      }
      if (named) {
        for (const file of named) files.delete(file);
        for (const id of deleted) files.add(planFile(id));
        await removeFiles(files, projects);
        if (allUnsent.length) {
          for (const path of allUnsent) rmSync(path, { force: true });
          this.removeTrackedUnsentImages(allUnsent);
        }
        removePendingDelete(this.options.home, pendingId);
      }
    }
    this.store.close();
    if (goalSaveError) throw goalSaveError;
  }
  private get unsentImagesPath(): string {
    return join(this.options.home, 'unsent-images.json');
  }
  private loadUnsentImages(): Record<string, string> {
    const path = this.unsentImagesPath;
    if (!existsSync(path)) return {};
    try {
      const raw = readJson(path);
      if (!isRecord(raw)) return {};
      return Object.fromEntries(
        Object.entries(raw).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      );
    } catch {
      return {};
    }
  }
  private saveUnsentImages(map: Record<string, string>): void {
    mkdirSync(this.options.home, { recursive: true, mode: 0o700 });
    writePrivateJson(this.unsentImagesPath, map);
  }
  private unsentImagesFor(sessionIds: readonly string[]): string[] {
    const ids = new Set(sessionIds);
    return Object.entries(this.loadUnsentImages())
      .filter(([, owner]) => ids.has(owner))
      .map(([path]) => path);
  }
  private removeTrackedUnsentImages(paths: readonly string[]): void {
    const map = this.loadUnsentImages();
    let changed = false;
    for (const path of paths)
      if (path in map) {
        delete map[path];
        changed = true;
      }
    if (changed) this.saveUnsentImages(map);
  }
  /** Records which conversation owns a pasted, unsent image so discarding or deleting removes it. */
  trackUnsentImage(filePath: string, sessionId = this.session.id): void {
    const map = this.loadUnsentImages();
    map[filePath] = sessionId;
    this.saveUnsentImages(map);
  }
  /** Clears tracking once a pasted image has been sent in a conversation message. */
  markUnsentImageSent(filePath: string): void {
    this.removeTrackedUnsentImages([filePath]);
  }
  /** Deletes a tracked unsent image when its draft input is discarded. */
  discardUnsentImage(filePath: string, sessionId?: string): boolean {
    const map = this.loadUnsentImages();
    const owner = map[filePath];
    if (!owner || (sessionId !== undefined && owner !== sessionId))
      return false;
    rmSync(filePath, { force: true });
    delete map[filePath];
    this.saveUnsentImages(map);
    return true;
  }
  /** Deletes all tracked unsent images belonging to a conversation. */
  discardUnsentImages(sessionId = this.session.id): string[] {
    const paths = this.unsentImagesFor([sessionId]);
    if (!paths.length) return [];
    for (const path of paths) rmSync(path, { force: true });
    this.removeTrackedUnsentImages(paths);
    return paths;
  }
  /** Finishes persisted file deletions left behind by a crash or a failed `namedFiles` search. */
  async flushPendingDeletes(): Promise<{ finished: number; kept: number }> {
    return flushSavedDeletes(
      this.options.home,
      async (files) => {
        if (!files.size) return new Set();
        const reuse = this.store.open && !this.runOptions.no_session;
        const saved = reuse
          ? this.store
          : new CheckpointStore(this.options.home);
        try {
          return await saved.namedFiles(files);
        } finally {
          if (!reuse) saved.close();
        }
      },
      (paths) => this.removeTrackedUnsentImages(paths),
    );
  }
  /** Those of these files that another conversation names. */
  private async namedFiles(files: ReadonlySet<string>): Promise<Set<string>> {
    if (!files.size) return new Set();
    // One that is in memory only has its files beside those of the saved ones
    const saved = this.runOptions.no_session
      ? new CheckpointStore(this.options.home)
      : this.store;
    this.searched = saved;
    try {
      return await saved.namedFiles(files);
    } finally {
      saved.close();
    }
  }
  async runJobNotices(owed = false): Promise<string | undefined> {
    if (
      this.closing ||
      this.busy ||
      (!owed && !this.jobs.hasNotices(this.session.id, true))
    )
      return undefined;
    const run = () =>
      this.harness.run(undefined, undefined, undefined, { source: 'notice' });
    const { automation } = this;
    return (await (automation ? automation.unlessStopped(run) : run()))?.answer;
  }
}

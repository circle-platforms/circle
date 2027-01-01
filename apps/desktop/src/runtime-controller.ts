import {
  saveRemoteFile,
  uploadSelected,
  uploadSelectedBatch,
} from './remote-bot-files.js';
import { remoteBotPort, remoteBotRequest } from './remote-bot.js';
import {
  activeChatGPTAccount,
  CHATGPT_RESOURCE,
  chatgptModels,
  connectionKey,
  signInWithChatGPT,
  signOutOfChatGPT,
} from '../../../src/chatgpt_plan.js';
import {
  automationText,
  goalWent,
  type AutomationNotice,
} from '../../../src/session_automation_text.js';
import {
  goalView,
  type AutomationView,
} from '../../../src/session_automation.js';
import {
  AutomationRefused,
  openedGoal,
  UnreadableGoalError,
  type SessionGoal,
} from '../../../src/session_goal.js';
import { goalAndLoops, meansGoal } from './goal-state.js';
import { circleDataFolders } from './data-folders';
import { DesktopKnowledge } from './knowledge-service';
import { FileRewindJournal } from '../../../src/file_rewind.js';
import { ExternalFileGrants } from './workspace/external-file-grants';
import { WorkspaceDocuments } from './workspace/documents';
import { homedir } from 'node:os';
import {
  githubStatusNotice,
  storedGitHubStatusNotice,
} from '../../../src/runtime_notice.js';
import { commandExecutionReceipt } from '../../../src/command_process.js';
import { canonicalPath } from '../../../src/paths.js';
import { readPlanFolderFile } from './plan-folder.js';
import type { ResolveInputsRequest } from '../../../src/input_outbox.js';
import { spawnPty } from './workspace/native-pty.js';
import { createTerminalCommandLauncher } from './workspace/command-terminal.js';
import {
  resolveCommandTerminal,
  commandTerminalAction,
  type CommandTerminalSource,
} from './workspace/command-handoff.js';
import { NativeGitHubConnection } from './workspace/github-connection.js';
import { githubWorkspaceBackend } from './workspace/github-backend.js';
import type { GitHubConnectionBackend } from '../../../src/github_connection.js';
import {
  availableModels,
  connectionModels,
  connectionSummary,
  presetModelIds,
} from '../../../src/connection_models.js';
import { openCodeProvider, providerPreset } from '../../../src/providers.js';
import { randomUUID, createHash } from 'node:crypto';
import {
  mkdirSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { basename, join, relative, isAbsolute, resolve, sep } from 'node:path';
import { AgentRuntime, type InteractionContext } from '../../../src/runtime.js';
import {
  readAgentOrigin,
  workflowPhaseNow,
  workflowPhases,
  workflowProgress,
  maxWorkflowAgents,
  workflowAgentsSet,
  type AgentOrigin,
} from '../../../src/workflows.js';
import {
  classifyModelConnectionFailure,
  runErrorCodes,
} from '../../../src/model_error.js';
import {
  classifyRecoverableModelPause,
  isSpentLimit,
} from '../../../src/model_pause.js';
import {
  REAUTHORIZATION_REQUIRED,
  TOOLS_NOT_LISTED_AGAIN,
} from '../../../src/mcp_loader.js';
import { defaultRunOptions } from '../../../src/run_options.js';
import type { Extension, ExtensionCommand } from '../../../src/extensions.js';
import { SessionRuntimeManager } from '../../../src/session_manager.js';
import {
  checkoutTarget,
  createGeneratedCheckout,
  listCheckoutBranches,
  listCheckouts,
  removeGeneratedCheckout,
  type GeneratedCheckout,
} from './checkouts';
import {
  sessionOccupied,
  SessionOccupiedError,
} from '../../../src/session_lock.js';
import {
  CheckpointStore,
  type Session as CheckpointSession,
} from '../../../src/checkpoint_store.js';
import {
  isTaskWorkspace,
  newTaskName,
  tasksRoot,
  taskWorkspace,
} from '../../../src/paths.js';
import type {
  ChatModel,
  ToolCall,
  Message as CoreMessage,
  MediaAttachment,
} from '../../../src/types.js';
import type { ApprovalDecision } from '../../../src/harness.js';
import type { ModelCompletionFailureCode } from '../../../src/model_completion.js';
import {
  circleNotice,
  circleNoticeZh,
  expiredSignIn,
} from '../../../src/message_index.js';
import { completionFailure } from '../../../src/model_completion.js';
import { ModelCompletionFailure } from '../../../src/model_completion.js';
import {
  compactionNotice,
  type CompactionSnapshot,
  type CompactionEvent,
} from '../../../src/compaction.js';
import {
  loadSettings,
  settingsForRun,
  saveSettingsChange,
  withConnectionLock,
  saveCredentials,
  clearCredentials,
  withConnection,
  isFolderTrusted,
  trustFolder,
  untrustFolder,
  isReady,
  keepsSavedKey,
  writePrivateJson,
  loadCredentials,
  type CircleSettings,
  isWorkflowAgents,
  VARIABLE_NAME,
} from '../../../src/settings.js';
import {
  addHub,
  findHub,
  findHubWithDiscovery,
  HUB_SERVER,
  hubComponentsAt,
  hubEndpoint,
  loginToHub,
  removeHub,
  type HubDiscoveryInfo,
} from '../../../src/hub_connection.js';
import {
  requirementFromDiscovery,
  type CircleVersionRequirement,
} from '../../../src/circle_version_gate.js';
import {
  forgetAuthorization,
  revokeAuthorization,
  savePluginLoginTokens,
} from '../../../src/mcp_auth.js';
import {
  normalizeTlsHost,
  tlsAwareFetch,
  trustCertificate,
  untrustedCertificateOf,
  type UntrustedCertificateChallenge,
} from '../../../src/tls_trust.js';
import {
  discoverCustomCommands,
  shownTemplate,
  substituteArguments,
} from '../../../src/commands.js';
import { BUILTIN_SKILL_SOURCE, loadSkillBody } from '../../../src/skills.js';
import { attachmentFromBase64 } from '../../../src/media.js';
import { readPrompt } from '../../../src/system_prompt.js';
import {
  toMarkdown,
  toHtml,
  toSessionBundle,
} from '../../../src/session_export.js';
import {
  browserTools,
  hookScreenshot,
  runtimeBrowserOptions,
  type BrowserPort,
} from '../../../src/browser/tools.js';
import type {
  CertificateApproval,
  CoordinateApproval,
  DownloadApproval,
  UploadApproval,
} from '../../../src/browser/protocol.js';
import { sizeText } from '../../../src/browser/files.js';
import {
  terminalTools,
  runtimeTerminalOptions,
  type TerminalPort,
} from '../../../src/terminal/tools.js';
import {
  folderProblem,
  lostWorktreeForModel,
  lostWorktreeForPerson,
  requireFolder,
  WorkspaceFolderError,
  type FolderProblem,
} from '../../../src/workspace_folder.js';
import { desktopChinese } from '../../../src/locale.js';
import {
  keepConversation,
  movedForModel,
  movedForPerson,
} from '../../../src/conversation_move.js';
import { onboardingTools } from '../../../src/onboarding_tools.js';
import {
  CONSOLE_RECORDS_FOLDER,
  ConsoleRecords,
} from '../../../src/terminal/console_records.js';
import { TrustedHostKeys } from '../../../src/terminal/hostkeys.js';
import {
  isLocalTerminal,
  type TerminalHostKeyApproval,
} from '../../../src/terminal/protocol.js';
import { LocalTerminals, type LocalTerminalControl } from './local-terminals';
import type { LocalTerminalRow } from './contracts';
import {
  expandVariables,
  loadSecrets,
  removeSecret,
  saveSecret,
  secretNames,
} from '../../../src/secrets.js';
import { selectedScreen } from '../../../src/terminal/selection.js';
import { normalizeBaseUrl } from '../../../src/probe.js';
import {
  isProtocol,
  OPENCODE_PROTOCOL,
  pricedPerCall,
} from '../../../src/protocols.js';
import { openCodeNote } from '../../../src/opencode.js';
import { PlanUsageReader } from '../../../src/plan_usage.js';
import { availableUpdate } from '../../../src/update.js';
import { BUILTIN_SLASH } from '../../../src/tui/slash_commands.js';
import { ModelCatalog } from '../../../src/model_catalog.js';
import { buildVersion } from '../../../src/build_info.js';
import {
  dismissWhatsNew,
  pendingWhatsNew,
} from '../../../src/whats_new_state.js';
import type { WhatsNewNotice } from '../../../src/whats_new.js';
import { isSessionMode, type SessionMode } from '../../../src/approvals.js';
import { currentBranch } from '../../../src/git_info.js';
import { cacheRateLabel, formatCosts } from '../../../src/pricing.js';
import { TurnStatus } from '../../../src/tui/turn_status.js';
import { currentNetworkStatus } from '../../../src/net.js';
import { SessionMetadata } from './session-metadata';
import { WorkspaceServices } from './workspace/workspace-services';
import { CommandLogs } from './workspace/log-cleanup';
import { isDesktopDataInUse } from './runtime-failure';
import { OperationLedger } from './workspace/operation-ledger';
import {
  TaskService,
  readTaskLimits,
  readTaskSettingsRecovery,
  type TaskSettingsWorkspace,
  writeTaskLimits,
} from './workspace/task-service';
import {
  readArchivedTaskAttempts,
  taskToolAgentIds,
  taskNeedsReconciliation,
  assertReadonlyTaskRequest,
  taskUsers,
  usesTasks,
  conversationsOfTasks,
  wroteIn,
} from './workspace/task-agent-projection';
import { createTaskVerifier } from './workspace/task-verification';
import {
  CollaborationResources,
  bindToolResource,
} from './workspace/collaboration';
import { TASK_RESOURCES } from './workspace/task-store';
import { createCollaborationTools } from './workspace/collaboration-tools';
import type { TaskRecord } from './workspace/task-store';
import type { FileAccess, FileMutations } from '../../../src/file_mutations.js';
import { wrapModelCompletion } from '../../../src/model_wrapper.js';
import type { RuntimeCredentialStore } from './runtime-private-channel';
import {
  validateWorkspaceRequest,
  type WorkspaceServiceEvent,
  type WorkspaceServiceRequest,
} from './workspace-protocol';
import { formatMcpArguments, parseMcpArguments } from './mcp-arguments';
import { mcpServer, mcpType } from '../../../src/mcp_config.js';

/** The transports the MCP servers page names, as the entry's type. */
const TYPE_OF_PAGE_TRANSPORT: Record<string, string> = {
  stdio: 'stdio',
  sse: 'sse',
  streamable_http: 'http',
  websocket: 'ws',
};
/** An entry's type as the MCP servers page names its transport. */
function pageTransport(
  entry: Record<string, unknown>,
): 'stdio' | 'sse' | 'streamable_http' | 'websocket' {
  const type = mcpType(entry);
  return type === 'http'
    ? 'streamable_http'
    : type === 'ws'
      ? 'websocket'
      : type === 'sse'
        ? 'sse'
        : 'stdio';
}
import { PlanCompletionTracker } from '../../../src/plan_state.js';
import {
  stepAgentActivity,
  type AgentActivityState,
} from '../../../src/session_activity.js';
import { formatElapsed, type TurnUsage } from '../../../src/tui/status_rows.js';
import {
  approvalPreview,
  fileChange,
} from '../../../src/tui/approval_preview.js';
import type { CardLine } from '../../../src/ink/components/dialog_card.js';
class DisconnectedModel implements ChatModel {
  model = 'not connected';
  async complete(): Promise<never> {
    throw Error('connect an API URL, key and model first');
  }
}
import {
  submitAnswer,
  cancelRequest,
  type SecretRequest,
} from '../../../src/secret_prompt.js';
import {
  elapsed,
  plainJobOutput,
  type Job as BackgroundJob,
} from '../../../src/jobs.js';
import {
  JobWake,
  unsaidNotices,
  waitingSentence,
} from '../../../src/job_wake.js';
import type { CircleEvent } from '../../../src/events.js';
import type {
  WorkbenchSnapshot,
  WorkflowAgentRow,
  WorkflowRunRecord,
  Session,
  Message,
  Interaction,
  Effort,
  DiffView,
  AgentRecord,
  AgentWorkflow,
} from '../../workbench/src/model/types';
import {
  validateRuntimeCommand,
  type RuntimeCommand,
  type RuntimeReply,
  type RuntimeUpdate,
  type RuntimeTokenDelta,
} from './runtime-protocol';

/** A folder as it was when the person opened it. */
interface WorkspaceBinding {
  canonical: string;
  dev: string;
  ino: string;
}
const WORKSPACE_ELSEWHERE =
  'workspace root changed; reopen and authorize the folder';
/** The window's own business, or the stored conversation's: the same with and without a folder. */
const WITHOUT_FOLDER = new Set<string>([
  'state',
  'close',
  'abort',
  'answer',
  'select-session',
  'new-session',
  // Starts in the workspace it names and checks that root itself.
  'begin-session',
  'open-workspace',
  'set-default-workspace',
  'set-task-folder',
  'delete-session',
  'archive-session',
  'archive-workspace',
  'remove-workspace',
  'rename-session',
  // Leaves the folder behind, whatever became of it
  'move-session',
  'label-branch',
  'stop-job',
  'background',
  'clear-queue',
  'remove-queued',
  'edit-queued',
  'revoke-approval',
  'share',
  'unshare',
  'save-settings',
  'trust',
  'export',
  'configure',
  'probe-connection',
  'discover-models',
  'chatgpt-sign-in',
  'chatgpt-connect',
  'logout',
  'save-secret',
  'remove-secret',
  'check-update',
  'dismiss-whats-new',
  'confirm-version-upgrade',
  'dismiss-version-requirement',
  'link-opened',
  'launch-options',
  'hub-connect',
  'hub-login',
  'hub-disconnect',
  'trust-certificate',
]);
/** Commands about the application and not about the conversation on screen: they run also while another Circle has that one. */
const WITHOUT_CONVERSATION = new Set<string>([
  'save-settings',
  'save-secret',
  'remove-secret',
  'probe-connection',
  'discover-models',
  'set-task-folder',
  'check-update',
  'dismiss-whats-new',
  'confirm-version-upgrade',
  'dismiss-version-requirement',
  'link-opened',
]);
/** Commands that write into the folder or say what is in it. */
const IN_FOLDER = new Set<string>([
  'init',
  'create-skill',
  'preview-file-undo',
  'restore-turn-files',
]);
/**
 * What a command needs of the conversation's folder before it runs: nothing, that its path
 * does not lead to another folder, or the folder itself. The commands between check for the
 * folder where they use it, and a message goes out without one.
 */
function folderNeed(
  name: string,
  payload: Record<string, unknown>,
): 'none' | 'path' | 'needed' {
  if (WITHOUT_FOLDER.has(name)) return 'none';
  if (name === 'save-command')
    return payload.scope === 'project' ? 'needed' : 'none';
  // A goal or a loop is looked at and stopped anywhere, and started only where a message may go
  if (
    name === 'session-automation' &&
    /^(?:stop|pause|clear|status|list|edit|off|reset|none|cancel)?(?:\s|$)/.test(
      String(payload.args ?? '').trim(),
    )
  )
    return 'none';
  return IN_FOLDER.has(name) ? 'needed' : 'path';
}
/** Why a turn got no answer, as its failure line tells it and offers what can help. */
function failureCauseOf(
  payload: Record<string, unknown>,
  protocol: string,
): Message['failureCause'] {
  if (payload.completion_failure) return undefined;
  const message = String(payload.message ?? '');
  const status =
    typeof payload.status === 'number' ? payload.status : undefined;
  const pause = classifyRecoverableModelPause(
    message,
    status,
    undefined,
    runErrorCodes(payload),
  )?.reason;
  // Some say in their own words what a headline would hide: the date a limit ends, what a 403 is about, how to sign in
  if (pause === 'quota' && isSpentLimit(message)) return 'spent_limit';
  if (pause === 'auth' && protocol === 'chatgpt') return 'sign_in';
  // OpenCode's refusals are told by the core, each with its way out: a key, a plan, a model
  if (pause === 'auth' && protocol === OPENCODE_PROTOCOL) return 'refused';
  if (
    pause === 'auth' &&
    status === 403 &&
    classifyModelConnectionFailure(message)?.kind !== 'auth'
  )
    return 'refused';
  if (pause) return pause;
  // Only what the core found to be the way to the endpoint: a refused request may name a timeout too
  if (payload.network_failure !== true) return undefined;
  const kind = classifyModelConnectionFailure(message, status)?.kind;
  return kind === 'dns' ||
    kind === 'proxy' ||
    kind === 'tls' ||
    kind === 'timeout'
    ? kind
    : 'network';
}
const identity = (path: string) =>
  createHash('sha256').update(path).digest('hex').slice(0, 24);
const text = (value: unknown, label: string) => {
  if (typeof value !== 'string') throw Error(`invalid ${label}`);
  return value;
};
/** How often a conversation on screen that another Circle has is looked at. */
const VIEWED_WATCH_MS = 2000;
/** The pictures and PDFs that came with a message or with a goal. */
const givenMedia = (value: unknown): MediaAttachment[] => {
  if (value !== undefined && !Array.isArray(value))
    throw Error('invalid attachments');
  return (
    (value ?? []) as {
      content: string;
      mime: MediaAttachment['mime_type'];
      name: string;
    }[]
  ).map((item) =>
    attachmentFromBase64(
      text(item.content, 'attachment').replace(/^data:[^;]+;base64,/, ''),
      item.mime,
      text(item.name, 'filename'),
    ),
  );
};
const flag = (value: unknown) => {
  if (typeof value !== 'boolean') throw Error('boolean required');
  return value;
};
// True when child is parent itself or a folder inside it. relative() answers with an
// absolute path when the two roots differ, as on separate Windows drives.
const folderContains = (parent: string, child: string): boolean => {
  if (parent === child) return true;
  const relation = relative(parent, child);
  return (
    relation !== '' &&
    !isAbsolute(relation) &&
    relation !== '..' &&
    !relation.startsWith(`..${sep}`)
  );
};
// The tools that change files; a recorded browser script is one the model wrote
const FILE_TOOLS = [
  'write_file',
  'edit_file',
  'apply_patch',
  'delete',
  'browser_record',
];
// How long a subagent's steps wait to be published together (publishSoon).
const PUBLISH_DELAY_MS = 100;
const schedulePublish = (run: () => void) => {
  const timer = setTimeout(run, PUBLISH_DELAY_MS);
  timer.unref();
  return () => clearTimeout(timer);
};
// What the window must see at once, with its event: a subagent starting, ending, failing
// or waiting for you (its card is up at the same moment), and a file it changed (the
// window lists the folder again). The rest of its steps, and every job's progress, can
// wait for the next publication.
const publishesLater = (event: CircleEvent): boolean => {
  if (event.kind === 'job_updated') return true;
  if (!event.tags?.subagent) return false;
  if (
    ['run_start', 'run_end', 'run_error', 'error', 'tool_waiting'].includes(
      event.kind,
    )
  )
    return false;
  if (event.kind === 'compaction') return event.payload.phase === 'chunks';
  // Only tool_result names its tool; tool_end follows it.
  return !(
    event.kind === 'tool_result' &&
    FILE_TOOLS.includes(String(event.payload.name ?? ''))
  );
};
const TASK_STATUS_EVENTS = new Set([
  'task.queued',
  'task.preparing',
  'task.running',
  'task.waiting',
  'task.cancelling',
  'task.succeeded',
  'task.failed',
  'task.blocked',
  'task.cancelled',
  'task.interrupted',
  'task.needs_review',
  'task.session',
  'task.runtime-state',
  'task.reviewer',
]);
const diffView = (lines: CardLine[]): DiffView | undefined =>
  lines.length
    ? {
        summary: lines[0]!.text,
        rows: lines
          .slice(1)
          .map((line) =>
            line.tone === 'added' || line.tone === 'removed'
              ? { text: line.text, tone: line.tone }
              : { text: line.text },
          ),
      }
    : undefined;
// The paths a file tool call changes: a patch names its own.
function changedPaths(name: string, args: Record<string, unknown>): string[] {
  if (name === 'apply_patch')
    return [
      ...String(args.patchText ?? '').matchAll(
        /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/gm,
      ),
    ].map((match) => match[1]!.trim());
  const path = String(args.file_path ?? args.path ?? '');
  return path ? [path] : [];
}
// A file's text, or undefined when it is missing or not text.
function readText(path: string): string | undefined {
  try {
    if (!existsSync(path)) return undefined;
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      readFileSync(path),
    );
  } catch {
    return undefined;
  }
}
interface JobOutput {
  size: number;
  text: string;
  final: boolean;
}
interface Pending {
  row: Interaction;
  signal: AbortSignal;
  resolve: (answer: string) => void;
  reject: (error: Error) => void;
  secret?: SecretRequest;
}
interface Streaming {
  id: string;
  text: string;
  thinking: string;
}

export interface ControllerOptions {
  home: string;
  onFatalError?: (error: Error) => void;
  emitWorkspaceEvent?: (event: WorkspaceServiceEvent) => void;
  emitTokenDelta?: (delta: RuntimeTokenDelta) => void;
  credentialStore?: RuntimeCredentialStore;
  workspaceTools?: {
    runtimeExecutable: string;
    ghPath: string;
    /** Bundled static supervisor; no source-directory or PATH fallback. */
    commandSupervisorPath?: string;
  };
  /** The application's data folder, which holds home beside the updates and Chromium's
   * own files: the default workspace may not be in it. Home when not given. */
  dataFolder?: string;
  workspace?: string;
  userHome?: string;
  localSkillsRoot?: string;
  model?: ChatModel;
  catalog?: (home: string) => ModelCatalog;
  emit: (update: RuntimeUpdate) => void;
  /** Runs a coalesced publication later and returns what cancels it; 100 ms when not
   * given. Tests pass their own to decide when it runs. */
  schedulePublish?: (run: () => void) => () => void;
  /** A link an extension asked for: the window opens it in its browser panel; with no
   * window the main process opens it in the system browser. */
  openUrl?: (url: string) => void;
  /** One line for `logs/runtime.log`: what a person need not read in the conversation. */
  log?: (text: string) => void;
  /**
   * Where this machine's ChatGPT agent host ID is kept; `~/.circle/agent-host-id`, shared
   * with the terminal, when not given. Test profiles keep theirs in their data folder.
   */
  agentHostFile?: string;
  /** The ChatGPT plan's Responses base; only checks point it at a local gateway. */
  chatgptBaseUrl?: string;
  /** The conversation browsers in the main process; without it there are no browser tools. */
  browser?: BrowserPort;
  /** The conversation device terminals in the main process. */
  terminal?: TerminalPort;
  /**
   * What Circle is doing with a conversation's own terminal tabs changed: the window's
   * terminal state carries it (TerminalState.local).
   */
  emitTerminalTabs?: (conversation: string, rows: LocalTerminalRow[]) => void;
  beforeDelete?: (sessionId: string) => Promise<void>;
  /**
   * The run of the application, which its windows live as long as: a runtime started anew in
   * the same run goes on with the journals they follow. This process's own when not given.
   */
  appRun?: string;
  /** The conversations whose goal was at work when the runtime before this one ended unexpectedly, where the application started this one by itself. */
  cutGoals?: string[];
  /** Effective Circle version for compatibility checks; defaults to VERSION. */
  clientVersion?: string;
  /** Called when Hub discovery or a pack requires a newer Circle version. */
  onVersionRequirement?: (
    requirement: CircleVersionRequirement,
    mode: SessionMode,
  ) => void | Promise<void>;
}

/** A transcript row and what it was made of: the same parts give the same object back. */
type RowMemo = Map<string, { parts: readonly unknown[]; row: Message }>;
/** A notice placed after a stored row rather than stored in the history itself. */
interface AnchoredNotice {
  folderEvent?: string;
  signInExpired?: boolean;
  automationNotice?: AutomationNotice;
  id: string;
  after: string | null;
  text: string;
  at: string;
  planCompleted?: number;
  completionFailure?: ModelCompletionFailureCode;
  failureCause?: Message['failureCause'];
  compaction?: CompactionSnapshot;
}
interface SessionHistory {
  /** Equal only if nothing was written and nothing happened to this session. */
  unchanged: string;
  /** What the rows depend on; none while a runtime or a task can change them unseen. */
  stamp?: string;
  rows: RowMemo;
  messages: Message[];
  branchIds: string[];
  compaction?: CompactionSnapshot;
  compacting: boolean;
  usedTasks: boolean;
}
interface HistoryInputs {
  priced: boolean;
  showHookAllow: boolean;
  storeVersion: string;
}

const PROCESS_RUN = randomUUID();

/** The IPC adapter delegates execution and persistence to the existing Circle core. */
export class RuntimeController {
  private readonly desktopKnowledge = new DesktopKnowledge(() => [
    this.home,
    this.options.dataFolder ?? this.home,
  ]);
  readonly home: string;
  private metadata: SessionMetadata;
  private planCompletions = new Map<string, PlanCompletionTracker>();
  private activities = new Map<string, AgentActivityState>();
  private taskSessionIds = new Set<string>();
  private notices = new Map<
    string,
    {
      id: string;
      after: string | null;
      text: string;
      at: string;
      planCompleted?: number;
      folderEvent?: string;
    }[]
  >();
  private runtimes = new SessionRuntimeManager((workspace, sessionId) =>
    this.createRuntime(workspace, sessionId),
  );
  // The person's own terminal tabs, as the model's terminal tools reach them, and what
  // the window was last told of each conversation's
  private readonly terminalTabs = new LocalTerminals({
    host: (conversation) => this.terminalTabHost(conversation),
    changed: (conversation) => this.terminalTabsChanged(conversation),
    mode: (conversation) =>
      (
        this.runtimes.get(conversation) ??
        [...this.taskRuntimes.values()].find(
          (runtime) => runtime.session.id === conversation,
        )
      )?.mode,
    waiting: (conversation) =>
      new Set(this.terminalTabApprovals().get(conversation) ?? []),
    handedBack: (conversation, detail) =>
      this.terminalHandedBack(conversation, detail),
  });
  private terminalTabRows = new Map<string, string>();
  private terminalTabWaits = new Map<string, string>();
  /** Conversations whose give-back turn should clear the resumed terminal state. */
  private handbackSessions = new Set<string>();
  private workspaceSessions = new Map<string, string>();
  private movingCheckouts = new Set<string>();
  private activeWorkspaceMutations = new Map<string, number>();
  private readonly store: CheckpointStore;
  // The last link an extension asked to open; the window opens each id once.
  private openRequest?: { id: string; url: string; sessionId: string };
  private active!: AgentRuntime;
  // Inspecting another process's history never acquires its execution lease.
  private viewedSessionId?: string;
  private viewedWatch?: NodeJS.Timeout;
  private pendingTrustReloads = new Set<AgentRuntime>();
  private previous: string | null = null;
  private sequence = 0;
  private tokenEpoch = randomUUID();
  private tokenSequence = 0;
  private pending = new Map<string, Pending>();
  private history: Interaction[] = [];
  private streams = new Map<string, Streaming>();
  private activeRuns = new Set<string>();
  // Turns that failed, per session: shown in the conversation after the message they
  // followed, as the terminal shows its red line. They live as long as the app runs.
  private failures = new Map<
    string,
    {
      id: string;
      after: string | null;
      text: string;
      at: string;
      completionFailure?: ModelCompletionFailureCode;
      signInExpired?: boolean;
      /** Why the endpoint did not answer; a turn stopped for it is kept to go on from. */
      failureCause?: Message['failureCause'];
    }[]
  >();
  /** The failure line each conversation stopped at, until a turn of its starts. */
  private stoppedAt = new Map<string, string>();
  /** Those of ControllerOptions.cutGoals that have not been opened since. */
  private readonly cutGoals: Set<string>;
  /** Until each of them was tried once after the start: they are about to be at work. */
  private startingGoals: boolean;
  private toolStates = new Map<
    string,
    {
      status: 'running' | 'waiting' | 'error' | 'success';
      output?: string;
      /** What the running call last said of its progress (#554). */
      progress?: string;
    }
  >();
  // Per `${session}:${call}`: the diff a file tool showed before it ran.
  private diffs = new Map<string, DiffView>();
  // Per session and resolved path: the file before this session's first change to it
  // (undefined: it did not exist), and how it differs now.
  private changes = new Map<
    string,
    Map<string, { original: string | undefined; diff?: DiffView; at: string }>
  >();
  // Each session's finished turns, by their last message: time and tokens, in memory only
  private turnUsage = new Map<string, Record<string, TurnUsage>>();
  // What a transcript is made of that is not in the store changes only with an event about
  // that session, and each one counts here.
  private sessionEvents = new Map<string, number>();
  private histories = new Map<string, SessionHistory>();
  private historiesRead = new Set<string>();
  private turns = new Map<
    string,
    { status: TurnStatus; started: number; waited: number; since?: number }
  >();
  private localToolsSyncing = new Map<
    string,
    { servers: string[]; started: number }
  >();
  private error?: string;
  // Cancels the publication publishSoon scheduled, while one waits.
  private publishPending?: () => void;
  // The stream the windows hold for each session: the one the last publication carried, or
  // the one of a token delta sent since.
  private deltaStreams = new Map<string, string>();
  private closing = false;
  private closePromise?: Promise<void>;
  private mutation = Promise.resolve();
  private workspaceServices = new Map<string, WorkspaceServices>();
  private readonly commandLogs: CommandLogs;
  private taskServices = new Map<string, TaskService>();
  private archivedTaskAttempts = new Map<string, readonly TaskRecord[]>();
  private taskProjectionErrors = new Map<
    string,
    {
      message: string;
      workspace: string;
      worktrees: string;
    }
  >();
  private taskProjectionPending = false;
  private readonly taskResources: CollaborationResources;
  private readonly taskSettingsPath: string;
  private readonly taskSettingsRecoveryPath: string;
  private taskSettingsError?: string;
  private taskQueuesPausedForSettings = false;
  private taskQueuesStarted = new Map<string, TaskSettingsWorkspace>();
  private taskVerifiers = new Map<
    string,
    ReturnType<typeof createTaskVerifier>
  >();
  private taskWorkspaces = new Map<string, string>();
  private workspaceRoots = new Map<string, WorkspaceBinding>();
  private taskRuntimes = new Map<string, AgentRuntime>();
  private jobWakes = new WeakMap<AgentRuntime, JobWake>();
  private jobOutputs = new Map<string, JobOutput>();
  private persistedLocation?: string;
  private workspaceEventPending = new Set<Promise<unknown>>();
  private workspaceStreamFailures = new Map<string, string>();
  private workspaceEpoch = randomUUID();
  private workspaceSeq = 0;
  private stoppedJobs = new Set<string>();
  private operationLedger?: Promise<OperationLedger>;
  private accepted = new Map<
    string,
    { signature: string; reply: Promise<RuntimeReply> }
  >();
  private tasks = new Set<Promise<unknown>>();
  private cancelling = new Set<string>();
  private discoveredModels?: string[];
  // What the connection form's last probe found, so that saving that endpoint lists its
  // models. Never the key.
  private probed?: {
    baseUrl: string;
    protocol: string;
    provider: string;
    keyHash: string;
    models: string[];
  };
  /**
   * The command that asked for a model last, by conversation. One whose model is still looked up
   * gives way to a newer one, and to another connection, which empties this.
   */
  private readonly modelAsked = new Map<string, string>();
  // Whether a key is saved, read once and again after configure or logout.
  private keySaved?: boolean;
  /** How much of the connection's plan is used, for the overview's card. */
  private readonly planUsage: PlanUsageReader;
  /** The model list the last ChatGPT sign-in read from the account. */
  private chatgptModelList: string[] = [];
  /** A Sign in with ChatGPT waiting for the browser, started from the connection form. */
  private chatgptSignIn?: {
    abort: AbortController;
    paste: (text: string) => void;
    done: Promise<{ email: string; models: string[] }>;
  };
  // A workspace's git branch, read at most every two seconds: snapshots follow tokens.
  private branches = new Map<string, { branch: string; at: number }>();
  // Folders chosen on home before a message is sent. Remembering one does not
  // write a session. The first message creates that session.
  private opened = new Set<string>();
  private branch(path: string): string {
    const cached = this.branches.get(path);
    if (cached && Date.now() - cached.at < 2000) return cached.branch;
    const branch = currentBranch(path);
    this.branches.set(path, { branch, at: Date.now() });
    return branch;
  }
  // The effective default workspace and, when that is not the built-in scratch
  // folder, the scratch folder's path if it still holds files: the settings page
  // names it so the user can delete it by hand. Read at most every two seconds
  // like branch(): snapshots follow tokens.
  private defaultFolder?: { folder: string; stale?: string; at: number };
  /** Upgrade notes still waiting. Cleared when the home page dismisses them. */
  private whatsNew?: WhatsNewNotice;
  /** Minimum Circle client version reported by Hub discovery or a task pack. */
  private versionRequirement?: import('../../workbench/src/model/types').VersionRequirementView;
  constructor(readonly options: ControllerOptions) {
    this.home = options.home;
    this.cutGoals = new Set(options.cutGoals);
    this.startingGoals = this.cutGoals.size > 0;
    this.planUsage = new PlanUsageReader(this.home);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    this.taskSettingsPath = join(
      options.dataFolder ?? this.home,
      'workspace-services',
      'task-settings.json',
    );
    this.taskSettingsRecoveryPath = join(
      options.dataFolder ?? this.home,
      'workspace-services',
      'task-settings-recovery.json',
    );
    // Ordinary parents use this pool before any task service exists.
    let initialLimits = { agents: 1, builds: 1, ui: 1, browsers: 1 };
    try {
      initialLimits = readTaskLimits(this.taskSettingsPath);
      const recovery = readTaskSettingsRecovery(this.taskSettingsRecoveryPath);
      if (recovery) {
        this.taskQueuesPausedForSettings = true;
        this.taskQueuesStarted = new Map(
          recovery.map((row) => [row.canonical, row]),
        );
      }
    } catch (error) {
      // Keep history and original settings reachable, but never run with a
      // silently increased cap when the saved limits cannot be read.
      initialLimits = { agents: 1, builds: 1, ui: 1, browsers: 1 };
      this.taskSettingsError = (error as Error).message;
      this.taskQueuesPausedForSettings = true;
    }
    this.taskResources = new CollaborationResources(initialLimits);
    this.metadata = new SessionMetadata(this.home);
    this.store = new CheckpointStore(this.home);
    this.commandLogs = new CommandLogs({
      dataDir: this.servicesFolder,
      run: this.appRun,
      open: () => this.workspaceServices.values(),
      conversation: (id) => this.conversationExists(id),
      projects: join(this.home, 'projects'),
      ledger: () => this.savedLedger(),
      tasks: {
        directory: join(options.dataFolder ?? this.home, 'collaboration'),
        open: () => this.taskServices.values(),
        used: async (started) =>
          new Set((await taskUsers(this.store, started)).keys()),
      },
      failed: (error) => console.error('command logs were kept:', error),
    });
    this.store.repairStaleTitles();
    for (const folder of this.storedFolders())
      try {
        // A stored folder is named by its real path: one that leads elsewhere now is another
        if (!this.workspaceNow(folder).elsewhere) this.bindWorkspace(folder);
      } catch {
        /* Gone: bound when it is back. */
      }
    this.whatsNew = pendingWhatsNew(this.home);
    const saved = this.savedLocation();
    const settings = loadSettings(this.home);
    // The last conversation's folder may be gone, a file or closed by now: the window still
    // opens, on the next folder there is, and that conversation is in the list
    const workspace =
      options.workspace ?? saved?.workspace ?? this.startFolder(settings);
    mkdirSync(workspace, { recursive: true });
    try {
      this.active = this.runtime(workspace, saved?.sessionId);
    } catch (error) {
      if (!(error instanceof SessionOccupiedError)) {
        this.store.close();
        throw error;
      }
      // Another terminal may have resumed the last desktop session meanwhile.
      this.active = this.runtime(workspace);
    }
  }
  /** Load trusted startup integrations. No new turn starts here; a turn the last run left cut off or paused goes on, once,
   * in a folder the person trusted (mayStartTurn). The worker
   * publishes its first frame before this work, so a slow MCP connection cannot
   * make a running core look disconnected. Commands remain serialized with it. */
  initialize(): Promise<void> {
    const runtime = this.active;
    const ready = this.mutation.then(async () => {
      if (this.closing) return;
      try {
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          return;
        await runtime.initialize();
      } catch (error) {
        if (!this.closing)
          this.error = error instanceof Error ? error.message : String(error);
      } finally {
        this.publish();
        if (!this.closing) this.commandLogs.start();
        if (!this.closing && !this.error && this.active === runtime)
          if (!this.maybeContinueCutGoal(runtime))
            if (!this.maybeContinueInterruptedTurn(runtime))
              if (!this.maybeResumePausedTurn(runtime))
                this.maybeContinueNetworkInterruptedTurn(runtime);
        void this.continueCutGoals();
      }
    });
    this.mutation = ready;
    return ready;
  }
  /** The goals of the conversations that are not on screen go on too, one after the other: a person's command goes between them. */
  private async continueCutGoals(): Promise<void> {
    if (!this.startingGoals) return;
    for (const id of this.cutGoals)
      // One that cannot be opened now, as its folder is gone or another Circle has it, stays paused
      await this.betweenCommands(async () => {
        const row = this.store.get(id);
        if (
          !row ||
          !this.cutGoals.has(id) ||
          !isFolderTrusted(loadSettings(this.home), row.workspace)
        )
          return;
        const owner = this.runtimes.open(row.workspace, id);
        await this.reloadTrustedRuntime(owner);
        this.maybeContinueCutGoal(owner);
      });
    this.startingGoals = false;
    if (!this.closing) this.publish();
  }
  /** Something that no command asked for, in its turn among them. */
  private betweenCommands(task: () => Promise<void> | void): Promise<void> {
    const done = this.mutation.then(async () => {
      if (!this.closing) await task();
    });
    this.mutation = done.catch(() => {});
    return this.mutation;
  }
  private get appRun(): string {
    return this.options.appRun ?? PROCESS_RUN;
  }
  private get servicesFolder(): string {
    return join(this.options.dataFolder ?? this.home, 'workspace-services');
  }
  private scratchPath(): string {
    return join(this.home, 'workspace');
  }
  // Whether a folder is the built-in scratch one, in either spelling: a stored
  // path is realpath'd, while home may not be (a temp folder behind a symlink).
  private isScratch(target: string): boolean {
    const scratch = this.scratchPath();
    if (target === scratch) return true;
    try {
      return target === realpathSync.native(scratch);
    } catch {
      return false;
    }
  }
  // The default workspace may not expose the app's own data: not the data folder,
  // not a folder inside it, not a folder containing it. The scratch folder is the
  // one exception: choosing it again resets the default. The data folder itself is
  // compared by its real path: home may sit behind a link, while a chosen path
  // always arrives realpath'd, and the two spellings would otherwise slip past.
  private acceptableDefaultFolder(target: string): boolean {
    if (this.isScratch(target)) return true;
    let data = this.options.dataFolder ?? this.home;
    try {
      data = realpathSync.native(data);
    } catch {
      /* Keep the spelling we were given. */
    }
    return !folderContains(data, target) && !folderContains(target, data);
  }
  // The configured default workspace, or undefined when the built-in scratch folder
  // is the default: no folder is configured, or the configured one is missing, is
  // not a directory, or is one the app must not run in. Callers fall back silently.
  private configuredWorkspace(settings: CircleSettings): string | undefined {
    if (!settings.workspace_folder) return undefined;
    try {
      const target = realpathSync.native(settings.workspace_folder);
      if (folderProblem(target) || this.isScratch(target)) return undefined;
      return this.acceptableDefaultFolder(target) ? target : undefined;
    } catch {
      return undefined;
    }
  }
  // Where a task that belongs to no project gets a folder of its own. The built-in one
  // sits inside the data folder, as the scratch folder does; a folder the person points at
  // may not expose the app's own data, for the same reason the default workspace may not.
  private tasksPath(): string {
    return tasksRoot(this.home);
  }
  private tasksRootFor(settings: CircleSettings): string {
    const built = this.tasksPath();
    if (!settings.task_folder) return built;
    try {
      const target = realpathSync.native(settings.task_folder);
      if (!statSync(target).isDirectory()) return built;
      return target === built || this.acceptableDefaultFolder(target)
        ? target
        : built;
    } catch {
      return built;
    }
  }
  // Whether a workspace is where the app falls back to rather than a project the person
  // opened: the default workspace, the folder no-project conversations shared before,
  // or one of the task folders before it.
  private isDefaultWorkspace(
    current: string,
    settings: CircleSettings,
  ): boolean {
    const fallback = this.defaultWorkspace(settings).folder;
    // The fallback folder may not exist yet, and home may sit behind a link: compare
    // both spellings, and never fail a command over a path that is simply missing.
    let same = current === fallback;
    if (!same) {
      try {
        same = current === realpathSync.native(fallback);
      } catch {
        /* Nothing to compare against yet. */
      }
    }
    return (
      same ||
      this.isUnscoped(current) ||
      isTaskWorkspace(current, this.tasksRootFor(settings))
    );
  }
  /**
   * A task that belongs to no project gets a folder of its own under the task folder,
   * trusted as Circle's own scratch folder is, so its files and its history sit apart
   * and it can be deleted whole.
   */
  private taskFolder(): string {
    const settings = loadSettings(this.home);
    const folder = taskWorkspace(newTaskName(), this.tasksRootFor(settings));
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const resolved = realpathSync.native(folder);
    if (!isFolderTrusted(settings, resolved))
      saveSettingsChange(this.home, (saved) => {
        Object.assign(saved, trustFolder(saved, resolved));
      });
    return resolved;
  }
  /**
   * The runtime for a new session started where no project is. Nothing happens when
   * the person is working in a project: a new session there stays in it. The runtime
   * made for a fresh task folder opens on a conversation of its own, which is the new
   * session.
   */
  private async projectlessTask(
    runtime: AgentRuntime,
    previous: string,
    left: AgentRuntime | undefined,
  ): Promise<AgentRuntime | undefined> {
    const current = runtime.options.workspace;
    if (!this.isDefaultWorkspace(current, loadSettings(this.home)))
      return undefined;
    const owner = this.runtimes.create(this.taskFolder());
    // The extensions the person had running come along, as for any new session.
    await this.carryExtensions(owner, previous);
    this.leaveForNew(left, owner);
    this.selectRuntime(owner);
    return owner;
  }
  /** `/new` was typed there: the goal goes, both conversations say so, and what its jobs bring waits until the person speaks there. */
  private leaveForNew(
    left: AgentRuntime | undefined,
    opened: AgentRuntime,
  ): void {
    const gone = left?.leaveAutomation('new') ?? [];
    if (left && gone.some(goalWent)) this.jobWakes.get(left)?.snooze();
    for (const notice of gone)
      opened.bus.emit('info', { payload: { automation_notice: notice } });
  }
  private defaultWorkspace(settings: CircleSettings): {
    folder: string;
    stale?: string;
  } {
    if (this.defaultFolder && Date.now() - this.defaultFolder.at < 2000)
      return this.defaultFolder;
    const configured = this.configuredWorkspace(settings);
    const scratch = this.scratchPath();
    let stale: string | undefined;
    if (configured) {
      try {
        if (readdirSync(scratch).length > 0) stale = scratch;
      } catch {
        /* The scratch folder is already gone: nothing to clean up. */
      }
    }
    this.defaultFolder = {
      folder: configured ?? scratch,
      stale,
      at: Date.now(),
    };
    return this.defaultFolder;
  }
  /** Where the window works when no conversation says: the default workspace, made if it is the built-in one. */
  private startFolder(settings = loadSettings(this.home)): string {
    const configured = this.configuredWorkspace(settings);
    if (configured) return configured;
    const scratch = this.scratchPath();
    mkdirSync(scratch, { recursive: true });
    // The empty, app-owned scratch workspace is safe to initialize without user files.
    saveSettingsChange(this.home, (saved) => {
      Object.assign(saved, trustFolder(saved, scratch));
    });
    return scratch;
  }
  private savedLocation():
    { workspace: string; sessionId: string } | undefined {
    try {
      const data = JSON.parse(
        readFileSync(join(this.home, 'desktop-session.json'), 'utf8'),
      );
      if (
        typeof data.workspace !== 'string' ||
        typeof data.sessionId !== 'string' ||
        folderProblem(data.workspace)
      )
        return undefined;
      // The path may lead to another folder by now, where this conversation does not belong
      const row = this.store.get(data.sessionId);
      if (!row || row.workspace === realpathSync.native(data.workspace))
        return data;
    } catch {
      /* First launch has no active session. */
    }
    return undefined;
  }
  private runtime(workspace: string, sessionId?: string): AgentRuntime {
    workspace = realpathSync.native(workspace);
    const remembered = sessionId ?? this.workspaceSessions.get(workspace);
    const owner = remembered ? this.runtimes.get(remembered) : undefined;
    if (owner && this.runtimes.lifecycle(owner.session.id) === 'open')
      return owner;
    const runtime = this.runtimes.open(workspace, sessionId);
    this.workspaceSessions.set(workspace, runtime.session.id);
    return runtime;
  }
  private selectRuntime(runtime: AgentRuntime): void {
    this.externalSelectionEpoch++;
    const leaving = this.active;
    if (leaving && leaving !== runtime) leaving.yieldLease();
    if (!runtime.resumeLease()) {
      this.previous = this.selectedSessionId;
      this.viewedSessionId = runtime.session.id;
      return;
    }
    this.previous = this.selectedSessionId;
    this.active = runtime;
    this.viewedSessionId = undefined;
    this.workspaceSessions.set(runtime.options.workspace, runtime.session.id);
  }
  /** Takes the conversation on screen, which another Circle had, back from it. False while it is not free. */
  private async takeBackViewed(row: CheckpointSession): Promise<boolean> {
    this.workspacePath(row.workspace);
    let runtime = this.runtimes.open(row.workspace, row.id);
    if (runtime.lost) {
      // It stopped for good when the other one took the conversation: a new one goes on, and with its goal
      if (runtime.busy || sessionOccupied(this.home, row.id)) return false;
      const { lostGoal } = runtime;
      runtime = await this.relocate(
        runtime,
        row.workspace,
        row.origin_workspace ?? row.workspace,
      );
      if (lostGoal && this.mayStartTurn(runtime))
        runtime.continueCutGoal('returned');
    }
    if (!runtime.resumeLease()) return false;
    this.active = runtime;
    this.viewedSessionId = undefined;
    this.workspaceSessions.set(row.workspace, row.id);
    return true;
  }
  /** While the conversation on screen is another Circle's: once that one lets go of it, it is the window's again by itself. */
  private watchViewed(): void {
    if (this.viewedWatch || this.closing) return;
    this.viewedWatch = setTimeout(() => {
      this.viewedWatch = undefined;
      const id = this.viewedSessionId;
      if (!id || this.closing) return;
      if (sessionOccupied(this.home, id)) return this.watchViewed();
      void this.betweenCommands(async () => {
        const row = this.viewedSessionId === id && this.store.get(id);
        if (row && (await this.takeBackViewed(row))) this.publish();
      }).then(() => {
        if (this.viewedSessionId === id) this.watchViewed();
      });
    }, VIEWED_WATCH_MS);
    this.viewedWatch.unref();
  }
  private get selectedSessionId(): string {
    return this.viewedSessionId ?? this.active.session.id;
  }
  private get selectedWorkspace(): string {
    return this.viewedSessionId
      ? (this.store.get(this.viewedSessionId)?.workspace ??
          this.active.options.workspace)
      : this.active.options.workspace;
  }
  private async reloadTrustedRuntime(runtime: AgentRuntime): Promise<void> {
    if (
      !this.pendingTrustReloads.has(runtime) ||
      runtime.busy ||
      runtime.isClosing ||
      this.closing
    )
      return;
    this.pendingTrustReloads.delete(runtime);
    try {
      await runtime.reloadIntegrations();
    } catch (error) {
      if (!runtime.isClosing) this.pendingTrustReloads.add(runtime);
      throw error;
    }
  }
  // Saves a folder's trust and applies it to the runtimes open in it: revoking it
  // takes the folder's code out of their runs too.
  private async saveFolderTrust(
    folder: string,
    enabled: boolean,
  ): Promise<void> {
    const settings = saveSettingsChange(this.home, (saved) => {
      Object.assign(
        saved,
        enabled ? trustFolder(saved, folder) : untrustFolder(saved, folder),
      );
    });
    this.synchronizeSharedSettings(settings);
    const reloads: Promise<void>[] = [];
    for (const owner of this.runtimes.values())
      if (
        owner.options.workspace === folder &&
        this.pendingTrustReloads.has(owner) &&
        !owner.isClosing
      ) {
        reloads.push(this.reloadTrustedRuntime(owner));
      }
    await Promise.all(reloads);
  }
  /** The saved thinking depth, on every open runtime except one that was just set. */
  /**
   * A Hub connected, disconnected or switched applies to every open conversation, not only the one asking: each other
   * idle conversation in a trusted folder reads its settings again. One in a turn refuses, and its MCP page says a
   * reload is required, as for any settings change it has not taken yet.
   */
  private async reloadOtherRuntimes(active: AgentRuntime): Promise<void> {
    const settings = loadSettings(this.home);
    await Promise.all(
      [...new Set(this.runtimes.values())]
        .filter(
          (owner) =>
            owner !== active &&
            isFolderTrusted(settings, owner.options.workspace),
        )
        .map((owner) => owner.reloadIntegrations().catch(() => {})),
    );
  }
  private applySharedEffort(saved: string, skip?: AgentRuntime): void {
    const level = saved || 'default';
    for (const owner of this.runtimes.values()) {
      if (owner === skip || owner.isClosing) continue;
      owner.applyThinkingChoice(level);
    }
  }
  private synchronizeSharedSettings(settings: CircleSettings): void {
    // The Hub extension applies as soon as its switch is saved, as GitHub's does: its page needs no reload
    const hub = settings.extensions.hub?.enabled === true;
    for (const owner of [
      ...this.runtimes.values(),
      ...this.taskRuntimes.values(),
    ]) {
      if ((owner.options.settings.extensions.hub?.enabled === true) === hub)
        continue;
      owner.options.settings.extensions.hub = {
        ...owner.options.settings.extensions.hub,
        enabled: hub,
      };
      void owner.setBundledExtensionEnabled('hub', hub).catch(() => {});
    }
    if (settings.extensions.github?.enabled !== true) {
      this.githubLeases.clear();
      this.githubProviderLifetime.abort();
      for (const owner of this.runtimes.values()) {
        owner.options.settings.extensions.github = {
          ...owner.options.settings.extensions.github,
          enabled: false,
        };
        void owner.setBundledExtensionEnabled('github', false).catch(() => {});
      }
      for (const owner of this.taskRuntimes.values()) {
        owner.options.settings.extensions.github = {
          ...owner.options.settings.extensions.github,
          enabled: false,
        };
        void owner.setBundledExtensionEnabled('github', false).catch(() => {});
      }
    }
    if (settings.extensions.github?.enabled === true) {
      for (const owner of [
        ...this.runtimes.values(),
        ...this.taskRuntimes.values(),
      ]) {
        owner.options.settings.extensions.github = {
          ...owner.options.settings.extensions.github,
          enabled: true,
        };
        void owner.setBundledExtensionEnabled('github', true).catch(() => {});
      }
    }
    for (const owner of this.runtimes.values()) {
      if (
        !owner.options.localContext &&
        isFolderTrusted(settings, owner.options.workspace) &&
        !owner.isClosing
      ) {
        owner.options.localContext = true;
        this.pendingTrustReloads.add(owner);
      }
      if (
        owner.options.localContext &&
        !isFolderTrusted(settings, owner.options.workspace) &&
        !owner.isClosing
      ) {
        // The click that took a folder away takes its code out of the run too.
        owner.options.localContext = false;
        this.pendingTrustReloads.add(owner);
      }
      Object.assign(owner.options.settings, {
        theme: settings.theme,
        hide_thinking: settings.hide_thinking,
        show_hook_allow: settings.show_hook_allow,
        double_escape: settings.double_escape,
        update_check: settings.update_check,
        attribution: { ...settings.attribution },
        enabled_models: [...settings.enabled_models],
        credential_files: [...settings.credential_files],
        workflow_agents: settings.workflow_agents,
        variables: { ...settings.variables },
        trusted_folders: [...settings.trusted_folders],
      });
    }
  }
  /** Stops the tasks of a conversation and closes what it has open, by default also what their conversations have. */
  private async releaseSessionResources(
    sessionId: string,
    workspace: string,
    ofTasks = true,
    deleteOwned = false,
  ): Promise<void> {
    const owned = new Map<string, string>();
    owned.set(sessionId, workspace);
    if (ofTasks)
      for (const service of this.taskServices.values())
        for (const child of service.ownedRuntimeSessions(sessionId))
          owned.set(child.sessionId, child.worktree ?? workspace);
    const results = await Promise.allSettled(
      [...this.taskServices.values()].map((service) =>
        service.cancelSession(sessionId),
      ),
    );
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length)
      throw new AggregateError(errors, 'session task cleanup failed');
    for (const [id, root] of owned) {
      // Circle lets go of the conversation's terminal tabs before their shells close
      this.terminalTabs.release(id);
      this.terminalTabRows.delete(id);
      this.terminalTabWaits.delete(id);
      await this.workspaceServices
        .get(this.workspaceRoots.get(root)?.canonical ?? root)
        ?.releaseSession(id);
      if (deleteOwned && id !== sessionId)
        await this.options.beforeDelete?.(id);
    }
  }

  private async nativeSessionActive(
    sessionId: string,
    workspace: string,
  ): Promise<boolean> {
    return (
      [...this.taskServices.values()].some((service) =>
        service.hasActiveSession(sessionId),
      ) ||
      (await this.workspaceServices
        .get(workspace)
        ?.hasActiveSession(sessionId)) === true
    );
  }
  private nativeSessionActiveNow(
    sessionId: string,
    workspace: string,
  ): boolean {
    return (
      [...this.taskServices.values()].some((service) =>
        service.hasActiveSession(sessionId),
      ) ||
      this.workspaceServices
        .get(this.workspaceRoots.get(workspace)?.canonical ?? workspace)
        ?.hasActiveSessionNow(sessionId) === true
    );
  }
  private workspaceEvent(
    workspace: string,
    event: WorkspaceServiceEvent,
  ): void {
    if (this.workspaceStreamFailures.has(workspace)) return;
    const failure = (error: unknown) => this.workspaceFailure(workspace, error);
    try {
      const services = this.closing
        ? this.workspaceServices.get(workspace)
        : this.services(workspace);
      if (!services) return;
      const pending = services.publishSource(event);
      this.workspaceEventPending.add(pending);
      void pending
        .catch(failure)
        .finally(() => this.workspaceEventPending.delete(pending));
    } catch (error) {
      failure(error);
    }
  }

  private workspaceFailure(workspace: string, error: unknown): void {
    if ((error as { code?: string })?.code === 'WORKSPACE_SERVICES_CLOSED')
      return;
    if (this.workspaceStreamFailures.has(workspace)) return;
    const message = `workspace event persistence failed: ${String(error)}`;
    this.workspaceStreamFailures.set(workspace, message);
    this.error = message;
    if (isDesktopDataInUse(error)) this.options.onFatalError?.(error as Error);
    const origin = this.taskWorkspaces.get(workspace) ?? workspace;
    void this.taskServices
      .get(origin)
      ?.close()
      .catch(() => {});
    for (const runtime of [
      ...this.runtimes.values(),
      ...this.taskRuntimes.values(),
    ])
      if (
        (this.taskWorkspaces.get(runtime.options.workspace) ??
          runtime.options.workspace) === origin
      )
        void runtime.cancel({ keepQueue: false }).catch(() => {});
    if (!this.closing) this.publish();
  }
  /**
   * What stands at a workspace's path now. A conversation outlives its folder: it can be gone,
   * come back as another folder of the same name, or its path can lead somewhere else.
   */
  private workspaceNow(workspace: string): {
    bound?: WorkspaceBinding;
    now?: WorkspaceBinding;
    problem?: FolderProblem;
    /** The path leads to another folder than the one opened there: never followed. */
    elsewhere: boolean;
  } {
    const bound = this.workspaceRoots.get(workspace);
    const problem = folderProblem(workspace);
    let now: WorkspaceBinding | undefined;
    try {
      const canonical = realpathSync.native(workspace);
      const { dev, ino } = statSync(canonical, { bigint: true });
      now = { canonical, dev: String(dev), ino: String(ino) };
    } catch {
      /* Nothing there, or nothing this user may look at. */
    }
    return {
      bound,
      now,
      problem,
      elsewhere: !!now && now.canonical !== (bound?.canonical ?? workspace),
    };
  }
  private bindWorkspace(workspace: string): void {
    requireFolder(workspace);
    const canonical = realpathSync.native(workspace);
    const info = statSync(canonical, { bigint: true });
    const now = { canonical, dev: String(info.dev), ino: String(info.ino) };
    for (const name of [workspace, canonical]) {
      const bound = this.workspaceRoots.get(name);
      if (bound && bound.canonical !== canonical)
        throw Error(WORKSPACE_ELSEWHERE);
    }
    const bound = this.workspaceRoots.get(canonical);
    if (bound && (bound.dev !== now.dev || bound.ino !== now.ino))
      this.adoptWorkspace(now);
    for (const name of [workspace, canonical])
      if (!this.workspaceRoots.has(name)) this.workspaceRoots.set(name, now);
  }
  /**
   * The folder at a workspace's path was deleted and another made in its place. The person
   * trusts the path, as a restart has always taken it, so work goes on in the new folder. A
   * task's own worktree is Circle's, never made again by anyone else, and stays refused.
   */
  private adoptWorkspace(now: WorkspaceBinding): void {
    if (this.managedTaskCheckout(now.canonical))
      throw Error(WORKSPACE_ELSEWHERE);
    for (const [name, bound] of this.workspaceRoots)
      if (bound.canonical === now.canonical) this.workspaceRoots.set(name, now);
    this.workspaceServices.get(now.canonical)?.adoptRoot();
    // A task queue that waits for an explicit start was started for the folder before this one
    const tasks = this.taskServices.get(now.canonical);
    if (tasks && this.taskStartRequired(now.canonical)) {
      this.taskServices.delete(now.canonical);
      void tasks.close().catch(() => {});
    }
  }
  /** Every folder a stored conversation works in, and the project a worktree's came from. */
  private storedFolders(): Set<string> {
    return new Set(
      this.store
        .list(undefined, true, true)
        .flatMap((row) =>
          row.origin_workspace
            ? [row.workspace, row.origin_workspace]
            : [row.workspace],
        ),
    );
  }
  /** The folder itself, for work that needs it. One that is gone is named in the error. */
  private workspaceRoot(workspace: string): string {
    const { bound, now, problem, elsewhere } = this.workspaceNow(workspace);
    if (!bound && !this.storedFolders().has(workspace))
      throw Error('workspace authorization is missing; reopen the folder');
    if (elsewhere) throw Error(WORKSPACE_ELSEWHERE);
    if (problem || !now)
      throw new WorkspaceFolderError(workspace, problem ?? 'missing');
    // Gone when Circle started, and back since
    if (!bound) this.bindWorkspace(workspace);
    else if (bound.dev !== now.dev || bound.ino !== now.ino)
      this.adoptWorkspace(now);
    return now.canonical;
  }
  /**
   * For what a conversation can do without its folder: that may be gone, but its path may not
   * lead to another one, whose files and settings would come into the conversation.
   */
  private workspacePath(workspace: string): void {
    if (this.workspaceNow(workspace).elsewhere)
      throw Error(WORKSPACE_ELSEWHERE);
  }
  private trustedWorkspace(workspace: string): string {
    const canonical = this.workspaceRoot(workspace);
    const origin = this.taskWorkspaces.get(canonical) ?? canonical;
    if (origin !== canonical) this.trustedWorkspace(origin);
    if (!isFolderTrusted(loadSettings(this.home), origin))
      throw Error('trust this workspace first');
    return canonical;
  }
  /** Trust alone, for what is not in the folder: that may be gone, but its path may not lead elsewhere. */
  private trustedPath(workspace: string): void {
    this.workspacePath(workspace);
    const origin = this.taskWorkspaces.get(workspace) ?? workspace;
    if (!isFolderTrusted(loadSettings(this.home), origin))
      throw Error('trust this workspace first');
  }
  /** Whether a write may make a deleted folder again: one the person trusts, never a task's worktree. */
  private canMakeFolder(workspace: string): boolean {
    return (
      folderProblem(workspace) === 'missing' &&
      !this.managedTaskCheckout(workspace) &&
      isFolderTrusted(loadSettings(this.home), workspace)
    );
  }
  /** Why a conversation's folder cannot be worked in, for the window; looks only. */
  private workspaceProblem(
    workspace: string,
  ): FolderProblem | 'elsewhere' | undefined {
    const { bound, now, problem, elsewhere } = this.workspaceNow(workspace);
    if (elsewhere) return 'elsewhere';
    if (problem || !now) return problem ?? 'missing';
    return bound &&
      (bound.dev !== now.dev || bound.ino !== now.ino) &&
      this.managedTaskCheckout(now.canonical)
      ? 'elsewhere'
      : undefined;
  }
  private githubProfile?: NativeGitHubConnection;
  private githubLeases = new Map<string, number>();
  private githubProviderLifetime = new AbortController();
  private githubAvailable(id: string): boolean {
    if (loadSettings(this.home).extensions.github?.enabled !== true) {
      this.githubLeases.clear();
      this.githubProviderLifetime.abort();
      return false;
    }
    return (this.githubLeases.get(id) ?? 0) > 0;
  }
  private githubInvocation(id: string) {
    const lifetime = this.githubProviderLifetime;
    return {
      signal: lifetime.signal,
      assertActive: () => {
        lifetime.signal.throwIfAborted();
        if (
          lifetime !== this.githubProviderLifetime ||
          !this.githubAvailable(id)
        )
          throw Error('GitHub extension is disabled');
      },
    };
  }
  private githubConnection(): NativeGitHubConnection | undefined {
    if (!this.options.workspaceTools?.ghPath) return undefined;
    return (this.githubProfile ??= new NativeGitHubConnection({
      dataDir: join(this.options.dataFolder ?? this.home, 'github-connection'),
      ghPath: this.options.workspaceTools.ghPath,
      nodePath: this.options.workspaceTools.runtimeExecutable,
      spawn: (file, args, options) => spawnPty(file, args, options),
      credentialStore: this.options.credentialStore
        ? {
            get: () => this.options.credentialStore!.get('github.com'),
            put: (token) =>
              this.options.credentialStore!.put('github.com', token),
            delete: () => this.options.credentialStore!.delete('github.com'),
          }
        : undefined,
    }));
  }
  private githubBackend(
    workspace: string,
    owner: () => string,
  ): GitHubConnectionBackend | undefined {
    const connection = this.githubConnection();
    if (!connection) return undefined;
    return githubWorkspaceBackend({
      connection,
      assertEnabled: () => {
        if (!this.githubAvailable(owner()))
          throw Error('GitHub extension is disabled');
      },
      providerSignal: () => this.githubProviderLifetime.signal,
      delivery: () => this.services(workspace).deliveryAdapter(),
      runWrite: async (method, params, callId, action) => {
        const sessionId = owner();
        const root = this.trustedWorkspace(workspace);
        return (await this.ledger()).run(
          {
            id: createHash('sha256')
              .update(JSON.stringify(['github', sessionId, callId]))
              .digest('hex'),
            sessionId,
            service: 'github',
            method,
            paramsHash: createHash('sha256')
              .update(JSON.stringify({ workspace: root, params }))
              .digest('hex'),
          },
          action,
        );
      },
      acquireLease: () => {
        const id = owner();
        if (loadSettings(this.home).extensions.github?.enabled !== true)
          throw Error('GitHub extension is disabled');
        if (this.githubProviderLifetime.signal.aborted)
          this.githubProviderLifetime = new AbortController();
        const lifetime = this.githubProviderLifetime;
        this.githubLeases.set(id, (this.githubLeases.get(id) ?? 0) + 1);
        return () => {
          if (
            lifetime !== this.githubProviderLifetime ||
            lifetime.signal.aborted
          )
            return;
          const next = (this.githubLeases.get(id) ?? 0) - 1;
          if (next > 0) this.githubLeases.set(id, next);
          else this.githubLeases.delete(id);
        };
      },
    });
  }
  private services(workspace: string): WorkspaceServices {
    const root = this.trustedWorkspace(workspace);
    let services = this.workspaceServices.get(root);
    if (!services) {
      const resourceStates = new Map<string, boolean>();
      const tools = this.options.workspaceTools ?? {
        runtimeExecutable: process.execPath,
        ghPath: 'gh',
      };
      services = new WorkspaceServices({
        workspaceRoot: root,
        dataDir: this.servicesFolder,
        eventStreamOptions: { run: this.appRun },
        ...tools,
        githubConnection: this.githubConnection(),
        enforceGitHubConnection: true,
        githubEnabled: (id) => this.githubAvailable(id),
        githubInvocation: (id) => this.githubInvocation(id),
        credentialStore: this.options.credentialStore
          ? {
              get: () => this.options.credentialStore!.get('github.com'),
              put: (token) =>
                this.options.credentialStore!.put('github.com', token),
              delete: () => this.options.credentialStore!.delete('github.com'),
            }
          : undefined,
        workspaceId: identity(root),
        credentialFiles: settingsForRun(this.home, root).settings
          .credential_files,
        emit: (event) => {
          this.options.emitWorkspaceEvent?.(event);
          // Output stays on its own stream. Publish session availability only
          // when resource ownership changes, including a shell exiting by itself.
          const active = this.nativeSessionActiveNow(event.sessionId, root);
          if ((resourceStates.get(event.sessionId) ?? false) !== active) {
            resourceStates.set(event.sessionId, active);
            this.publish();
          }
        },
        onPersistenceError: (error) => this.workspaceFailure(root, error),
      });
      this.workspaceServices.set(root, services);
      this.terminalTabs.watch(services.terminals);
    }
    services.setCredentialFiles(
      settingsForRun(this.home, root).settings.credential_files,
    );
    return services;
  }
  /** The terminal service of a conversation's folder, if one was opened; never opens one. */
  private terminalTabHost(conversation: string) {
    const row = this.store.get(conversation);
    const root = row && this.workspaceRoots.get(row.workspace)?.canonical;
    return root ? this.workspaceServices.get(root)?.terminals : undefined;
  }
  /** The window is told what Circle does with a conversation's tabs, when that changed. */
  private terminalTabsChanged(conversation: string): void {
    if (this.closing) return;
    const rows = this.terminalTabs.rows(conversation);
    const shown = JSON.stringify(rows);
    if (this.terminalTabRows.get(conversation) === shown) return;
    this.terminalTabRows.set(conversation, shown);
    this.options.emitTerminalTabs?.(conversation, rows);
  }
  /** The tabs each conversation's open approvals are for, as `local:<id>`. */
  private terminalTabApprovals(): Map<string, string[]> {
    const waits = new Map<string, string[]>();
    for (const { row } of this.pending.values()) {
      const terminal =
        row.kind === 'approval' ? row.input?.terminal : undefined;
      if (isLocalTerminal(terminal))
        waits.set(row.sessionId, [
          ...(waits.get(row.sessionId) ?? []),
          terminal,
        ]);
    }
    return waits;
  }
  /** An approval for a tab opened or closed: its state is `waiting`, or no longer. */
  private refreshTerminalTabWaits(): void {
    const waits = this.terminalTabApprovals();
    for (const conversation of new Set([
      ...waits.keys(),
      ...this.terminalTabWaits.keys(),
    ])) {
      const now = JSON.stringify((waits.get(conversation) ?? []).sort());
      if ((this.terminalTabWaits.get(conversation) ?? '[]') === now) continue;
      if (now === '[]') this.terminalTabWaits.delete(conversation);
      else this.terminalTabWaits.set(conversation, now);
      this.terminalTabsChanged(conversation);
    }
  }
  /**
   * The person takes one of their terminal tabs (`take`), hands it back (`return`) or
   * stops what Circle does on it (`stop`), from the window. The answer is the
   * conversation's tabs as they are now.
   */
  async terminalTabControl(
    conversation: string,
    session: string,
    action: LocalTerminalControl,
  ): Promise<LocalTerminalRow[]> {
    if (!this.store.get(conversation)) throw Error('session not found');
    const rows = await this.terminalTabs.control(conversation, session, action);
    this.terminalTabRows.set(conversation, JSON.stringify(rows));
    return rows;
  }
  /**
   * The person gave a terminal tab back. Circle is told in the conversation, and when a
   * wait was cut short it is asked to wait again. The tab stays in Circle's state until
   * that turn ends.
   */
  private terminalHandedBack(
    conversation: string,
    detail: { name: string; resume: boolean },
  ): void {
    const runtime =
      this.runtimes.get(conversation) ??
      [...this.taskRuntimes.values()].find(
        (item) => item.session.id === conversation,
      );
    if (!runtime || runtime.isClosing || this.closing) {
      this.terminalTabs.settleResuming(conversation);
      return;
    }
    const ordinal = /^terminal (\d+)$/.exec(detail.name)?.[1];
    // A tab the person named is called by that name, in quotes, as the window shows it
    const display = ordinal
      ? `the user gave terminal ${ordinal} back`
      : `the user gave “${detail.name}” back`;
    const prompt = detail.resume
      ? `The user gave ${detail.name} back. It is yours again. You were waiting on it: call terminal_wait on ${detail.name} now, with a pattern and a timeout_ms long enough. Do not use execute.`
      : `The user gave ${detail.name} back. It is yours again. Continue in that tab with the terminal tools. Do not use execute for it.`;
    this.handbackSessions.add(conversation);
    if (runtime.harness.busy) {
      runtime.harness.queue(prompt, 'followUp', undefined, {
        display,
        automatic: true,
      });
      this.publish();
      return;
    }
    // Circle's words, not the person's
    this.track(runtime.harness.run(prompt, display, undefined, {}), runtime);
  }
  /**
   * The person moved the command of an `execute` card into one of their terminal tabs.
   * It is typed there only where it runs as the card shows it, with the values of the
   * secrets the card names (LocalTerminals checks the tab and its line), and the card is
   * then answered for them: Circle's own shell does not run it, and the model is told
   * where it went.
   */
  private async runInTerminalTab(
    sessionId: string | undefined,
    p: Record<string, unknown>,
  ): Promise<Record<string, never>> {
    const id = text(p.id, 'interaction');
    const pending = this.pending.get(id);
    if (
      !pending ||
      pending.signal.aborted ||
      pending.row.revision !== p.revision ||
      pending.row.sessionId !== sessionId
    )
      throw Error('stale interaction');
    const row = pending.row;
    const shown =
      row.kind === 'approval' &&
      row.tool === 'execute' &&
      typeof row.command === 'string'
        ? row.command.trim()
        : '';
    if (!shown) throw Error('only a command can move into a terminal tab');
    const session = text(p.terminal, 'terminal');
    if (!isLocalTerminal(session))
      throw Error("that is not one of the user's terminal tabs");
    const still = () =>
      this.pending.get(id) === pending && !pending.signal.aborted;
    const owner = row.sessionId
      ? (this.runtimes.get(row.sessionId) ??
        [...this.taskRuntimes.values()].find(
          (task) => task.session.id === row.sessionId,
        ))
      : undefined;
    const name = await this.terminalTabs.typeForPerson(
      row.sessionId,
      session,
      // What execute would run: the card shows each secret by its name, an MCP entry's token among them
      expandVariables(shown, owner?.runSecrets() ?? loadSecrets(this.home)),
      still,
    );
    if (!still()) return {};
    const answer = `reject: the user moved this command into ${name}; it was typed there. Do not call execute. Use terminal_wait on ${session} if you still need the result.`;
    this.pending.delete(id);
    this.history.push({ ...row, status: 'recorded', decision: answer });
    pending.resolve(answer);
    return {};
  }
  /** A give-back's turn has finished: the tab leaves Circle's resumed state. */
  private settleHandback(conversation: string): void {
    if (!this.handbackSessions.has(conversation)) return;
    const runtime = this.runtimes.get(conversation);
    if (
      runtime?.harness.busy ||
      (runtime?.harness.pendingMessageCount ?? 0) > 0
    )
      return;
    this.handbackSessions.delete(conversation);
    this.terminalTabs.settleResuming(conversation);
  }
  private externalFiles?: ExternalFileGrants;
  private externalGrantOwners = new Map<string, AgentRuntime>();
  private externalSelectionEpoch = 0;
  private externalBlocked = new Set<string>();
  /** Why a session's last deletion failed. It stays in deletion, with its history, until
   * deleting it again succeeds (#195). */
  private deletionFailures = new Map<string, string>();
  private externalRegistry(): ExternalFileGrants {
    const registry = (this.externalFiles ??= new ExternalFileGrants({
      protectedRoots: [
        this.home,
        this.options.dataFolder ?? this.home,
        ...circleDataFolders(),
      ],
    }));
    // Project credential patterns can change while an approval is pending.
    // Apply the conservative union before every capability read/commit check.
    registry.setCredentialFiles([
      ...new Set(
        [...this.runtimes.values()].flatMap(
          (owner) =>
            settingsForRun(this.home, owner.options.workspace).settings
              .credential_files,
        ),
      ),
    ]);
    return registry;
  }
  private externalOwner(
    sessionId: string,
    access: 'read' | 'write',
    selected = false,
  ): AgentRuntime {
    const owner = this.runtimes.get(sessionId);
    if (
      this.closing ||
      this.externalBlocked.has(sessionId) ||
      !owner ||
      owner.session.id !== sessionId ||
      owner.isClosing ||
      this.runtimes.lifecycle(sessionId) !== 'open' ||
      owner.viewOnly ||
      this.metadata.archivedAt(sessionId) ||
      (selected &&
        (this.selectedSessionId !== sessionId || this.viewedSessionId))
    )
      throw Error(
        'external file session is stale, read-only, archived or closed',
      );
    if (access === 'write' && owner.harness.planMode)
      throw Error('external file writes are unavailable in plan mode');
    this.trustedWorkspace(owner.options.workspace);
    return owner;
  }
  /** Native parent capability path only; never a public RuntimeCommand. */
  async grantExternalFile(
    sessionId: string,
    path: string,
    access: 'read' | 'readwrite',
  ) {
    const permission = access === 'readwrite' ? 'write' : 'read';
    const owner = this.externalOwner(sessionId, permission, true);
    if (!['read', 'readwrite'].includes(access))
      throw Error('invalid external file access');
    owner.sandbox.checkCredentialPath(path);
    if (owner.sandbox.isInside(path))
      throw Error('choose a file outside this workspace');
    const epoch = this.externalSelectionEpoch;
    const grant = await this.externalRegistry().mint(sessionId, path, access);
    try {
      if (
        epoch !== this.externalSelectionEpoch ||
        this.externalOwner(sessionId, permission, true) !== owner
      )
        throw Error('session changed while selecting the external file');
      this.externalGrantOwners.set(sessionId, owner);
      return grant;
    } catch (error) {
      if (
        this.externalRegistry()
          .list(sessionId)
          .some((entry) => entry.id === grant.id)
      )
        await this.externalRegistry().revoke(sessionId, grant.id);
      throw error;
    }
  }
  async revokeExternalFileGrant(
    sessionId: string,
    id: string,
  ): Promise<{ revoked: boolean }> {
    // Revocation is authority removal and stays available after navigation or deletion.
    const exists =
      this.externalFiles?.list(sessionId).some((grant) => grant.id === id) ??
      false;
    if (exists) await this.externalFiles!.revoke(sessionId, id);
    return { revoked: exists };
  }
  private authorizeExternal(
    owner: AgentRuntime,
    path: string,
    access: FileAccess,
  ) {
    const sessionId = owner.session.id;
    // Auto mode asks before no command, so read_file reads there what a command would
    const open = access === 'text' && owner.mode === 'auto';
    // A task of the task list is no conversation, and holds no grant
    const task = open && [...this.taskRuntimes.values()].includes(owner);
    if (
      !task &&
      this.externalOwner(sessionId, access === 'write' ? 'write' : 'read') !==
        owner
    )
      throw Error('external file belongs to another session runtime');
    if (open) {
      owner.sandbox.checkCredentialPath(path);
      this.externalRegistry().checkPath(path);
      return;
    }
    const grantOwner = this.externalGrantOwners.get(sessionId);
    if (grantOwner && grantOwner !== owner)
      throw Error(
        'external file grant belongs to an earlier session runtime; select the file again',
      );
    owner.sandbox.checkCredentialPath(path);
    if (
      !grantOwner ||
      !this.externalRegistry().allows(
        sessionId,
        path,
        access === 'write' ? 'write' : 'read',
      )
    ) {
      // The model reads this too: it learns where a command's output can be read back
      const folder = access === 'write' ? '' : owner.commandOutputFolder();
      throw Error(
        'file is outside this session workspace or lacks an exact-file grant; open a project folder as a workspace and start a session there, or grant one existing text file in settings → file access for this session' +
          (folder
            ? `. To read a command's output, have the command write it into ${folder} and read it there`
            : ''),
      );
    }
  }
  private fileRewinds = new WeakMap<AgentRuntime, FileRewindJournal>();
  // Documents of the other checkouts of a workspace's repository, one per checkout root
  private worktreeDocuments = new Map<string, WorkspaceDocuments>();
  private fileMutations(
    workspace: string,
    runtime: () => AgentRuntime,
  ): FileMutations {
    // Where a file lives: the workspace, another checkout of its repository (read and
    // written as the workspace is, through documents of its own root), or outside both,
    // where only an exact grant reaches it. One change touches one place.
    const place = (path: string): string => {
      const sandbox = runtime().sandbox;
      if (sandbox.isInside(path)) return 'workspace';
      return sandbox.worktreeRoot(canonicalPath(path)) ?? 'external';
    };
    const domain = (changes: { path: string }[]) => {
      const places = new Set(changes.map((change) => place(change.path)));
      if (places.size > 1)
        throw Error(
          'changes to more than one of the workspace, a worktree and external files are unsupported at once; no files changed',
        );
      return [...places][0] ?? 'workspace';
    };
    const documentsAt = (where: string): WorkspaceDocuments => {
      if (where === 'workspace') return this.services(workspace).documents;
      let documents = this.worktreeDocuments.get(where);
      if (!documents) {
        documents = new WorkspaceDocuments(where, {
          credentialFiles: settingsForRun(this.home, workspace).settings
            .credential_files,
        });
        this.worktreeDocuments.set(where, documents);
      }
      return documents;
    };
    const inDocuments = (documents: WorkspaceDocuments, path: string) =>
      relative(documents.root, canonicalPath(path)).split(sep).join('/');
    return {
      authorize: (path, sessionId, access) => {
        const owner = runtime();
        // A subagent has a session of its own and works for the conversation that started it
        if (owner.session.id !== owner.conversationOf(sessionId))
          throw Error('external file grant belongs to another session');
        this.authorizeExternal(owner, path, access);
      },
      restoreAtomic: async (changes, signal) => {
        const where = domain(changes);
        if (where === 'external') {
          const owner = runtime();
          for (const change of changes)
            this.authorizeExternal(owner, change.path, 'write');
          return this.externalRegistry().restoreAtomic(
            owner.session.id,
            changes,
            signal,
          );
        }
        const documents = documentsAt(where);
        await documents.restoreAtomic(
          changes.map((change) => ({
            ...change,
            path: inDocuments(documents, change.path),
          })),
          { signal },
        );
      },
      read: async (path, signal, access) => {
        const where = place(path);
        if (where === 'external') {
          const owner = runtime();
          const registry = this.externalRegistry();
          this.authorizeExternal(owner, path, access ?? 'read');
          if (access !== 'text' || owner.mode !== 'auto')
            return registry.read(owner.session.id, path, signal);
          // An edit needs the version its grant gives. A file that was replaced since is read without the grant
          if (registry.allows(owner.session.id, path))
            try {
              return await registry.read(owner.session.id, path, signal);
            } catch {
              signal.throwIfAborted();
            }
          const document = await registry
            .ungranted(path)
            .snapshot(basename(path), { signal });
          return {
            path,
            content: document?.content ?? null,
            revision: document?.revision ?? null,
            mode: document?.mode,
          };
        }
        // Nothing is in a deleted folder: a write there finds no file and makes the folder
        if (where === 'workspace' && this.canMakeFolder(workspace))
          return { path, content: null, revision: null };
        const documents = documentsAt(where);
        const document = await documents.snapshot(
          inDocuments(documents, path),
          { signal },
        );
        return {
          path,
          content: document?.content ?? null,
          revision: document?.revision ?? null,
          mode: document?.mode,
        };
      },
      readLarge: async (path, signal, use) => {
        const where = place(path);
        if (where === 'external') {
          const owner = runtime();
          this.authorizeExternal(owner, path, 'text');
          // A file is granted within the limit of an edit, so elsewhere than in auto mode one outside is read whole
          return owner.mode === 'auto'
            ? this.externalRegistry()
                .ungranted(path)
                .readLarge(basename(path), use, { signal })
            : undefined;
        }
        if (where === 'workspace' && this.canMakeFolder(workspace))
          return undefined;
        const documents = documentsAt(where);
        return documents.readLarge(inDocuments(documents, path), use, {
          signal,
        });
      },
      apply: async (changes, signal) => {
        const where = domain(changes);
        if (where === 'external') {
          const owner = runtime();
          for (const change of changes)
            this.authorizeExternal(owner, change.path, 'write');
          return this.externalRegistry().apply(
            owner.session.id,
            changes,
            signal,
          );
        }
        if (
          where === 'workspace' &&
          this.canMakeFolder(workspace) &&
          changes.every(
            (change) =>
              change.content !== null && change.expectedRevision === null,
          )
        )
          mkdirSync(workspace, { recursive: true });
        const documents = documentsAt(where);
        const result = await documents.applyChanges(
          changes.map((change) => ({
            ...change,
            path: inDocuments(documents, change.path),
          })),
          { signal },
        );
        if (result.status !== 'applied')
          throw Object.assign(
            Error(
              `committed paths: ${result.committedPaths.length ? result.committedPaths.join(', ') : '(none)'}; failures: ${result.failures.map((f) => `${f.path}: ${f.message}`).join('; ')}`,
            ),
            { committedPaths: result.committedPaths },
          );
      },
    };
  }
  private taskVerifier(
    workspace: string,
    baseline: string,
  ): ReturnType<typeof createTaskVerifier> {
    const root = this.trustedWorkspace(workspace);
    const key = `${root}\0${baseline}`;
    let verifier = this.taskVerifiers.get(key);
    if (!verifier) {
      verifier = createTaskVerifier({
        workspace: root,
        baseline,
        dataDir: join(
          this.options.dataFolder ?? this.home,
          'verification',
          identity(root),
          baseline,
        ),
        runtimeExecutable:
          this.options.workspaceTools?.runtimeExecutable ?? process.execPath,
        withBuildResource: (run, _signal, context) =>
          context.withResource('build', run),
        createReviewer: (task, context) =>
          this.createRuntime(context.worktree, undefined, task, 'reviewer'),
      });
      this.taskVerifiers.set(key, verifier);
    }
    return verifier;
  }
  private assertTaskSettings(): void {
    if (this.taskSettingsError) throw Error(this.taskSettingsError);
  }
  private taskStartRequired(workspace: string): boolean {
    const root = this.taskWorkspaces.get(workspace) ?? workspace;
    if (!this.taskQueuesPausedForSettings) return false;
    const binding = this.workspaceRoots.get(root);
    const started = binding && this.taskQueuesStarted.get(binding.canonical);
    return (
      !started || started.dev !== binding!.dev || started.ino !== binding!.ino
    );
  }
  private persistTaskRecovery(workspace?: string): void {
    const started = this.taskSettingsError
      ? new Map<string, TaskSettingsWorkspace>()
      : new Map(this.taskQueuesStarted);
    if (workspace) {
      this.assertTaskSettings();
      const granted = this.trustedWorkspace(workspace);
      const root = this.trustedWorkspace(
        this.taskWorkspaces.get(granted) ?? granted,
      );
      const binding = this.workspaceRoots.get(root)!;
      started.set(root, { ...binding });
    }
    mkdirSync(
      join(this.options.dataFolder ?? this.home, 'workspace-services'),
      {
        recursive: true,
        mode: 0o700,
      },
    );
    writePrivateJson(this.taskSettingsRecoveryPath, {
      version: 1,
      startedWorkspaces: [...started.values()],
    });
    this.taskQueuesPausedForSettings = true;
    this.taskQueuesStarted = started;
  }
  private collaboration(
    workspace: string,
    ownerSessionId: string,
  ): TaskService {
    this.assertTaskSettings();
    const granted = this.trustedWorkspace(workspace);
    const root = this.taskWorkspaces.get(granted) ?? granted;
    let service = this.taskServices.get(root);
    if (!service) {
      service = new TaskService({
        workspace: root,
        resources: this.taskResources,
        settingsPath: this.taskSettingsPath,
        autoStart: !this.taskStartRequired(root),
        dataDir: join(
          this.options.dataFolder ?? this.home,
          'collaboration',
          identity(root),
        ),
        createRuntime: (task, context) => {
          this.taskWorkspaces.set(realpathSync.native(context.worktree), root);
          this.taskVerifier(root, task.spec.baseline);
          return this.createRuntime(context.worktree, undefined, task);
        },
        verify: (task, context) =>
          this.taskVerifier(root, task.spec.baseline)(task, context),
        onRuntimeCreated: (task, runtime) => {
          this.taskRuntimes.set(task.spec.id, runtime);
          this.activeRuns.add(runtime.session.id);
          this.taskSessionIds.add(runtime.session.id);
        },
        onRuntimeClosed: (task, runtime) => {
          this.taskRuntimes.delete(task.spec.id);
          this.activeRuns.delete(runtime.session.id);
          this.taskSessionIds.delete(runtime.session.id);
          if (this.active === runtime) {
            this.viewedSessionId = runtime.session.id;
            const parent = task.spec.sessionId
              ? this.runtimes.get(task.spec.sessionId)
              : undefined;
            this.active = parent ?? [...this.runtimes.values()][0] ?? runtime;
          }
        },
        emit: (event) => {
          const task = event.taskId
            ? service?.getTask(event.taskId)
            : undefined;
          this.workspaceEvent(root, {
            workspaceId: identity(root),
            sessionId: task?.spec.sessionId ?? ownerSessionId,
            service: 'tasks',
            resourceId: event.taskId ?? 'collaboration',
            epoch: event.epoch,
            seq: event.seq,
            at: new Date(event.createdAt).toISOString(),
            // What happened, for a window that lists the tasks again: what a task's commands
            // print is in the task's own records.
            data: {
              type: event.type,
              taskId: event.taskId,
              attempt: event.attempt,
            },
          });
          if (TASK_STATUS_EVENTS.has(event.type)) this.queueTaskProjection();
        },
      });
      this.taskServices.set(root, service);
    }
    return service;
  }
  private queueTaskProjection(): void {
    if (this.closing || this.taskProjectionPending) return;
    this.taskProjectionPending = true;
    queueMicrotask(() => {
      this.taskProjectionPending = false;
      if (!this.closing) this.publish();
    });
  }
  /** `row`, when the caller has listed it, saves reading the session again. */
  private taskAgentAttempts(
    ownerSessionId: string,
    row?: CheckpointSession,
  ): {
    records: readonly TaskRecord[];
    archived: boolean;
  } {
    const owner = row ?? this.store.get(ownerSessionId);
    if (!owner) return { records: [], archived: true };
    const root = this.taskWorkspaces.get(owner.workspace) ?? owner.workspace;
    const live = this.taskServices.get(root);
    if (live) {
      this.taskProjectionErrors.delete(`${root}:${ownerSessionId}`);
      return { records: live.taskAttempts(ownerSessionId), archived: false };
    }
    const key = `${root}:${ownerSessionId}`;
    if (this.archivedTaskAttempts.has(key))
      return { records: this.archivedTaskAttempts.get(key)!, archived: true };
    try {
      const records = readArchivedTaskAttempts({
        dataDir: join(
          this.options.dataFolder ?? this.home,
          'collaboration',
          identity(root),
        ),
        workspace: root,
        ownerSessionId,
      });
      this.archivedTaskAttempts.set(key, records);
      this.taskProjectionErrors.delete(key);
      return { records, archived: true };
    } catch (error) {
      this.taskProjectionErrors.set(key, {
        message: `could not read agent task history: ${(error as Error).message}`,
        workspace: root,
        worktrees: join(
          this.options.dataFolder ?? this.home,
          'collaboration',
          identity(root),
          'worktrees',
        ),
      });
      return { records: [], archived: true };
    }
  }
  private nativeTaskAgents(
    inputs: HistoryInputs,
    owners: readonly CheckpointSession[],
  ): AgentRecord[] {
    const agents = new Map<string, AgentRecord>();
    for (const owner of owners) {
      const { records, archived } = this.taskAgentAttempts(owner.id, owner);
      for (const task of records) {
        const sources = [
          {
            sessionId: task.runtimeSessionId,
            workspace: task.worktree,
            role: 'worker' as const,
            access: task.spec.access,
            state: task.runtimeState ?? task.state,
          },
          ...(task.reviewers ?? []).map((reviewer) => ({
            sessionId: reviewer.sessionId,
            workspace: reviewer.workspace,
            role: 'reviewer' as const,
            access: 'readonly' as const,
            state: reviewer.state,
          })),
        ];
        for (const source of sources) {
          if (!source.sessionId || !source.workspace) continue;
          const child = this.store.get(source.sessionId);
          if (!child || child.workspace !== canonicalPath(source.workspace))
            continue;
          // Native tasks intentionally retain their own top-level session row. The
          // durable task ledger supplies parent identity without altering approvals.
          const recovery =
            archived && taskNeedsReconciliation({ state: source.state });
          this.taskWorkspaces.set(child.workspace, task.spec.workspace);
          agents.set(child.id, {
            id: child.id,
            sessionId: owner.id,
            name:
              child.title ||
              task.spec.prompt.split(/\r\n|\r|\n/u)[0] ||
              'agent',
            description: task.spec.prompt,
            activity: this.activities.get(child.id)?.activity,
            status:
              recovery ||
              ['waiting', 'blocked', 'needs_review'].includes(source.state)
                ? 'waiting'
                : ['queued', 'preparing', 'running', 'cancelling'].includes(
                      source.state,
                    )
                  ? 'running'
                  : 'completed',
            model: child.model,
            tokens: 0,
            messages: this.sessionHistory(child.id, child.head, inputs, child)
              .messages,
            workspaceId: identity(child.workspace),
            resourceSessionId: child.id,
            readOnly: source.access === 'readonly',
            task: {
              id: task.spec.id,
              role: source.role,
              attempt: task.attempt,
              state: task.state,
              access: source.access,
              baseline: task.spec.baseline,
              runtimeState: source.state,
              ...(recovery
                ? { recovery: 'needs_reconciliation' as const }
                : {}),
            },
          });
        }
      }
    }
    return [...agents.values()];
  }
  private sourceTask(sessionId: string): TaskRecord | undefined {
    const child = this.store.get(sessionId);
    if (!child) return undefined;
    for (const owner of this.store.list(undefined, true)) {
      const { records } = this.taskAgentAttempts(owner.id);
      const task = records.find(
        (task) =>
          (task.runtimeSessionId === sessionId &&
            task.worktree &&
            canonicalPath(task.worktree) === child.workspace) ||
          (task.reviewers ?? []).some(
            (reviewer) =>
              reviewer.sessionId === sessionId &&
              canonicalPath(reviewer.workspace) === child.workspace,
          ),
      );
      if (task) {
        this.taskWorkspaces.set(child.workspace, task.spec.workspace);
        return task.runtimeSessionId === sessionId
          ? task
          : { ...task, spec: { ...task.spec, access: 'readonly' } };
      }
    }
    // A corrupt ledger cannot identify an old child's access mode. Fail closed
    // for its managed worktrees, not for ordinary parents or other workspaces.
    // Both read-only and write tasks currently receive trees in this directory.
    for (const failure of this.taskProjectionErrors.values())
      if (
        folderContains(canonicalPath(failure.worktrees), child.workspace) ||
        (child.workspace !== failure.workspace &&
          this.taskWorkspaces.get(child.workspace) === failure.workspace)
      )
        throw Error(
          'agent source permission could not be verified; inspect task history error',
        );
    return undefined;
  }
  /** The record of operations if there is one: reading or clearing it makes none. */
  private savedLedger(): Promise<OperationLedger> | undefined {
    const saved = join(
      this.options.dataFolder ?? this.home,
      'workspace-operations',
      'operations.sqlite',
    );
    return (
      this.operationLedger ?? (existsSync(saved) ? this.ledger() : undefined)
    );
  }
  private ledger(): Promise<OperationLedger> {
    return (this.operationLedger ??= OperationLedger.open({
      directory: join(
        this.options.dataFolder ?? this.home,
        'workspace-operations',
      ),
      redactError: (error) => {
        const code = (error as { code?: string })?.code;
        if (code === 'DOCUMENT_CONFLICT')
          return 'file changed on disk; reload and compare your draft before saving';
        return 'operation failed; inspect effects before retrying';
      },
    }).catch((error) => {
      // Another program may have it for now: it is opened again when it is next needed
      this.operationLedger = undefined;
      throw error;
    }));
  }
  private async workspaceOperation(
    command: RuntimeCommand,
    workspace: string,
    request: WorkspaceServiceRequest,
    action: () => Promise<unknown>,
  ): Promise<unknown> {
    const reads: Record<string, string[]> = {
      documents: [
        'read',
        'refresh',
        'resolveSource',
        'readPlanFolder',
        'readImage',
      ],
      terminal: ['list', 'replay', 'resolveCommand'],
      git: ['status', 'snapshot', 'changes', 'diff', 'branches'],
      tasks: ['list', 'events', 'artifacts', 'readArtifact'],
      delivery: ['status', 'checks', 'logs'],
      pulls: ['overview', 'failedLog'],
    };
    const read =
      request.service === 'events' ||
      (request.service === 'terminal' &&
        request.method === 'command' &&
        ['list', 'replay'].includes(String(request.params?.action))) ||
      reads[request.service]?.includes(request.method) ||
      (request.service === 'tasks' &&
        request.method === 'settings' &&
        request.params?.limits === undefined) ||
      (request.service === 'delivery' &&
        request.method === 'login' &&
        request.params?.action === 'poll');
    if (read) return action();
    const paramsHash = createHash('sha256')
      .update(
        JSON.stringify({
          workspace,
          grant: this.workspaceRoots.get(workspace),
          params: request.params ?? {},
        }),
      )
      .digest('hex');
    const sessionId = command.sessionId!;
    if (
      this.movingCheckouts.has(sessionId) ||
      this.store.get(sessionId)?.workspace !== workspace
    )
      throw Error('wait for the worktree switch to finish');
    const active = this.activeWorkspaceMutations;
    active.set(sessionId, (active.get(sessionId) ?? 0) + 1);
    try {
      return await (
        await this.ledger()
      ).run(
        {
          id: command.id,
          sessionId,
          service: request.service,
          method: request.method,
          paramsHash,
        },
        action,
      );
    } finally {
      const remaining = active.get(sessionId)! - 1;
      if (remaining) active.set(sessionId, remaining);
      else active.delete(sessionId);
    }
  }
  /** Existing runtimes only: resolving a card must never open a runtime or spawn. */
  private commandTerminalSource(
    viewSessionId: string,
    sourceSessionId: string,
    emergency: boolean,
  ): CommandTerminalSource | undefined {
    const view = this.store.get(viewSessionId);
    const source = this.store.get(sourceSessionId);
    const runtime =
      this.runtimes.get(sourceSessionId) ??
      [...this.taskRuntimes.values()].find(
        (runtime) => runtime.session.id === sourceSessionId,
      );
    if (
      !view ||
      !source ||
      (runtime && runtime.options.workspace !== source.workspace)
    )
      return;
    const root = this.workspaceRoots.get(source.workspace)?.canonical;
    if (!root) return;
    let allowLive = sourceSessionId === viewSessionId;
    if (sourceSessionId !== viewSessionId) {
      // Notification ownership is deliberately irrelevant. Only the actual
      // TaskService ledger may grant a parent access to an execution session.
      const owned = [...this.taskServices.values()].some((service) =>
        service
          .ownedRuntimeSessions(viewSessionId)
          .some(
            (child) =>
              child.sessionId === sourceSessionId &&
              child.worktree !== undefined &&
              this.workspaceRoots.get(canonicalPath(child.worktree))
                ?.canonical === root,
          ),
      );
      if (!owned && !emergency) this.sourceTask(viewSessionId);
      const archivedOwned =
        !owned &&
        !emergency &&
        this.taskAgentAttempts(viewSessionId).records.some((task) =>
          [
            { sessionId: task.runtimeSessionId, worktree: task.worktree },
            ...(task.reviewers ?? []).map((reviewer) => ({
              sessionId: reviewer.sessionId,
              worktree: reviewer.workspace,
            })),
          ].some(
            (child) =>
              child.sessionId === sourceSessionId &&
              child.worktree !== undefined &&
              this.workspaceRoots.get(canonicalPath(child.worktree))
                ?.canonical === root,
          ),
        );
      if (!owned && !archivedOwned) return;
      // Archived provenance grants reading only. A manually reopened old child
      // must not acquire input/stop authority from its previous parent ledger.
      allowLive =
        owned &&
        [...this.taskRuntimes.values()].some((child) => child === runtime);
    }
    if (!emergency) {
      if (
        this.metadata.archivedAt(viewSessionId) ||
        this.metadata.archivedAt(sourceSessionId)
      )
        throw Error('restore this session before continuing');
      for (const [id, workspace] of [
        [viewSessionId, view.workspace],
        [sourceSessionId, source.workspace],
      ]) {
        try {
          this.trustedWorkspace(workspace);
        } catch {
          // Restore only a proved ledger origin; this never resumes the child.
          this.sourceTask(id);
          this.trustedWorkspace(workspace);
        }
      }
    }
    const receipts = () =>
      this.store.tree(sourceSessionId).flatMap(({ message }) => {
        const tool = message.role === 'tool' && message.tool_call_id;
        const human = message.role === 'user' && message.shell?.id;
        if (!tool && !human) return [];
        return (message.commandExecutions ?? []).flatMap((receipt) => {
          if (
            receipt.executionSessionId !== sourceSessionId ||
            (tool
              ? receipt.toolCallId !== tool || receipt.userShellId !== undefined
              : receipt.userShellId !== human ||
                receipt.toolCallId !== undefined)
          )
            return [];
          const safe = commandExecutionReceipt({ ...receipt, outputPath: '' });
          return safe ? [safe] : [];
        });
      });
    // Loading an existing terminal journal never opens a runtime or executes a command.
    const services =
      this.workspaceServices.get(root) ??
      (!emergency && receipts().length
        ? this.services(source.workspace)
        : undefined);
    return {
      jobs: allowLive ? runtime?.jobs : undefined,
      receipts,
      ...(services
        ? { terminals: services.terminals, workspaceId: services.id }
        : {}),
    };
  }

  private async workspaceCommand(command: RuntimeCommand): Promise<unknown> {
    this.metadata.refresh();
    const id = text(command.sessionId, 'session');
    const row = this.store.get(id);
    if (!row) throw Error('session not found');
    if (this.runtimes.lifecycle(id) !== 'open')
      throw Error('session is deleting or deleted');
    const request = validateWorkspaceRequest(command.payload);
    if (
      this.movingCheckouts.has(id) &&
      ['terminal', 'tasks', 'inputs'].includes(request.service)
    )
      throw Error('wait for the worktree switch to finish');
    if (
      request.service === 'documents' &&
      this.sourceTask(id)?.spec.access === 'readonly'
    )
      assertReadonlyTaskRequest(request.service, request.method);
    if (
      request.service === 'inputs' &&
      (request.method === 'list' || request.params?.action !== 'resume')
    ) {
      const owner =
        this.runtimes.get(id) ??
        [...this.taskRuntimes.values()].find(
          (runtime) => runtime.session.id === id,
        );
      if (!owner) this.store.inputs.recover(id, randomUUID());
      if (request.method === 'list')
        return (
          owner?.harness.recoverableInputs ?? this.store.inputs.recoverable(id)
        );
      const result = owner
        ? owner.harness.resolveInputs(
            request.params as unknown as ResolveInputsRequest,
          )
        : this.store.inputs.resolve(
            id,
            randomUUID(),
            request.params as unknown as ResolveInputsRequest,
          );
      this.publish();
      return result;
    }
    if (
      request.service === 'terminal' &&
      ['resolveCommand', 'command'].includes(request.method)
    ) {
      const emergency =
        request.method === 'command' &&
        (request.params?.action === 'close' ||
          (request.params?.action === 'signal' &&
            ['SIGTERM', 'SIGKILL'].includes(
              String(
                (request.params?.params as Record<string, unknown> | undefined)
                  ?.signal,
              ),
            )));
      const access = {
        sourceFor: (view: string, source: string) =>
          this.commandTerminalSource(view, source, emergency),
      };
      return this.workspaceOperation(command, row.workspace, request, () =>
        request.method === 'resolveCommand'
          ? resolveCommandTerminal(access, id, request.params)
          : commandTerminalAction(access, id, request.params),
      );
    }
    const emergency =
      (request.service === 'terminal' &&
        ['signal', 'close'].includes(request.method)) ||
      (request.service === 'delivery' &&
        request.method === 'login' &&
        request.params?.action === 'cancel');
    if (emergency) {
      const existing = this.workspaceServices.get(row.workspace);
      if (!existing)
        throw Error('no native resources are owned by this session');
      return this.workspaceOperation(command, row.workspace, request, () =>
        existing.call(id, request.service, request.method, request.params),
      );
    }
    if (request.service === 'tasks' && request.method === 'cancel') {
      const origin = this.taskWorkspaces.get(row.workspace) ?? row.workspace;
      const existing = this.taskServices.get(origin);
      if (existing)
        return this.workspaceOperation(command, row.workspace, request, () =>
          existing.call(id, request.method, request.params),
        );
    }
    // A file the model wrote in the conversation's plan folder: Circle's own, read only
    if (request.service === 'documents' && request.method === 'readPlanFolder')
      return readPlanFolderFile(
        row.workspace,
        this.home,
        text(request.params?.path, 'path'),
      );
    if (request.service === 'operations') {
      // The record of what was done is Circle's own: it is read and acknowledged also when the
      // folder is gone
      this.trustedPath(row.workspace);
      const ledger = await this.ledger();
      if (request.method === 'list')
        return ledger.list({ ...request.params, sessionId: id });
      const operationId = text(request.params?.id, 'operation');
      let before: number | undefined;
      let found = false;
      do {
        const page = ledger.list({ sessionId: id, limit: 500, before });
        found = page.some((operation) => operation.id === operationId);
        if (found || page.length < 500) break;
        before = page[page.length - 1].cursor;
      } while (true);
      if (!found) throw Error('operation is not owned by this session');
      return ledger.acknowledgeUnknown(operationId, {
        note: text(request.params?.note, 'review note'),
      });
    }
    const workspace = this.trustedWorkspace(row.workspace);
    if (request.service === 'events')
      return this.services(workspace).replay(
        request.params?.after as { offset: number; seq: number } | undefined,
        request.params?.limit as number | undefined,
      );
    if (this.metadata.archivedAt(id))
      throw Error('restore this session before continuing');
    if (request.service === 'inputs') {
      const owner =
        this.runtimes.get(id) ??
        [...this.taskRuntimes.values()].find(
          (runtime) => runtime.session.id === id,
        ) ??
        this.runtimes.open(workspace, id);
      const result = owner.harness.resolveInputs(
        request.params as unknown as ResolveInputsRequest,
      );
      if (result.applied && result.action === 'resume' && !owner.busy) {
        this.jobWakes.get(owner)?.personSent();
        this.track(owner.harness.run(), owner);
      }
      this.publish();
      return result;
    }
    if (request.service === 'tasks')
      return this.workspaceOperation(command, workspace, request, async () => {
        // The limits belong to the application: they are read from and written to
        // the shared pool and its file, so this never opens a folder's scheduler.
        // A ledger that cannot be opened today must not hide the settings page.
        if (request.method === 'settings') {
          if (request.params?.limits === undefined)
            return {
              ...this.taskResources.getLimits(),
              ...(this.taskSettingsError
                ? { error: this.taskSettingsError }
                : {}),
              ...(this.taskStartRequired(workspace)
                ? { requiresStart: true }
                : {}),
            };
          const next = await writeTaskLimits(
            this.taskSettingsPath,
            request.params.limits,
            () => this.taskResources.getLimits(),
            (next) => {
              this.taskResources.setLimits(next);
              this.taskSettingsError = undefined;
            },
            // Only the recovery gate that is already exceptional is made durable
            // before the repair: a plain save must not pause the queues.
            this.taskSettingsError || this.taskStartRequired(workspace)
              ? () => this.persistTaskRecovery()
              : undefined,
          );
          this.publish();
          return next;
        }
        const service = this.collaboration(workspace, id);
        if (request.method === 'start' && this.taskStartRequired(workspace)) {
          // Persist the explicit intent before allowing queued work to start.
          this.persistTaskRecovery(workspace);
          this.publish();
        }
        return service.call(id, request.method, request.params);
      });
    // What the person types in a tab Circle is operating takes it over, before it lands
    if (request.service === 'terminal' && request.method === 'write')
      this.terminalTabs.typed(
        id,
        String(request.params?.id ?? request.params?.terminalId ?? ''),
        String(request.params?.data ?? ''),
      );
    return this.workspaceOperation(command, workspace, request, () =>
      this.services(workspace).call(
        id,
        request.service,
        request.method,
        request.params,
      ),
    );
  }
  private createRuntime(
    workspace: string,
    sessionId?: string,
    task?: TaskRecord,
    role: 'worker' | 'reviewer' = 'worker',
  ): AgentRuntime {
    // A saved conversation opens without its folder: its history is read, deleted or moved
    if (!sessionId || !folderProblem(workspace)) this.bindWorkspace(workspace);
    const settings = settingsForRun(this.home, workspace).settings;
    const taskPrefix = role === 'reviewer' ? 'review: ' : '';
    const taskSuffix = task && task.attempt > 1 ? ` · #${task.attempt}` : '';
    const taskTitle = task
      ? taskPrefix +
        task.spec.prompt
          .trim()
          .split(/\r\n|\r|\n/u)[0]!
          .replace(/\s+/gu, ' ') +
        taskSuffix
      : undefined;
    let runtime: AgentRuntime;
    const fileRewind = new FileRewindJournal(
      this.fileMutations(workspace, () => runtime),
    );
    const create = (session?: string) =>
      new AgentRuntime({
        workspace,
        // An after_tool hook that asks for a screenshot gets the page this conversation's browser shows
        ...(this.options.browser
          ? { hookScreenshot: hookScreenshot(this.options.browser) }
          : {}),
        // The recovered-input panel offers a closed runtime's queue back.
        preserveQueuedInputs: true,
        fileMutations: fileRewind.files,
        classifyTool: bindToolResource,
        executeTool: (tool, args, context, run) =>
          this.taskResources.executeTool(
            tool,
            args,
            context,
            run,
            task?.spec.allowedResources ?? TASK_RESOURCES,
          ),
        commandLauncher: this.options.workspaceTools?.commandSupervisorPath
          ? (request) =>
              createTerminalCommandLauncher({
                terminals: this.services(workspace).terminals,
                runtimeExecutable:
                  this.options.workspaceTools!.runtimeExecutable,
                supervisorPath:
                  this.options.workspaceTools!.commandSupervisorPath!,
                // Windows commands run in a ConPTY whose processes a Job object owns.
                windowsJobObject: process.platform === 'win32',
                executionEpoch: runtime.jobs.runName,
                stopExecution: (actualSessionId, executionId, reason) =>
                  runtime.jobs.stopExecution(
                    actualSessionId,
                    executionId,
                    reason,
                  ),
              })(request)
          : undefined,
        wrapModel: (model) =>
          wrapModelCompletion(model, (request, invoke) => {
            this.assertTaskSettings();
            return this.taskResources.withResource(
              'agent',
              () => {
                this.assertTaskSettings();
                return invoke(request);
              },
              request.signal,
            );
          }),
        home: this.home,
        // A sentence shows as a new session until its summary title arrives.
        holdTitle: true,
        beforeDelete: async () => {
          const { id } = runtime.session;
          // Which of its tasks' conversations go is known when the tasks have stopped
          await this.releaseSessionResources(id, workspace, false);
          const others = await this.joinTaskConversations(runtime);
          await this.options.beforeDelete?.(id);
          return others;
        },
        afterDelete: (ids) => {
          this.whenGone.get(runtime.session.id)?.(ids);
          void this.commandLogs.forget(ids);
        },
        userHome: this.options.userHome,
        ...(this.options.workspaceTools?.runtimeExecutable
          ? { nodeExecutable: this.options.workspaceTools.runtimeExecutable }
          : {}),
        ...(this.options.localSkillsRoot || this.options.userHome
          ? {
              localSkillsRoot:
                this.options.localSkillsRoot ??
                join(this.options.userHome!, '.agents', 'skills'),
            }
          : {}),
        localContext: !!task || isFolderTrusted(settings, workspace),
        // A conversation in the window has a person at it and keeps a memory of the model's
        // own; a task runs unattended and keeps none
        autoMemory: !task,
        settings,
        model:
          this.options.model ??
          (isReady(settings) ? undefined : new DisconnectedModel()),
        catalog: this.options.catalog?.(this.home),
        session,
        // Initialize only new persisted sessions. Restoring one or a later human
        // rename must never be overwritten by the internal Task <id> prompt.
        run: taskTitle
          ? { ...defaultRunOptions(), session_name: taskTitle }
          : undefined,
        extraTools: [
          ...(!task
            ? createCollaborationTools({
                sessionId: () => runtime.session.id,
                service: () =>
                  this.collaboration(
                    runtime.options.workspace,
                    runtime.session.id,
                  ),
              })
            : []),
          ...(this.options.browser
            ? browserTools(this.options.browser, {
                confirm: (_sessionId, approval, signal, callId) =>
                  approval.kind === 'upload'
                    ? this.confirmUpload(runtime, approval, signal, callId)
                    : approval.kind === 'download'
                      ? this.confirmDownload(runtime, approval, signal, callId)
                      : approval.kind === 'coordinate'
                        ? this.confirmCoordinate(
                            runtime,
                            approval,
                            signal,
                            callId,
                          )
                        : this.confirmCertificate(
                            runtime,
                            approval,
                            signal,
                            callId,
                          ),
                // Paths as the file tools take them (a credential file never goes), the
                // conversation to record and the values a replayed script takes
                ...runtimeBrowserOptions(() => runtime),
              }).map((tool) => bindToolResource(tool, 'browser'))
            : []),
          ...(this.options.terminal
            ? terminalTools(this.terminalTabs.port(this.options.terminal), {
                confirm: (_sessionId, approval, signal, callId) =>
                  this.confirmHostKey(runtime, approval, signal, callId),
                // The person's own terminal tabs, beside the device consoles
                tabs: this.terminalTabs,
                ...runtimeTerminalOptions(() => runtime),
              })
            : []),
          ...onboardingTools({
            home: () => this.home,
            secrets: () => loadSecrets(this.home),
            // The keys the person trusted when he connected are kept where the terminal panel keeps them, in the
            // application's data folder: the environment check reads that record, not one in home
            hostkeys: () =>
              new TrustedHostKeys(
                join(
                  this.options.dataFolder ?? this.home,
                  'terminal-host-keys.json',
                ),
              ),
            ...(this.options.terminal
              ? { terminal: this.terminalTabs.port(this.options.terminal) }
              : {}),
          }),
        ],
        approve: (call, signal, origin) =>
          this.approve(
            runtime,
            call,
            signal,
            task
              ? { ...origin, name: task.spec.id, agent: runtime.session.id }
              : origin,
          ),
        question: (args, signal, origin) =>
          this.question(
            runtime,
            args,
            signal,
            task
              ? { ...origin, name: task.spec.id, agent: runtime.session.id }
              : origin,
          ),
        secret: (request, signal, origin) =>
          this.secret(
            runtime,
            request,
            signal,
            task
              ? { ...origin, name: task.spec.id, agent: runtime.session.id }
              : origin,
          ),
        githubConnection: this.githubBackend(
          workspace,
          () => runtime.session.id,
        ),
        onExtensionStatus: () => this.publish(),
        // A server that signed in after the start, or went away, shows without waiting for a turn
        onMcpStatus: () => this.publish(),
        clientVersion: this.options.clientVersion,
        onVersionRequirement: async (requirement, mode) => {
          this.versionRequirement = {
            currentVersion: requirement.currentVersion,
            requiredVersion: requirement.requiredVersion,
            source: requirement.source,
            sourceName: requirement.sourceName,
            mode,
            status: mode === 'auto' ? 'updating' : 'pending',
          };
          this.publish();
          await this.options.onVersionRequirement?.(requirement, mode);
        },
        openUrl: async (url) => {
          this.openRequest = {
            id: randomUUID(),
            url,
            sessionId: runtime.session.id,
          };
          this.publish();
          this.options.openUrl?.(url);
        },
      });
    // A missing/deleted session is not a reason to discard other sessions.
    try {
      runtime = create(sessionId);
    } catch (error) {
      if (sessionId && String(error).includes('unknown session'))
        runtime = create();
      else throw error;
    }
    this.fileRewinds.set(runtime, fileRewind);
    if (task) this.taskSessionIds.add(runtime.session.id);
    runtime.bus.subscribe((event) => {
      if (task) {
        this.event(
          runtime,
          event,
          this.selectedSessionId === runtime.session.id,
        );
        if (event.kind === 'llm_token') return;
        const eventRoot =
          this.taskWorkspaces.get(realpathSync.native(workspace)) ?? workspace;
        this.workspaceEvent(eventRoot, {
          workspaceId: identity(eventRoot),
          sessionId: task.spec.sessionId ?? runtime.session.id,
          service: 'tasks',
          resourceId: task.spec.id,
          epoch: this.workspaceEpoch,
          seq: ++this.workspaceSeq,
          at: new Date().toISOString(),
          data: {
            kind: 'runtime-event',
            taskId: task.spec.id,
            attempt: task.attempt,
            event: { kind: event.kind },
          },
        });
      } else {
        if (event.kind === 'job_ended') this.jobWakes.get(runtime)?.jobEnded();
        this.event(runtime, event);
      }
    });
    // The jobs this conversation has said wait for the person's message, until a turn reads their notices
    const said = new Set<string>();
    // A task's runtime ends with its turn; only a conversation waits for its jobs.
    if (!task)
      this.jobWakes.set(
        runtime,
        new JobWake({
          hasNotice: () => runtime.jobs.hasNotices(runtime.session.id, true),
          occupied: () =>
            runtime.busy ||
            runtime.reviewsGoal ||
            [...this.pending.values()].some(
              (pending) => pending.row.sessionId === runtime.session.id,
            ),
          closed: () =>
            this.closing ||
            runtime.isClosing ||
            this.runtimes.lifecycle(runtime.session.id) !== 'open' ||
            Boolean(this.metadata.archivedAt(runtime.session.id)) ||
            (!this.options.model && !isReady(runtime.options.settings)) ||
            !isFolderTrusted(
              runtime.options.settings,
              runtime.options.workspace,
            ),
          start: (owed) => {
            const run = runtime.runJobNotices(owed);
            this.track(run, runtime);
            return run;
          },
          // A notice no turn starts for waits for the person's next message: a line in the conversation, as in the
          // terminal, placed after the last stored row and not stored in the history
          holding: (hold) => {
            // An active goal reads them in a turn of its own
            if (runtime.goal?.status === 'active') return false;
            const id = runtime.session.id;
            const news = unsaidNotices(runtime, said);
            if (news.length === 0) return;
            const rows = this.notices.get(id) ?? [];
            for (const notice of news)
              rows.push({
                id: `job-waits-${randomUUID()}`,
                after: runtime.store.get(id)?.head ?? null,
                text: waitingSentence(notice.line, hold),
                at: new Date().toISOString(),
              });
            this.notices.set(id, rows);
            this.publish();
          },
        }),
      );
    const tracker = new PlanCompletionTracker();
    tracker.reset(runtime.todos);
    this.planCompletions.set(runtime.session.id, tracker);
    if (runtime.options.settings.extensions.github?.enabled === true)
      void runtime.setBundledExtensionEnabled('github', true).catch(() => {});
    return runtime;
  }
  private persistLocation() {
    const location = {
      workspace: this.selectedWorkspace,
      sessionId: this.selectedSessionId,
    };
    const written = JSON.stringify(location);
    if (written === this.persistedLocation) return;
    writePrivateJson(join(this.home, 'desktop-session.json'), location);
    this.persistedLocation = written;
  }
  private projectJobs() {
    const outputs = new Map<string, JobOutput>();
    const jobs = [...this.runtimes.values()].flatMap((owner) =>
      owner.jobs.list().map((job) => ({
        id: `${job.sessionId}:${job.id}`,
        sessionId: job.sessionId,
        // A tool call that went on in the background shows as a watch does: its title and what it last said
        kind:
          job.kind === 'shell' || job.kind === 'adopted'
            ? ('command' as const)
            : job.kind === 'call'
              ? ('watch' as const)
              : job.kind,
        title: job.workflow?.line ?? job.title,
        ...(job.workflow?.lineZh ? { titleZh: job.workflow.lineZh } : {}),
        // A job that runs no command, such as a workflow's run, has its title there: it is none to show and copy
        ...(job.command && (job.kind === 'shell' || job.kind === 'adopted')
          ? { command: job.command }
          : {}),
        state:
          job.status === 'running'
            ? this.stoppedJobs.has(`${job.sessionId}:${job.id}`)
              ? ('stopping' as const)
              : ('running' as const)
            : job.status === 'done'
              ? ('completed' as const)
              : job.status === 'stopped'
                ? ('cancelled' as const)
                : ('failed' as const),
        elapsed: elapsed(job),
        ...(job.status === 'running' ? { since: job.started } : {}),
        ...(job.ended ? { endedAt: job.ended } : {}),
        output: this.jobOutput(job, outputs, owner),
        outputPath: job.virtualPath,
        stopRequested: this.stoppedJobs.has(`${job.sessionId}:${job.id}`),
        // A background subagent's job, by the session its record is: its stop and its
        // time in the subagents mode, while it works and after it has ended.
        ...(job.kind === 'agent' && job.agent ? { agentId: job.agent } : {}),
        // A workflow's run: its row is among the jobs, and `workflows` has where it stands
        ...(job.workflow ? { workflow: job.workflow.run } : {}),
        ...(job.execution?.terminal
          ? {
              terminal: job.execution.terminal,
              ...(job.execution.toolCallId
                ? { toolCallId: job.execution.toolCallId }
                : {}),
            }
          : {}),
      })),
    );
    this.jobOutputs = outputs;
    return jobs;
  }
  /**
   * The workflow runs that have a job, for the jobs mode: each phase with how its agents
   * stand, and the agents themselves. Only the runs started here: a run kept from an earlier
   * start of the application has no job any more, and no row, so the folder is not read.
   */
  private projectWorkflows(): WorkflowRunRecord[] {
    return [...this.runtimes.values()].flatMap((owner) =>
      owner.workflowRunViews(undefined, false).flatMap((run) => {
        const job = run.job ? owner.jobs.get(run.job) : undefined;
        if (!job) return [];
        // What a script names may hold a secret's value: it is masked here as it is in the agents' own records. All the
        // names go in one call, because each call reads the saved secrets anew.
        const stands = workflowPhases(run);
        const names = owner
          .redact(
            [
              workflowPhaseNow(run),
              ...stands.flatMap((phase) => [
                phase.title,
                ...phase.agents.map((agent) => agent.label),
              ]),
            ]
              // What separates the names cannot be part of one
              .map((name) => name.replaceAll('\0', ''))
              .join('\0'),
          )
          .split('\0')
          .values();
        const named = () => names.next().value ?? '';
        const phaseNow = named();
        const phases = stands.map((phase) => ({
          ...phase,
          title: named(),
          agents: phase.agents.map((agent) => ({ ...agent, label: named() })),
        }));
        const progress = workflowProgress(run);
        const agents = phases.flatMap((phase) =>
          phase.agents.map((agent): WorkflowAgentRow => ({
            index: agent.index,
            label: agent.label,
            phase: phase.title,
            state: agent.state,
            attempt: agent.attempt,
            tokens: agent.tokens,
            ...(agent.started
              ? {
                  elapsed: elapsed({
                    started: agent.started,
                    ended:
                      agent.state === 'running'
                        ? undefined
                        : (agent.ended ?? agent.started),
                  } as BackgroundJob),
                  ...(agent.state === 'running'
                    ? { since: agent.started }
                    : {}),
                }
              : {}),
            ...(agent.ended ? { endedAt: agent.ended } : {}),
            ...(agent.error ? { error: agent.error } : {}),
            ...(agent.result ? { result: agent.result } : {}),
            ...(agent.session ? { agentId: agent.session } : {}),
          })),
        );
        // A phase that has the same label more than once sent that work again: each says which send it is
        const sends = new Map<string, WorkflowAgentRow[]>();
        for (const agent of agents) {
          const key = `${agent.phase}\n${agent.label}`;
          const same = sends.get(key);
          if (same) same.push(agent);
          else sends.set(key, [agent]);
        }
        for (const same of sends.values())
          if (same.length > 1)
            for (const [at, agent] of same.entries()) agent.place = at + 1;
        return [
          {
            id: run.id,
            sessionId: job.sessionId,
            jobId: `${job.sessionId}:${job.id}`,
            name: run.name,
            logLine: run.logLine,
            ...(run.logLineZh ? { logLineZh: run.logLineZh } : {}),
            status: run.status,
            phase: phaseNow,
            done: progress.done,
            total: progress.total,
            phases: phases.map((phase) => {
              // The core counts an agent that was stopped with those that failed
              const stopped = phase.agents.filter(
                (agent) => agent.state === 'stopped',
              ).length;
              return {
                title: phase.title,
                total: phase.total,
                running: phase.running,
                waiting: phase.waiting,
                done: phase.done,
                failed: phase.failed - stopped,
                stopped,
              };
            }),
            agents,
          },
        ];
      }),
    );
  }
  /** What each workflow agent's session says it is, by the session: it is written once, so it is read once. */
  private agentOrigins = new Map<string, AgentOrigin>();
  /**
   * What each workflow agent is in its run, by the session its record is, so that every list can say which run and
   * phase it belongs to: a session's title has only the agent's type and its task. While its run has a job it is
   * called what its row there is, and after that what it was started as.
   */
  private workflowAgents(
    rows: readonly {
      id: string;
      parent_id: string | null;
      agent_origin?: string | null;
    }[],
    runs: readonly WorkflowRunRecord[],
  ): Map<string, AgentWorkflow> {
    const listed = new Map(
      runs.flatMap((run) =>
        run.agents.map((agent) => [
          [run.sessionId, run.id, agent.index].join('\n'),
          agent,
        ]),
      ),
    );
    const known: { id: string; parent: string; of: AgentOrigin }[] = [];
    // How often a phase sent a label: `#2` says something only when it was sent again
    const sends = new Map<string, number>();
    const label = (of: AgentOrigin) => [of.run, of.phase, of.label].join('\n');
    for (const row of rows) {
      if (!row.parent_id || !row.agent_origin) continue;
      const of =
        this.agentOrigins.get(row.id) ?? readAgentOrigin(row.agent_origin);
      if (!of) continue;
      this.agentOrigins.set(row.id, of);
      known.push({ id: row.id, parent: row.parent_id, of });
      sends.set(label(of), Math.max(sends.get(label(of)) ?? 1, of.send));
    }
    return new Map(
      known.map(({ id, parent, of }) => {
        const row = listed.get([parent, of.run, of.index].join('\n'));
        const place = row
          ? row.place
          : sends.get(label(of))! > 1
            ? of.send
            : undefined;
        return [
          id,
          {
            run: of.run,
            name: of.workflow,
            phase: row?.phase ?? of.phase,
            label: row?.label ?? of.label,
            index: of.index,
            ...(place ? { place } : {}),
            attempt: of.attempt,
          },
        ];
      }),
    );
  }
  /** A job's tail, read again only when its file has grown. An ended job's never changes. */
  private jobOutput(
    job: Pick<BackgroundJob, 'outputPath' | 'status' | 'sessionId' | 'origin'>,
    outputs: Map<string, JobOutput>,
    runtime: AgentRuntime,
  ): string {
    const known = this.jobOutputs.get(job.outputPath);
    if (known?.final) {
      outputs.set(job.outputPath, known);
      return known.text;
    }
    const shown = (text: string) =>
      runtime.jobs.redact(
        text,
        job.sessionId,
        undefined,
        undefined,
        undefined,
        job.origin?.secretNames,
      );
    let size: number | undefined;
    let text: string;
    try {
      size = statSync(job.outputPath).size;
      text =
        known?.size === size
          ? shown(known.text)
          : shown(
              plainJobOutput(readFileSync(job.outputPath, 'utf8')).trimEnd(),
            );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return `output file not found: ${job.outputPath}`;
      if (code === 'ERR_STRING_TOO_LONG' || code === 'ERR_FS_FILE_TOO_LARGE') {
        const message = `output exceeds V8 string limit; read ${job.outputPath}`;
        if (size !== undefined)
          outputs.set(job.outputPath, {
            size,
            text: message,
            final: job.status !== 'running',
          });
        return message;
      }
      throw error;
    }
    outputs.set(job.outputPath, {
      size,
      text,
      final: job.status !== 'running',
    });
    return text;
  }
  private compactionStates(id: string): CompactionSnapshot[] {
    const owner =
      this.runtimes.get(id) ??
      [...this.taskRuntimes.values()].find((r) => r.session.id === id);
    if (owner && !owner.isClosing) return owner.compactionHistory();
    // Most sessions never compacted: finding that out does not walk their history.
    if (!this.store.compactions.operations(id).length) return [];
    const operations = this.store.compactions.operations(
      id,
      this.store.ancestorIds(id),
    );
    const interrupted =
      operations.some((o) => o.snapshot.status === 'running') &&
      !sessionOccupied(this.home, id);
    return operations.map((operation) =>
      this.store.compactions.snapshot(operation.snapshot, interrupted),
    );
  }
  private compactionNotices(states: CompactionSnapshot[]) {
    return states
      .filter((s) => s.status !== 'running')
      .map((s) => ({
        id: 'compaction-' + s.operationId,
        after: s.branchHead,
        at: new Date(s.updatedAt).toISOString(),
        text: (s.status === 'failed' ? '✖ ' : '') + compactionNotice(s),
        compaction: s,
        completionFailure: s.failureCode as
          ModelCompletionFailureCode | undefined,
      }));
  }
  /**
   * A session's transcript, in the same objects while what they are made of is the same, so
   * that a publication costs what changed. History that nothing live touches is not read
   * again until its head, extent or labels move. A session with a runtime of its own is
   * walked each time, and keeps every row it did not change.
   */
  private sessionHistory(
    id: string,
    head: string | null,
    inputs: HistoryInputs,
    row?: CheckpointSession,
  ): SessionHistory {
    this.historiesRead.add(id);
    const owner =
      this.runtimes.get(id) ??
      [...this.taskRuntimes.values()].find((task) => task.session.id === id);
    const before = this.histories.get(id);
    const { priced, showHookAllow } = inputs;
    const attempts = this.taskAgentAttempts(id, row).records;
    const live = owner || attempts.length;
    const unchanged = [
      inputs.storeVersion,
      head,
      priced,
      showHookAllow,
      this.sessionEvents.get(id) ?? 0,
      this.failures.get(id)?.length,
      this.notices.get(id)?.length,
    ].join();
    // Nothing was written and nothing happened: no query or walk at all. A compaction left
    // running may die or come back with its process, which writes nothing, so it is looked at.
    if (!live && before?.unchanged === unchanged && !before.compacting)
      return before;
    const compactions = this.compactionStates(id);
    const anchored: AnchoredNotice[] = [
      ...(this.failures.get(id) ?? []),
      ...(this.notices.get(id) ?? []),
      ...this.compactionNotices(compactions),
    ];
    const labels = this.store.labels(id);
    const { count, last } = this.store.checkpointExtent(id);
    const stamp = live
      ? undefined
      : JSON.stringify([
          head,
          count,
          last,
          labels,
          priced,
          showHookAllow,
          this.sessionEvents.get(id) ?? 0,
          anchored,
        ]);
    const compaction = compactions.at(-1);
    const compacting = compactions.some(
      (state) => state.status === 'running' || state.status === 'interrupted',
    );
    if (before && stamp !== undefined && before.stamp === stamp) {
      Object.assign(before, { unchanged, compaction, compacting });
      return before;
    }
    const nodes = this.store.tree(id);
    const rows: RowMemo = new Map();
    const messages = this.projectMessages(id, nodes, {
      labels,
      priced,
      showHookAllow,
      attempts,
      anchored,
      before: before?.rows,
      rows,
    });
    const path = new Set(this.store.messages(id).map((message) => message.id));
    const branchIds = nodes
      .filter((node) => node.message && path.has(node.message.id))
      .flatMap((node) => [
        node.id,
        ...(node.message?.tool_calls ?? []).map(
          (call) => `${node.id}:${call.id}`,
        ),
        ...(node.message?.role === 'assistant' &&
        (node.message.completion || node.message.truncated) &&
        completionFailure(node.message)
          ? [`completion-${node.id}`]
          : []),
      ]);
    const listed = new Set(branchIds);
    for (const failure of anchored)
      if (failure.after === null || listed.has(failure.after)) {
        branchIds.push(failure.id);
        listed.add(failure.id);
      }
    const stream = this.streams.get(id);
    if (stream) branchIds.push(stream.id);
    for (const view of owner?.userShells.views ?? [])
      if (
        view.sessionId === id &&
        (!view.anchor || path.has(view.anchor)) &&
        !nodes.some((node) => node.message?.id === view.persistedMessageId)
      )
        branchIds.push('user-shell-' + view.id);
    const history = {
      unchanged,
      stamp,
      rows,
      messages,
      branchIds,
      compaction,
      compacting,
      usedTasks:
        attempts.length > 0 ||
        nodes.some(({ message }) => !!message && usesTasks(message)),
    };
    this.histories.set(id, history);
    return history;
  }
  private projectMessages(
    id: string,
    nodes: ReturnType<CheckpointStore['tree']>,
    made: {
      labels: Record<string, string>;
      priced: boolean;
      showHookAllow: boolean;
      attempts: readonly TaskRecord[];
      anchored: readonly AnchoredNotice[];
      before?: RowMemo;
      rows: RowMemo;
    },
  ): Message[] {
    const { labels, priced, showHookAllow, attempts, anchored } = made;
    const actual =
      this.runtimes.get(id) ??
      [...this.taskRuntimes.values()].find(
        (runtime) => runtime.session.id === id,
      );
    const lookup = actual?.messages;
    const turns = this.turnUsage.get(id) ?? {};
    const result: Message[] = [];
    const calls = new Map<string, { row: Message; at: number }>();
    const reuse = (
      key: string,
      parts: readonly unknown[],
      build: () => Message,
    ): Message => {
      const kept = made.before?.get(key);
      const entry =
        kept &&
        kept.parts.length === parts.length &&
        kept.parts.every((part, index) => part === parts[index])
          ? kept
          : { parts, row: build() };
      made.rows.set(key, entry);
      return entry.row;
    };
    const agentIds = (
      name: string,
      input: Record<string, unknown>,
      output: string,
    ) =>
      name.startsWith('native_tasks_')
        ? taskToolAgentIds(name, input, output, attempts)
        : undefined;
    // A stored reply has tokens but not the turn clock. Measure it from the prompt,
    // or from the previous reply, so an older footer shows a duration too.
    for (const node of nodes) {
      const raw = node.message;
      if (!raw || raw.role === 'system') continue;
      // A crash leaves this marker and no reply. A stopped reply does not:
      // its own `interrupted` flag is the mark, below.
      if (raw.internal === 'interrupted') {
        result.push(
          reuse(node.id, [node], () => ({
            id: node.id,
            parentId: node.parent,
            role: 'notice',
            text: '✖ Interrupted',
            interrupted: true,
            at: new Date(node.created).toISOString(),
          })),
        );
        continue;
      }
      if (raw.internal === 'hook_notice') {
        if (raw.hook?.kind === 'allowed' && !showHookAllow) continue;
        result.push(
          reuse(node.id, [node, lookup], () => ({
            id: node.id,
            parentId: node.parent,
            role: 'notice',
            text: raw.display ?? raw.content,
            resultLine: circleNotice(lookup, raw),
            resultLineZh: circleNoticeZh(lookup, raw),
            ...(raw.hook ? { hookNotice: raw.hook } : {}),
            at: new Date(node.created).toISOString(),
          })),
        );
        continue;
      }
      if (raw.internal) continue;
      if (raw.role === 'tool') {
        const found = calls.get(raw.tool_call_id ?? '');
        if (found?.row.tool) {
          const { row: call, at } = found;
          const tool = call.tool!;
          const ids = agentIds(tool.name, tool.input, raw.content);
          // In place: a finished call keeps its position among its turn's calls.
          if (at >= 0)
            result[at] = reuse(node.id, [node, call, ids?.join('\n')], () => ({
              ...call,
              id: node.id,
              parentId: node.parent,
              attachments: raw.attachments?.map((a, index) => ({
                id: `${node.id}-attachment-${index}`,
                name: a.filename,
                kind: a.kind,
                content: a.data,
                mime: a.mime_type,
              })),
              tool: {
                ...tool,
                resultLine: raw.resultLine,
                ...(raw.resultLineZh ? { resultLineZh: raw.resultLineZh } : {}),
                output: raw.content,
                status: raw.status ?? 'success',
                agentIds: ids,
              },
            }));
          found.at = -1;
        } else
          result.push(
            reuse(node.id, [node], () => ({
              id: node.id,
              parentId: node.parent,
              role: 'tool',
              text: raw.content,
              at: new Date(node.created).toISOString(),
            })),
          );
        continue;
      }
      const label = labels[raw.id];
      const turn = turns[raw.id];
      const role = raw.role;
      const base = reuse(node.id, [node, label, turn, priced], () => {
        const runtimeNotice =
          role === 'assistant'
            ? storedGitHubStatusNotice(raw.content, raw.runtimeNotice)
            : undefined;
        return {
          id: node.id,
          parentId: node.parent,
          role: runtimeNotice ? 'notice' : role,
          ...(runtimeNotice ? { runtimeNotice } : {}),
          text: raw.display ?? raw.content,
          thinking: raw.thinking,
          ...(raw.phase ? { phase: raw.phase } : {}),
          ...(typeof raw.thinking_seconds === 'number'
            ? { thinkingSeconds: raw.thinking_seconds }
            : {}),
          label,
          at: new Date(node.created).toISOString(),
          ...(raw.shell
            ? {
                shell: {
                  id: raw.shell.id,
                  sourceSessionId: id,
                  command: raw.shell.command,
                  output: raw.shell.output,
                  exitCode: raw.shell.exit_code,
                  status:
                    raw.shell.exit_code === 0
                      ? ('done' as const)
                      : ('error' as const),
                  interactive: (raw.commandExecutions ?? []).some(
                    (execution) =>
                      execution.executionSessionId === id &&
                      execution.userShellId === raw.shell!.id &&
                      execution.toolCallId === undefined &&
                      !!execution.terminal,
                  ),
                },
              }
            : {}),
          attachments: raw.attachments?.map((a, index) => ({
            id: `${node.id}-attachment-${index}`,
            name: a.filename,
            kind: a.kind,
            content: a.data,
            mime: a.mime_type,
          })),
          ...(role === 'assistant' && raw.interrupted
            ? { interrupted: true }
            : {}),
          // Only the last message of a finished turn shows usage: the whole turn's time,
          // tokens and cost, once. The steps before it show none.
          usage: turn
            ? {
                input: turn.input,
                output: turn.output,
                ...(turn.unreported ? { unreported: true } : {}),
                ...(priced ? { cost: turn.cost ?? null } : {}),
                // A stop prices an estimate. The mark follows the amount (`$0.0182~`).
                ...(raw.interrupted ? { estimated: true } : {}),
                elapsed: formatElapsed(turn.seconds),
              }
            : undefined,
        };
      });
      const shown =
        raw.role !== 'assistant' ||
        Boolean(base.text || base.thinking || base.attachments?.length);
      if (shown) result.push(base);
      for (const call of raw.tool_calls ?? []) {
        const state = this.toolStates.get(`${id}:${call.id}`);
        const diff = this.diffs.get(`${id}:${call.id}`);
        const ids = agentIds(call.name, call.args, state?.output ?? '');
        const row = reuse(
          `${node.id}:${call.id}`,
          [node, state, diff, ids?.join('\n')],
          () => ({
            id: `${node.id}:${call.id}`,
            parentId: node.id,
            role: 'tool',
            text: '',
            at: base.at,
            tool: {
              id: call.id,
              name: call.name,
              input: call.args,
              output: state?.output ?? '',
              status: state?.status ?? 'unknown',
              ...(state?.status === 'running' && state.progress
                ? { progress: state.progress }
                : {}),
              filePath:
                String(call.args.file_path ?? call.args.path ?? '') ||
                undefined,
              diff,
              agentIds: ids,
            },
          }),
        );
        calls.set(call.id, { row, at: result.length });
        result.push(row);
      }
      const completion =
        raw.role === 'assistant' &&
        (raw.completion || raw.truncated) &&
        completionFailure(raw);
      if (completion)
        result.push(
          reuse(`completion-${node.id}`, [node, lookup], () => ({
            id: `completion-${node.id}`,
            parentId: node.id,
            role: 'notice',
            text: `✖ ${completion.message}`,
            resultLine: lookup?.('circle.turn_failed'),
            resultLineZh: lookup?.zh?.('circle.turn_failed'),
            completionFailure: completion.code,
            at: base.at,
          })),
        );
    }
    const shellAnchors = new Map<string | null, string>();
    for (const view of actual?.userShells.views ?? []) {
      if (
        view.sessionId !== id ||
        (view.persistedMessageId &&
          nodes.some((node) => node.message?.id === view.persistedMessageId))
      )
        continue;
      const anchor =
        nodes.find((node) => node.message?.id === view.anchor)?.id ?? null;
      const shell: Message = {
        id: 'user-shell-' + view.id,
        parentId: anchor,
        role: 'user',
        text: (view.quiet ? '!!' : '!') + view.command,
        at: new Date(
          view.startedAt ?? view.execution?.started ?? 0,
        ).toISOString(),
        shell: {
          id: view.id,
          sourceSessionId: id,
          command: view.command,
          output: view.output,
          status: view.status,
          exitCode: view.exitCode,
          quiet: view.quiet,
          interactive: !!view.execution?.terminal,
        },
      };
      const previous = shellAnchors.get(anchor);
      const after = previous ?? anchor;
      const at = result.findLastIndex(
        (message) =>
          message.id === after ||
          (message.role === 'tool' && message.parentId === after),
      );
      const index = after === null ? 0 : at < 0 ? result.length : at + 1;
      result.splice(index, 0, shell);
      shellAnchors.set(anchor, shell.id);
    }
    const parents = anchored.length
      ? new Map(nodes.map((node) => [node.id, node.parent]))
      : new Map<string, string | null>();
    const insertedAfter = new Map<string | null, string>();
    const storedStop =
      anchored.length > 0 &&
      result.some(
        (row) => row.role === 'notice' && row.text === '✖ Interrupted',
      );
    for (const failure of anchored.filter(
      (failure) => failure.text !== '✖ Interrupted' || !storedStop,
    )) {
      // After the message it followed and that message's tool rows
      const afterIndex = (anchor: string | null) =>
        result.findLastIndex(
          (row) =>
            row.id === anchor ||
            (row.role === 'tool' && row.parentId === anchor) ||
            row.id.startsWith(`${anchor}:`),
        );
      let anchor = failure.after;
      let at = afterIndex(anchor);
      // Empty/signature-only assistant and internal messages have no renderer row.
      // Walk their actual ancestry so an old failure cannot drift below later turns.
      while (at < 0 && anchor !== null && parents.has(anchor)) {
        anchor = parents.get(anchor) ?? null;
        at = afterIndex(anchor);
      }
      const previous = insertedAfter.get(anchor);
      const previousAt = previous
        ? result.findIndex((row) => row.id === previous)
        : -1;
      const index =
        previousAt >= 0
          ? previousAt + 1
          : anchor === null
            ? 0
            : at < 0
              ? result.length
              : at + 1;
      result.splice(index, 0, {
        id: failure.id,
        parentId: failure.after,
        role: 'notice',
        text: failure.text,
        resultLine: circleNotice(lookup, failure),
        resultLineZh: circleNoticeZh(lookup, failure),
        at: failure.at,
        ...(failure.automationNotice
          ? { automationNotice: failure.automationNotice }
          : {}),
        ...(failure.compaction ? { compaction: failure.compaction } : {}),
        ...(failure.completionFailure
          ? { completionFailure: failure.completionFailure }
          : {}),
        ...(failure.failureCause ? { failureCause: failure.failureCause } : {}),
        ...(typeof failure.planCompleted === 'number'
          ? { planCompleted: failure.planCompleted }
          : {}),
      });
      insertedAfter.set(anchor, failure.id);
    }
    const stream = this.streams.get(id);
    if (stream && (stream.text || stream.thinking))
      result.push({
        id: stream.id,
        parentId: this.store.get(id)?.head ?? null,
        role: 'assistant',
        text: stream.text,
        thinking: stream.thinking,
        at: 'streaming',
      });
    return result;
  }
  // A session opened later only catalogues extensions until initialize(). What an
  // extension keeps lives in the home, so a page still reads the view and status
  // that a session which already loaded the extension published.
  private presentExtension(
    runtime: AgentRuntime,
    extension: Extension,
  ): Extension {
    if (!extension.enabled || extension.error) return extension;
    const needsView = extension.view === undefined;
    const needsCommand = extension.commands.length === 0 && !extension.status;
    if (!needsView && !needsCommand) return extension;
    for (const owner of this.runtimes.values()) {
      if (owner === runtime || owner.isClosing) continue;
      if (
        extension.source === 'project' &&
        owner.options.workspace !== runtime.options.workspace
      )
        continue;
      const peer = owner.extensions.extensions.find(
        (item) => item.name === extension.name && item.enabled && !item.error,
      );
      if (!peer) continue;
      const peerHas =
        peer.view !== undefined || peer.commands.length > 0 || !!peer.status;
      if (!peerHas) continue;
      return {
        ...extension,
        view: extension.view ?? peer.view,
        status: extension.status ?? peer.status,
        commands: extension.commands.length
          ? extension.commands
          : peer.commands,
        tools: extension.tools.length ? extension.tools : peer.tools,
      };
    }
    return extension;
  }
  private extensionCommand(
    runtime: AgentRuntime,
    name: string,
  ): { owner: AgentRuntime; command: ExtensionCommand } | undefined {
    const local = runtime.extensions.commands().get(name);
    if (local) return { owner: runtime, command: local };
    for (const owner of this.runtimes.values()) {
      if (owner === runtime || owner.isClosing) continue;
      const command = owner.extensions.commands().get(name);
      if (!command) continue;
      const ext = owner.extensions.extensions.find((item) =>
        item.commands.some((row) => row.name === name),
      );
      if (
        ext?.source === 'project' &&
        owner.options.workspace !== runtime.options.workspace
      )
        continue;
      return { owner, command };
    }
    return undefined;
  }
  private extensionReady(runtime: AgentRuntime): boolean {
    return runtime.extensions.extensions.some(
      (ext) =>
        ext.enabled &&
        !ext.error &&
        (ext.view !== undefined || ext.commands.length > 0 || !!ext.status),
    );
  }
  // Leaving an empty session drops the only host that loaded extensions.
  // Load them on the session that remains, from the same home, before that.
  private async carryExtensions(
    next: AgentRuntime,
    previousId: string,
  ): Promise<void> {
    if (!previousId || previousId === next.session.id || next.isClosing) return;
    const previous = this.runtimes.get(previousId);
    if (!previous || previous.isClosing || !this.extensionReady(previous))
      return;
    if (this.extensionReady(next) || !this.unusedSession(previousId)) return;
    if (!isFolderTrusted(loadSettings(this.home), next.options.workspace))
      return;
    await next.initialize();
    const names = previous.extensions.extensions
      .filter((ext) => ext.view !== undefined)
      .map((ext) => ext.name);
    const end = Date.now() + 2000;
    while (
      Date.now() < end &&
      names.some(
        (name) =>
          next.extensions.extensions.find((ext) => ext.name === name)?.view ===
          undefined,
      )
    )
      await delay(10);
  }
  private listedModels(runtime: AgentRuntime): string[] {
    const { auth } = runtime.options.settings;
    // OpenCode's list is kept with the data, so the picker is full before the service is asked
    if (auth.protocol === OPENCODE_PROTOCOL)
      return (
        runtime.catalog.openCode
          .list(auth.base_url)
          ?.models.map(({ id }) => id) ?? []
      );
    const preset = presetModelIds(auth, runtime.catalog);
    return preset.length ? preset : (this.discoveredModels ?? []);
  }
  private selectableModels(
    runtime: AgentRuntime,
    listed = this.listedModels(runtime),
  ): string[] {
    const settings = runtime.options.settings;
    if (!isReady(settings) && !this.options.model) return [];
    return [
      ...new Set(
        [settings.auth.model, ...listed, runtime.harness.model.model].filter(
          Boolean,
        ),
      ),
    ];
  }
  private chooseModel(
    runtime: AgentRuntime,
    id: string,
    listed?: unknown,
  ): void {
    const choices = this.listedModels(runtime);
    if (
      listed !== false &&
      (listed === true || choices.length) &&
      !this.selectableModels(runtime, choices).includes(id)
    )
      throw Error('model is not listed for the current connection');
    runtime.setModel(id);
  }
  /** The conversations, on screen or not, whose goal or loops are as asked. */
  private automated(asked: (view: AutomationView) => boolean): string[] {
    return [...this.runtimes.values()]
      .filter((owner) => !owner.isClosing && asked(owner.automationView()))
      .map((owner) => owner.session.id);
  }
  /** Whether a restart would cut something in a conversation, on screen or not. */
  private get working(): boolean {
    if (this.startingGoals) return true;
    return [...this.runtimes.values(), ...this.taskRuntimes.values()].some(
      (owner) =>
        !owner.isClosing &&
        (owner.busy ||
          owner.hasSessionAutomation ||
          owner.jobs.list().some((job) => job.status === 'running') ||
          this.jobWakes.get(owner)?.due),
    );
  }
  snapshot(): WorkbenchSnapshot {
    this.metadata.refresh();
    if (this.viewedSessionId && !this.store.get(this.viewedSessionId))
      this.viewedSessionId = undefined;
    const runtime = this.active;
    const settings = runtime.options.settings;
    const savedSettings = loadSettings(this.home);
    const inspecting = !!this.viewedSessionId;
    if (inspecting) this.watchViewed();
    const defaultFolder = this.defaultWorkspace(savedSettings);
    const taskRoot = this.tasksRootFor(savedSettings);
    // One listing for the sessions, the subagents and the tasks' owners: it costs a
    // query of every session's last message (#577). Its order is total, so the root
    // rows keep the order a listing of them alone gives, the open conversation with
    // no message yet among them.
    const listed = this.store.list(undefined, true);
    const rows = listed.filter((row) => row.parent_id === null);
    const paths = this.listedFolders(rows);
    this.historiesRead.clear();
    const historyInputs: HistoryInputs = {
      // A plan is not billed per token: its replies show no cost at all.
      priced: pricedPerCall(settings.auth.protocol),
      showHookAllow: savedSettings.show_hook_allow,
      storeVersion: this.store.changeVersion(),
    };
    const nativeAgents = this.nativeTaskAgents(historyInputs, listed);
    const workflows = this.projectWorkflows();
    const workflowAgents = this.workflowAgents(listed, workflows);
    const goalsAtWork = this.automated(({ goal }) => goal?.status === 'active');
    const loopsAtWork = this.automated(({ loops }) => loops.length > 0);
    const sessions: Session[] = rows.map((row) => {
      const owner =
        this.runtimes.get(row.id) ??
        [...this.taskRuntimes.values()].find(
          (task) => task.session.id === row.id,
        );
      const selected = owner?.session.id === row.id;
      const plan = selected ? owner.plan() : undefined;
      const queue = selected
        ? owner.harness.queuedRows.map(({ display, ...row }) =>
            display === row.text ? row : { ...row, display },
          )
        : [];
      const history = this.sessionHistory(row.id, row.head, historyInputs, row);
      // One that was open here is read-only since another Circle has taken it
      const occupied =
        (!owner || owner.viewOnly) && sessionOccupied(this.home, row.id);
      // A goal whose first turn never began is all that such a conversation has
      const started =
        !row.title && !history.messages.length
          ? this.readSavedGoal(row.id)
          : undefined;
      const unusable = this.workspaceProblem(row.workspace);
      const executionRootValid = !unusable;
      return {
        id: row.id,
        archivedAt: this.metadata.archivedAt(row.id),
        lifecycle:
          this.runtimes.lifecycle(row.id) === 'deleting' ? 'deleting' : 'open',
        ...(this.deletionFailures.has(row.id)
          ? { deletionFailed: this.deletionFailures.get(row.id) }
          : {}),
        occupied,
        nativeResourcesActive: this.nativeSessionActiveNow(
          row.id,
          row.workspace,
        ),
        ...(history.usedTasks ? { usedTasks: true } : {}),
        title:
          row.title ||
          (started?.goal && goalView(started.goal)?.title) ||
          (started?.unreadable ? 'unreadable saved goal' : 'new session'),
        workspaceId: identity(row.origin_workspace ?? row.workspace),
        executionPath: row.workspace,
        ...(unusable ? { folderProblem: unusable } : {}),
        executionWorkspaceId: identity(row.workspace),
        executionWorkspaceTrusted:
          executionRootValid && isFolderTrusted(savedSettings, row.workspace),
        executionBranch: executionRootValid ? this.branch(row.workspace) : '',
        model: selected ? owner.harness.model.model : row.model,
        effort: ((selected
          ? owner.options.settings.default_thinking && owner.thinkingLevel
          : savedSettings.default_thinking) || 'default') as Effort,
        draft: '',
        attachments: [],
        messages: history.messages,
        fileUndoTurns: owner
          ? this.fileRewinds.get(owner)?.availableTurns()
          : [],
        leafId: row.head,
        branchIds: history.branchIds,
        hiddenIds: [],
        undoStack: [],
        queueVersion: owner?.harness.queuedVersion,
        queue,
        state: selected && owner.busy ? 'waiting' : 'idle',
        controlWaiting: this.terminalTabs
          .rows(row.id)
          .some((terminal) => terminal.state === 'held'),
        readOnly: selected ? owner.harness.planMode : false,
        auto: selected ? owner.policy.yoloEnabled(row.id) : false,
        mode: selected ? owner.mode : 'manual',
        meters: selected && !owner.isClosing ? this.meters(owner) : undefined,
        turn: this.turn(row.id),
        ...(selected ? this.stopped(owner, row.head) : {}),
        compaction: history.compaction,
        changes: this.changeList(row.id),
        showThinking: !savedSettings.hide_thinking,
        expandTools: false,
        todos: selected
          ? owner.todos.map((todo, i) => ({
              id: `todo-${i}`,
              text: todo.content,
              status: todo.status === 'in_progress' ? 'running' : todo.status,
            }))
          : [],
        ...(plan ? { plan } : {}),
        ...(row.id === this.selectedSessionId && !occupied
          ? this.goalAndLoops(row.id, owner)
          : {}),
        pinned: false,
        shared: false,
        updatedAt: new Date(row.updated).toISOString(),
      };
    });
    const listedModels = this.listedModels(runtime);
    const openCode =
      settings.auth.protocol === OPENCODE_PROTOCOL
        ? runtime.catalog.openCode.list(settings.auth.base_url)
        : undefined;
    const models = this.selectableModels(runtime, listedModels).map((id) => {
      const facts = runtime.catalog.facts(id, settings);
      const named = openCode?.models.find((model) => model.id === id);
      const note = named && openCodeNote(named);
      return {
        id,
        ...(named ? { name: named.name } : {}),
        ...(note ? { note } : {}),
        ...(named?.training ? { training: true } : {}),
        provider: facts.connectionProvider ?? settings.auth.provider ?? '',
        effortLevels: facts.effortLevels,
        contextWindow: facts.windowKnown ? facts.contextWindow : null,
        inputPrice: facts.rates?.input ?? null,
        outputPrice: facts.rates?.output ?? null,
        vision: false,
      };
    });
    return {
      version: 1,
      knowledgeSync: this.desktopKnowledge.status(runtime),
      sessionMemory: this.desktopKnowledge.sessionMemory(runtime),
      activeSessionId: this.selectedSessionId,
      previousSessionId: this.previous,
      runtime: {
        connected: !this.closing,
        noticeLines:
          runtime.messages &&
          Object.fromEntries(
            [
              'file_read_failed',
              'file_write_failed',
              'invalid_file_input',
              'changes_may_be_lost',
              'update_required',
              'update_started',
              'update_failed',
              'file_transfer_failed',
              'file_transfer_incomplete',
            ].map((key) => [key, runtime.messages?.('circle.' + key)]),
          ),
        noticeLinesZh:
          runtime.messages?.zh &&
          Object.fromEntries(
            [
              'file_read_failed',
              'file_write_failed',
              'invalid_file_input',
              'changes_may_be_lost',
              'update_required',
              'update_started',
              'update_failed',
              'file_transfer_failed',
              'file_transfer_incomplete',
            ].map((key) => [key, runtime.messages?.zh?.('circle.' + key)]),
          ),
        processId: process.pid,
        coreVersion: buildVersion(),
        network: currentNetworkStatus(),
        observedAt: new Date().toISOString(),
        configured: !!this.options.model || isReady(settings),
        hasKey: (this.keySaved ??= Boolean(this.savedKey())),
        error:
          this.error ??
          this.taskSettingsError ??
          this.workspaceStreamFailures.values().next().value ??
          this.taskProjectionErrors.values().next().value?.message,
      },
      workspaces: paths.map((path) => {
        const unusable = this.workspaceProblem(path);
        return {
          id: identity(path),
          name: this.isScratch(path) ? 'circle' : basename(path),
          path,
          ...(unusable ? { folderProblem: unusable } : {}),
          branch: !unusable ? this.branch(path) : '',
          trusted:
            !unusable &&
            isFolderTrusted(
              savedSettings,
              this.taskWorkspaces.get(path) ?? path,
            ),
          origin: 'native' as const,
          // The default circle folder is a project the person can pick. Scratch is
          // work without one: a task's own folder, or the shared unscoped folder.
          kind:
            this.isUnscoped(path) || isTaskWorkspace(path, taskRoot)
              ? ('scratch' as const)
              : ('project' as const),
          ...(isTaskWorkspace(path, taskRoot) ? { task: true } : {}),
          instructions:
            !inspecting &&
            !unusable &&
            isFolderTrusted(
              savedSettings,
              this.taskWorkspaces.get(path) ?? path,
            )
              ? ((runtime.options.workspace === path
                  ? runtime
                  : [...this.runtimes.values()].find(
                      (owner) => owner.options.workspace === path,
                    )
                )?.loadedInstructions.map((file) => ({
                  name: file.path,
                  path: file.path,
                  content: file.content,
                })) ?? [])
              : [],
        };
      }),
      sessions,
      files: [],
      agents: [
        ...listed
          .filter((row) => row.parent_id)
          .map(
            (row) =>
              ({
                id: row.id,
                sessionId: row.parent_id!,
                workspaceId: identity(row.workspace),
                resourceSessionId: row.id,
                // Core history has no durable per-child permission metadata.
                readOnly: true,
                name: row.title || 'agent',
                activity: this.activities.get(row.id)?.activity,
                description: row.title,
                ...(workflowAgents.has(row.id)
                  ? { workflow: workflowAgents.get(row.id) }
                  : {}),
                status: [...this.pending.values()].some(
                  (pending) => pending.row.origin?.agent === row.id,
                )
                  ? 'waiting'
                  : this.activeRuns.has(row.id)
                    ? 'running'
                    : 'completed',
                model: row.model,
                tokens: 0,
                messages: this.sessionHistory(
                  row.id,
                  row.head,
                  historyInputs,
                  row,
                ).messages,
              }) as AgentRecord,
          ),
        ...nativeAgents,
      ],
      jobs: this.projectJobs(),
      ...(workflows.length ? { workflows } : {}),
      interactions: [
        ...this.history,
        ...[...this.pending.values()].map((pending) => pending.row),
      ],
      approvalRules: sessions.flatMap((session) =>
        runtime.policy.store.rules(session.id).map((rule) => ({
          id: identity(
            JSON.stringify([session.id, rule.tool, rule.pattern, rule.at]),
          ),
          sessionId: session.id,
          description: `${rule.tool} · ${rule.label}`,
          kind: rule.pattern.startsWith('prefix:')
            ? ('prefix' as const)
            : rule.tool === 'execute'
              ? ('command' as const)
              : ('tool' as const),
        })),
      ),
      models,
      modelsListed: listedModels.length > 0,
      planUsage: this.planUsage.view(settings),
      skills: inspecting
        ? []
        : runtime.skills.map((skill) => {
            const problems = runtime.skillTools(skill).problems;
            return {
              id: identity(skill.path),
              name: skill.name,
              description: skill.description,
              path: skill.path,
              scope:
                skill.source_label === BUILTIN_SKILL_SOURCE
                  ? ('bundled' as const)
                  : skill.source_label.startsWith('Project') ||
                      skill.source_label.startsWith('Ancestor')
                    ? ('project' as const)
                    : ('user' as const),
              content: loadSkillBody(skill.name, runtime.skills),
              ...(skill.allowed_tools
                ? { allowedTools: skill.allowed_tools }
                : {}),
              ...(skill.disallowed_tools
                ? { disallowedTools: skill.disallowed_tools }
                : {}),
              ...(problems.length ? { toolProblems: problems } : {}),
            };
          }),
      commands:
        !inspecting && isFolderTrusted(settings, runtime.options.workspace)
          ? [
              ...discoverCustomCommands(
                runtime.options.workspace,
                this.home,
                this.options.userHome,
              ).map((command) => ({
                name: command.name,
                description: command.description,
                arguments: command.argument_hint,
                scope: command.source.startsWith(runtime.options.workspace)
                  ? ('project' as const)
                  : ('user' as const),
                template: command.template,
              })),
              ...runtime.extensions.extensions.flatMap((extension) =>
                this.presentExtension(runtime, extension).commands.map(
                  (command) => ({
                    name: command.name,
                    description: command.description,
                    arguments: '',
                    scope: 'extension' as const,
                    template: '',
                  }),
                ),
              ),
            ]
          : [],
      // Your own servers (settings.json's mcpServers), each under its name
      mcp: Object.entries(savedSettings.mcpServers).map(([name, spec]) => {
        const applied = inspecting
          ? undefined
          : mcpServer(settings.mcpServers, name);
        const pendingReload = JSON.stringify(applied) !== JSON.stringify(spec);
        const status = inspecting
          ? undefined
          : runtime.mcp.status.find((row) => row.name === name);
        const rawHeaders =
          spec.headers &&
          typeof spec.headers === 'object' &&
          !Array.isArray(spec.headers)
            ? (spec.headers as Record<string, unknown>)
            : undefined;
        const hasAuthorizationHeader = Boolean(
          rawHeaders &&
          Object.entries(rawHeaders).some(
            ([key, value]) =>
              key.toLowerCase() === 'authorization' && Boolean(value),
          ),
        );
        return {
          id: name,
          name,
          transport: pageTransport(spec),
          command: String(spec.command ?? ''),
          args: Array.isArray(spec.args) ? formatMcpArguments(spec.args) : '',
          url: String(spec.url ?? ''),
          enabled: spec.enabled !== false,
          hasAuthorizationHeader,
          settingsPath: join(this.home, 'settings.json'),
          mcpConnected: runtime.mcp.isConnected(name),
          status: pendingReload
            ? 'reload required'
            : spec.enabled === false || status?.disconnected
              ? 'not connected'
              : status
                ? status.error === REAUTHORIZATION_REQUIRED
                  ? 're-authorization required'
                  : status.loginRequired
                    ? 'login required'
                    : // Tools that may be out of date are still the server's: the note says why, and it is connected
                      status.error && status.error !== TOOLS_NOT_LISTED_AGAIN
                      ? 'error'
                      : 'connected'
                : 'not connected',
          error:
            status?.error === 'disabled' || status?.disconnected
              ? undefined
              : status?.error,
          ...(status?.loginRequired
            ? { loginRequired: status.loginRequired }
            : {}),
          // A sign-in under way: its page, and the code to type there when it is a device sign-in
          ...(status?.authorize
            ? {
                signIn: {
                  url: status.authorize,
                  ...(status.code ? { code: status.code } : {}),
                },
              }
            : {}),
          ...(status?.certificate ? { certificate: status.certificate } : {}),
          tools: runtime.mcp.tools
            .filter((tool) => status?.tools.includes(tool.name))
            .map((tool) => ({
              name: tool.name,
              description: tool.description,
              schema: tool.parameters,
            })),
        };
      }),
      extensions: inspecting
        ? []
        : runtime.extensions.extensions.map((extension) => {
            const shown = this.presentExtension(runtime, extension);
            return {
              id: extension.name,
              name: extension.name,
              version: extension.version,
              scope: extension.source,
              enabled: extension.enabled,
              status:
                extension.enabled && !extension.error
                  ? shown.status
                  : undefined,
              view:
                extension.enabled && !extension.error ? shown.view : undefined,
              tools: shown.tools.map((tool) => tool.name),
              commands: shown.commands.map((command) => command.name),
              declaredCommands: extension.declaredCommands,
              events: [...extension.handlers.keys()],
              error: extension.error || undefined,
            };
          }),
      requests: [],
      tools: inspecting
        ? []
        : runtime.allTools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            kind: tool.effect,
            detail:
              tool.approval === false
                ? 'Runs under the core tool boundary.'
                : 'Approval is enforced by the Circle core.',
            schema: tool.parameters,
          })),
      uiPlugins: ['files', 'browser'],
      openUrl: this.openRequest,
      ...(this.whatsNew ? { whatsNew: this.whatsNew } : {}),
      ...(this.versionRequirement
        ? { versionRequirement: this.versionRequirement }
        : {}),
      ...(this.working ? { working: true as const } : {}),
      ...(goalsAtWork.length ? { goalsAtWork } : {}),
      ...(loopsAtWork.length ? { loopsAtWork } : {}),
      settings: {
        theme: savedSettings.theme,
        hideThinking: savedSettings.hide_thinking,
        ...(savedSettings.show_hook_allow ? { showHookAllow: true } : {}),
        defaultModel: savedSettings.auth.model,
        defaultEffort: (savedSettings.default_thinking || 'default') as Effort,
        enabledModels: savedSettings.enabled_models,
        doubleEscape: savedSettings.double_escape,
        workflowAgents: maxWorkflowAgents(
          process.env,
          savedSettings.workflow_agents,
        ),
        ...(workflowAgentsSet() === undefined
          ? {}
          : { workflowAgentsFixed: true }),
        endpoint: settings.auth.base_url,
        ...(settings.auth.provider ? { provider: settings.auth.provider } : {}),
        protocol: isProtocol(settings.auth.protocol)
          ? settings.auth.protocol
          : 'openai',
        credentialFiles: savedSettings.credential_files,
        variables: { ...savedSettings.variables },
        // Names only: a saved value never leaves the runtime
        secrets: secretNames(this.home),
        updateCheck: savedSettings.update_check,
        attribution: savedSettings.attribution.enabled,
        workspaceFolder: defaultFolder.folder,
        ...(defaultFolder.stale
          ? { oldWorkspaceFolder: defaultFolder.stale }
          : {}),
        taskFolder: taskRoot,
        textSize: 'default',
        codeFont: 'plex',
        keybindings: {},
        hooks: runtime.hookListing().map(({ hook, active }) => ({
          source: hook.source,
          event: hook.event,
          name: hook.name,
          command: [hook.command, ...(hook.args ?? [])].join(' '),
          matcher: hook.matcherText,
          ...(hook.condition ? { condition: hook.condition.text } : {}),
          ...(hook.pack ? { pack: hook.pack } : {}),
          ...(hook.skill ? { skill: hook.skill } : {}),
          ...(hook.screenshot ? { screenshot: true } : {}),
          ...(hook.onFailure === 'block' ? { blocksOnFailure: true } : {}),
          active,
        })),
        hooksUntrusted: runtime.hookCatalog.untrusted,
        hooksDisabled: runtime.hookCatalog.disabled,
      },
    };
  }
  /**
   * The goal and the loops of the conversation on screen, from the runtime that has it open. One
   * that may only read it, because another Circle had it, has none, also once that one is gone: it
   * could not act on them. Where none has it open, the saved goal reads as opening would find it.
   */
  private readSavedGoal(id: string): {
    goal?: SessionGoal;
    unreadable?: string;
  } {
    try {
      return { goal: this.store.goal(id) };
    } catch (error) {
      if (!(error instanceof UnreadableGoalError)) throw error;
      return { unreadable: error.message };
    }
  }
  private goalAndLoops(id: string, owner: AgentRuntime | undefined) {
    const saved = this.readSavedGoal(id);
    if (owner) {
      const view = owner.automationView();
      return goalAndLoops(
        !view.goal && !view.unreadableGoal && saved.unreadable
          ? { ...view, unreadableGoal: saved.unreadable }
          : view,
        saved.goal?.ms,
      );
    }
    return goalAndLoops({
      goal: goalView(saved.goal && openedGoal(saved.goal)),
      ...(saved.unreadable ? { unreadableGoal: saved.unreadable } : {}),
      loops: [],
    });
  }
  // The terminal footer's numbers (src/tui/session_app.ts): usage over the whole session,
  // cost as formatCosts writes it, and the context of the last answer from this model.
  private meters(runtime: AgentRuntime): NonNullable<Session['meters']> {
    const stats = runtime.stats();
    const context = runtime.contextMeter();
    const facts =
      runtime.harness.model.modelFacts ??
      runtime.catalog.facts(
        runtime.harness.model.model,
        runtime.options.settings,
        runtime.harness.model.contextWindow,
      );
    const last = runtime.harness.messages
      .filter((message) => message.role === 'assistant' && message.usage)
      .at(-1);
    const unreported = runtime.busy && stats.usage.input_tokens === 0;
    return {
      input: stats.usage.input_tokens,
      output: stats.usage.output_tokens,
      cacheRead: stats.usage.cache_read_tokens,
      cache: unreported ? 'N/A' : cacheRateLabel(stats.usage),
      inputUnknown: unreported,
      // Empty for a plan: nothing is shown, not even `N/A`.
      cost: pricedPerCall(runtime.options.settings.auth.protocol)
        ? formatCosts(
            [stats.costs],
            facts.rates?.input !== undefined &&
              facts.rates.output !== undefined,
          )
        : '',
      contextInput: context.input ?? null,
      contextWindow: context.window ?? null,
      contextEstimated: context.estimated,
    };
  }
  private turn(id: string): Session['turn'] {
    const turn = this.turns.get(id);
    const syncing = this.localToolsSyncing.get(id);
    if (!turn) {
      if (!syncing?.servers.length) return undefined;
      return {
        verb: '',
        startedAt: syncing.started,
        waited: 0,
        tokens: 0,
        localToolsSyncing: [...syncing.servers],
      };
    }
    const servers = syncing?.servers.length
      ? syncing.servers
      : turn.status.localToolsSyncing;
    return {
      verb: turn.status.verb,
      startedAt: turn.started,
      waited:
        turn.waited + (turn.since === undefined ? 0 : Date.now() - turn.since),
      tokens: turn.status.tokens,
      retry: turn.status.retry,
      ...(servers.length ? { localToolsSyncing: [...servers] } : {}),
    };
  }
  private changeList(id: string): Session['changes'] {
    const files = this.changes.get(id);
    if (!files) return undefined;
    return [...files]
      .filter(([, file]) => file.diff)
      .map(([path, file]) => ({
        path,
        kind:
          file.original === undefined
            ? ('added' as const)
            : file.diff!.summary.startsWith('deleted')
              ? ('deleted' as const)
              : ('modified' as const),
        diff: file.diff!,
        at: file.at,
      }));
  }
  // Before a file tool runs: its diff against the file as it is, and the file's first
  // version for the session's changes. After it ran: how the file differs from that.
  private fileEvent(runtime: AgentRuntime, id: string, event: CircleEvent) {
    const name = String(event.payload.name ?? '');
    const args = (event.payload.args ?? {}) as Record<string, unknown>;
    const callId = String(event.payload.id ?? '');
    if (!FILE_TOOLS.includes(name) || !callId) return;
    const resolve = (path: string) => runtime.sandbox.resolvePath(path);
    if (event.kind === 'tool_waiting' || event.kind === 'tool_start') {
      const diff = diffView(approvalPreview(name, args, resolve, Infinity));
      if (diff) this.diffs.set(`${id}:${callId}`, diff);
      if (event.kind !== 'tool_start') return;
      const files = this.changes.get(id) ?? new Map();
      this.changes.set(id, files);
      for (const path of changedPaths(name, args)) {
        let target: string;
        try {
          target = resolve(path);
        } catch {
          continue;
        }
        if (!files.has(target))
          files.set(target, { original: readText(target), at: event.ts });
      }
      return;
    }
    if (event.kind !== 'tool_result') return;
    for (const [target, file] of this.changes.get(id) ?? []) {
      const now = existsSync(target) ? readText(target) : undefined;
      const diff = diffView(fileChange(file.original, now, Infinity));
      file.diff = diff;
      if (diff) file.at = event.ts;
    }
  }
  private savedKey(): string {
    try {
      const settings = loadSettings(this.home);
      const credentials = loadCredentials(this.home);
      return (
        credentials[settings.auth.api_key_ref] ||
        credentials.api_key ||
        ''
      ).trim();
    } catch {
      return '';
    }
  }
  // The key for `url`: the one typed, or else the saved one while `url` stays on the saved
  // endpoint's host (keepsSavedKey). A key saved for one provider is never sent to another.
  private keyFor(url: string, typed: unknown): string {
    const key = text(typed, 'API key').trim();
    if (key) return key;
    let saved: CircleSettings;
    try {
      saved = loadSettings(this.home);
    } catch {
      return '';
    }
    return keepsSavedKey(saved, url) ? this.savedKey() : '';
  }
  // The provider of a connection: OpenCode's where its own address was typed as a custom endpoint,
  // for asked as one it lists its models and answers none of them.
  private providerOf(value: unknown, endpoint: string): string | undefined {
    const provider = value === undefined ? undefined : text(value, 'provider');
    return provider === undefined || provider === 'custom'
      ? (openCodeProvider(endpoint, this.active.options.settings.auth) ??
          provider)
      : provider;
  }
  // An API URL the connection form may use: http(s), without credentials, query or fragment.
  private endpointOf(value: unknown): string {
    const endpoint = new URL(text(value, 'endpoint').trim());
    if (
      !['http:', 'https:'].includes(endpoint.protocol) ||
      endpoint.username ||
      endpoint.password
    )
      throw Error('invalid API endpoint');
    return normalizeBaseUrl(endpoint.href, 'openai');
  }
  publish(event?: RuntimeUpdate['event']) {
    this.publishPending?.();
    this.publishPending = undefined;
    // This publication carries every stream still open, so a later token of another
    // stream of the same session must end it with a publication first.
    this.deltaStreams = new Map(
      [...this.streams].map(([id, stream]) => [id, stream.id]),
    );
    if (this.closing) return;
    this.persistLocation();
    const update: RuntimeUpdate = {
      seq: ++this.sequence,
      connected: true,
      snapshot: this.snapshot(),
      tokenStream: { epoch: this.tokenEpoch, seq: this.tokenSequence },
      event,
    };
    // A session deleted elsewhere keeps no rows here.
    for (const id of this.histories.keys())
      if (!this.historiesRead.has(id)) this.histories.delete(id);
    this.options.emit(update);
    this.refreshTerminalTabWaits();
    return update;
  }
  /** One publication for many events: eight subagents step many times a second, and each
   * publication reads every session (#577). */
  private publishSoon(): void {
    if (this.closing || this.publishPending) return;
    this.publishPending = (this.options.schedulePublish ?? schedulePublish)(
      () => {
        this.publishPending = undefined;
        try {
          this.publish();
        } catch (error) {
          // The bus swallowed a failed publication; a timer would end the process.
          process.stderr.write(`publication failed: ${String(error)}\n`);
        }
      },
    );
  }
  private event(
    runtime: AgentRuntime,
    event: CircleEvent,
    publishSnapshot = true,
  ) {
    if (runtime.isClosing) return;
    if (
      ['run_end', 'run_error'].includes(event.kind) &&
      this.pendingTrustReloads.has(runtime)
    )
      setImmediate(() => {
        if (!runtime.isClosing && !this.closing)
          this.track(this.reloadTrustedRuntime(runtime), runtime, true);
      });
    const id = String(
      event.tags?.subagent ?? event.tags?.session_id ?? runtime.session.id,
    );
    this.sessionEvents.set(id, (this.sessionEvents.get(id) ?? 0) + 1);
    const trackActivity =
      Boolean(event.tags?.subagent) || this.taskSessionIds.has(id);
    if (trackActivity)
      this.activities.set(
        id,
        stepAgentActivity(this.activities.get(id), event),
      );
    if (!event.tags?.subagent && event.kind === 'todo_list') {
      let tracker = this.planCompletions.get(id);
      if (!tracker) {
        tracker = new PlanCompletionTracker();
        this.planCompletions.set(id, tracker);
      }
      const count = tracker.update(runtime.todos);
      if (count !== undefined) {
        const rows = this.notices.get(id) ?? [];
        rows.push({
          id: `plan-completed-${randomUUID()}`,
          after: runtime.store.get(id)?.head ?? null,
          text: `plan completed · ${count} steps`,
          at: event.ts,
          planCompleted: count,
        });
        this.notices.set(id, rows);
      }
    }
    if (!event.tags?.subagent) {
      const journal = this.fileRewinds.get(runtime);
      if (event.kind === 'run_start') {
        const user = runtime.store
          .tree(runtime.session.id)
          .findLast(
            (node) => node.message?.role === 'user' && !node.message.internal,
          );
        if (user) journal?.beginTurn(user.id);
      }
      if (['run_end', 'run_error'].includes(event.kind)) journal?.endTurn();
    }
    if (event.kind === 'run_start') {
      this.activeRuns.add(id);
      // The stop mark belongs to the turn that was stopped, as in the terminal.
      const kept = (this.notices.get(id) ?? []).filter(
        (row) => row.text !== '✖ Interrupted',
      );
      this.notices.set(id, kept);
    }
    if (['run_end', 'run_error'].includes(event.kind))
      this.activeRuns.delete(id);
    if (!event.tags?.subagent) {
      const now = Date.now();
      if (
        event.kind === 'info' &&
        Array.isArray(event.payload.local_tools_syncing)
      ) {
        const servers = event.payload.local_tools_syncing.filter(
          (name): name is string => typeof name === 'string' && Boolean(name),
        );
        if (servers.length) {
          this.localToolsSyncing.set(id, {
            servers,
            started: this.localToolsSyncing.get(id)?.started ?? now,
          });
        } else {
          this.localToolsSyncing.delete(id);
        }
      }
      if (event.kind === 'run_start')
        this.turns.set(id, {
          status: new TurnStatus(),
          started: now,
          waited: 0,
        });
      const turn = this.turns.get(id);
      if (turn) {
        // The turn's line goes under its last message, as in the terminal
        turn.status.apply(
          event,
          () =>
            id === runtime.session.id
              ? runtime.harness.messages.at(-1)?.id
              : undefined,
          now,
        );
        // Time spent waiting for a person is not the model's: the busy clock leaves it out.
        if (event.kind === 'tool_waiting') turn.since ??= now;
        if (
          ['tool_start', 'tool_result'].includes(event.kind) &&
          turn.since !== undefined
        ) {
          turn.waited += now - turn.since;
          turn.since = undefined;
        }
      }
      if (['run_end', 'run_error'].includes(event.kind)) {
        // What each finished turn took, kept while Circle runs, as the terminal keeps it
        if (turn)
          this.turnUsage.set(id, {
            ...this.turnUsage.get(id),
            ...turn.status.usage,
          });
        this.turns.delete(id);
        this.localToolsSyncing.delete(id);
      }
    }
    try {
      this.fileEvent(runtime, id, event);
    } catch {
      /* A diff is a view; failing to draw one never stops the turn. */
    }
    const untitled = event.payload.model_notice as
      { event?: string; message?: string } | undefined;
    if (event.kind === 'info' && untitled?.event === 'title_failed')
      this.options.log?.(
        `title failed · ${id} · ${String(untitled.message).replace(/\s+/g, ' ')}`,
      );
    const changedApi = event.payload.model_notice as
      | { event?: string; model?: string; api?: string; was?: string }
      | undefined;
    if (event.kind === 'info' && changedApi?.event === 'model_api_changed') {
      // Said where it happened, in a subagent's conversation too: its own earlier answers are meant
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `model-api-${randomUUID()}`,
        after: runtime.store.get(id)?.head ?? null,
        text: `OpenCode now serves ${changedApi.model} over ${changedApi.api} (${changedApi.was} before) · reasoning of earlier answers is not sent back`,
        at: event.ts,
      });
      this.notices.set(id, rows);
    }
    if (
      event.kind === 'info' &&
      !event.tags?.subagent &&
      (typeof event.payload.local_tools_notice === 'string' ||
        event.payload.automation_notice)
    ) {
      // What a Hub's local tools could not be installed for: said once by the runtime, kept in the conversation
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `local-tools-${randomUUID()}`,
        after: runtime.store.get(id)?.head ?? null,
        ...(event.payload.automation_notice
          ? {
              automationNotice: event.payload
                .automation_notice as AutomationNotice,
            }
          : {}),
        text: event.payload.automation_notice
          ? automationText(event.payload.automation_notice as AutomationNotice)
          : String(event.payload.local_tools_notice),
        at: event.ts,
      });
      this.notices.set(id, rows);
    }
    if (event.kind === 'error' && event.payload.session_ownership_lost) {
      // Another Circle has the conversation now: it is shown as any other one's, and taken back like it
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `taken-over-${randomUUID()}`,
        after: runtime.store.get(id)?.head ?? null,
        text: `✖ ${String(event.payload.message)}`,
        at: event.ts,
      });
      this.notices.set(id, rows);
      if (this.active === runtime) this.viewedSessionId ??= runtime.session.id;
    }
    if (
      event.kind === 'info' &&
      !event.tags?.subagent &&
      typeof event.payload.instructions_notice === 'string'
    ) {
      // Instruction files cut short or large together: said once for a conversation by the runtime, in the window's language
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `instructions-${randomUUID()}`,
        after: runtime.store.get(id)?.head ?? null,
        text: event.payload.instructions_notice,
        at: event.ts,
      });
      this.notices.set(id, rows);
    }
    if (
      event.kind === 'info' &&
      !event.tags?.subagent &&
      typeof event.payload.folder_notice === 'string'
    ) {
      // The folder went away under the conversation, or is back: said once each time, in the window's language
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `folder-${randomUUID()}`,
        after: runtime.store.get(id)?.head ?? null,
        text: event.payload.folder_notice,
        folderEvent:
          typeof event.payload.folder_event === 'string'
            ? event.payload.folder_event
            : undefined,
        at: event.ts,
      });
      this.notices.set(id, rows);
    }
    if (
      event.kind === 'info' &&
      !event.tags?.subagent &&
      typeof event.payload.memory_notice === 'string'
    ) {
      // What a turn saved to the model's own memory or read from it: one line, in the window's language
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `memory-${randomUUID()}`,
        after: runtime.store.get(id)?.head ?? null,
        text: event.payload.memory_notice,
        at: event.ts,
      });
      this.notices.set(id, rows);
    }
    if (
      event.kind === 'run_error' &&
      event.payload.interrupted &&
      !event.payload.compaction_operation_id
    ) {
      const rows = this.notices.get(id) ?? [];
      if (!rows.some((row) => row.text === '✖ Interrupted')) {
        rows.push({
          id: `interrupted-${randomUUID()}`,
          after: runtime.store.get(id)?.head ?? null,
          text: '✖ Interrupted',
          at: event.ts,
        });
        this.notices.set(id, rows);
      }
    }
    if (event.kind === 'run_start' && !event.tags.subagent)
      this.stoppedAt.delete(id);
    const failureCause =
      event.kind === 'run_error' && !event.payload.interrupted
        ? failureCauseOf(event.payload, runtime.options.settings.auth.protocol)
        : undefined;
    // A failed compaction has its own line; the turn it stopped has one too when the endpoint was the cause, as it can go on
    if (
      event.kind === 'run_error' &&
      !event.payload.interrupted &&
      (!event.payload.compaction_operation_id || failureCause)
    ) {
      const assistant = event.payload.completion_message_id
        ? runtime.store
            .messages(id)
            .find(
              (message) =>
                message.role === 'assistant' &&
                message.id === event.payload.completion_message_id,
            )
        : undefined;
      const persisted =
        assistant && (assistant.completion || assistant.truncated)
          ? completionFailure(assistant)
          : undefined;
      // A recorded completion failure is projected from history, including after restart.
      if (
        !event.payload.completion_failure ||
        persisted?.code !== event.payload.completion_failure
      ) {
        const after = runtime.store.get(id)?.head ?? null;
        // Asked again from the same place and stopped for the same cause: the newest says it,
        // rather than one line more each time
        const rows = (this.failures.get(id) ?? []).filter(
          (row) =>
            !failureCause ||
            row.failureCause !== failureCause ||
            row.after !== after,
        );
        // The endpoint's own words go under Circle's, in the details a person copies
        const provider = event.payload.provider_error as
          { code?: string; message?: string } | undefined;
        const said = provider?.message
          ? `\n${provider.code ? `${provider.code}: ` : ''}${provider.message}`
          : '';
        const failure = `failure-${randomUUID()}`;
        if (failureCause) this.stoppedAt.set(id, failure);
        rows.push({
          id: failure,
          signInExpired: expiredSignIn(runErrorCodes(event.payload)),
          after,
          text: `✖ ${String(event.payload.message ?? 'the turn failed')}${said}`,
          ...(failureCause ? { failureCause } : {}),
          ...(event.payload.completion_failure
            ? {
                completionFailure: event.payload
                  .completion_failure as ModelCompletionFailureCode,
              }
            : {}),
          at: event.ts,
        });
        this.failures.set(id, rows);
      }
    }
    if (event.kind === 'llm_start')
      this.streams.set(id, {
        id: `stream-${randomUUID()}`,
        text: '',
        thinking: '',
      });
    if (event.kind === 'llm_token' && !this.cancelling.has(id)) {
      const stream = this.streams.get(id);
      if (stream) {
        // A new stream after steps that wait to be published: the windows hold the last
        // stream until a publication ends it, and would take this one as a gap. That
        // publication comes before this token counts, which then goes as a delta.
        const sent = this.deltaStreams.get(id);
        if (
          publishSnapshot &&
          this.options.emitTokenDelta &&
          sent !== undefined &&
          sent !== stream.id
        )
          this.publish();
        if (event.payload.thinking)
          stream.thinking += String(event.payload.text ?? '');
        else stream.text += String(event.payload.text ?? '');
      }
    }
    if (['llm_end', 'run_end', 'run_error', 'error'].includes(event.kind))
      this.streams.delete(id);
    if (event.kind === 'tool_progress') {
      const key = `${id}:${String(event.payload.id ?? '')}`;
      const state = this.toolStates.get(key);
      if (state?.status === 'running')
        this.toolStates.set(key, {
          ...state,
          progress: String(event.payload.text ?? ''),
        });
    }
    if (
      ['tool_waiting', 'tool_start', 'tool_result', 'tool_end'].includes(
        event.kind,
      )
    ) {
      const result = event.payload.message as CoreMessage | undefined;
      const callId = String(event.payload.id ?? result?.tool_call_id ?? '');
      this.toolStates.set(`${id}:${callId}`, {
        status:
          event.kind === 'tool_waiting'
            ? 'waiting'
            : event.kind === 'tool_start'
              ? 'running'
              : event.payload.status === 'error' || result?.status === 'error'
                ? 'error'
                : 'success',
        output:
          result?.content ?? this.toolStates.get(`${id}:${callId}`)?.output,
      });
    }
    // The bus is observation only. Enforcement remains inside Harness and awaited callbacks.
    if (
      event.kind === 'compaction' &&
      event.tags?.subagent &&
      event.payload.phase === 'chunks' &&
      !event.payload.attempt
    )
      return;
    if (
      publishSnapshot &&
      event.kind === 'compaction' &&
      !event.tags?.subagent &&
      this.options.emitTokenDelta
    ) {
      const progress = event.payload as unknown as CompactionEvent;
      if (
        progress.phase === 'chunks' &&
        progress.snapshot?.status === 'running'
      ) {
        this.options.emitTokenDelta({
          epoch: this.tokenEpoch,
          seq: ++this.tokenSequence,
          baseSeq: this.sequence,
          sessionId: id,
          streamId: 'compaction-' + progress.snapshot.operationId,
          parentId: progress.snapshot.branchHead,
          at: event.ts,
          compaction: progress.snapshot,
          turn: this.turn(id),
        });
        return;
      }
    }
    if (
      publishSnapshot &&
      event.kind === 'llm_token' &&
      this.options.emitTokenDelta
    ) {
      const stream = this.streams.get(id);
      if (stream) {
        this.deltaStreams.set(id, stream.id);
        const chunk = String(event.payload.text ?? '');
        this.options.emitTokenDelta({
          epoch: this.tokenEpoch,
          seq: ++this.tokenSequence,
          baseSeq: this.sequence,
          sessionId: id,
          streamId: stream.id,
          parentId: this.store.get(id)?.head ?? null,
          text: event.payload.thinking ? undefined : chunk,
          thinking: event.payload.thinking ? chunk : undefined,
          ...(trackActivity
            ? { activity: this.activities.get(id)?.activity }
            : {}),
          at: event.ts,
          turn: this.turn(id),
        });
        return;
      }
    }
    if (!publishSnapshot) return;
    if (publishesLater(event)) {
      this.publishSoon();
      return;
    }
    this.publish({
      kind: event.kind,
      sessionId: id,
      payload: event.payload,
      runId: event.run_id,
      eventSeq: event.seq,
      at: event.ts,
      parentRunId: event.parent_run_id ?? undefined,
      ...(['run_end', 'run_error'].includes(event.kind) &&
      !event.tags?.subagent &&
      runtime.goalTellsEnd
        ? { goalTells: true as const }
        : {}),
    });
  }
  private wait(
    runtime: AgentRuntime,
    row: Omit<Interaction, 'id' | 'sessionId' | 'status' | 'revision'>,
    signal: AbortSignal,
    origin?: InteractionContext,
    secret?: SecretRequest,
  ): Promise<string> {
    const id = `interaction-${randomUUID()}`;
    const interaction: Interaction = {
      ...row,
      id,
      sessionId: runtime.session.id,
      status: 'pending',
      revision: 1,
      origin: origin ? { ...origin } : undefined,
    };
    return this.taskResources.suspendResource(
      'agent',
      () =>
        new Promise<string>((resolve, reject) => {
          const abort = () => {
            this.pending.delete(id);
            reject(new Error('interaction cancelled'));
            this.publish();
          };
          const finish = (answer: string) => {
            signal.removeEventListener('abort', abort);
            resolve(answer);
          };
          this.pending.set(id, {
            row: interaction,
            signal,
            resolve: finish,
            reject: (error) => {
              signal.removeEventListener('abort', abort);
              reject(error);
            },
            secret,
          });
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
          else this.publish();
        }),
      signal,
    );
  }
  private async approve(
    runtime: AgentRuntime,
    call: ToolCall,
    signal: AbortSignal,
    origin?: InteractionContext,
  ): Promise<ApprovalDecision> {
    const review = runtime.policy.review(call.name, call.args);
    const answer = await this.wait(
      runtime,
      {
        kind: 'approval',
        callId: call.id,
        input: structuredClone(call.args),
        title: `${call.name} · ${review.reason}`,
        reason: review.reason,
        // The words the hook wrote for the person, when it gave them; the model reads its reason
        ...(call.hook_message || call.hook_reason
          ? { hookReason: call.hook_message || call.hook_reason }
          : {}),
        prefix: review.prefix.length ? review.prefix.join(' ') : undefined,
        tool: call.name,
        command:
          typeof call.args.command === 'string' ? call.args.command : undefined,
        target: String(call.args.file_path ?? call.args.path ?? ''),
        diff:
          this.diffs.get(`${runtime.session.id}:${call.id}`) ??
          diffView(
            approvalPreview(
              call.name,
              call.args,
              (path) => runtime.sandbox.resolvePath(path),
              Infinity,
            ),
          ),
        choices: [
          'approve',
          ...(review.verdict === 'ASK' && review.pattern ? ['always'] : []),
          ...(review.prefix.length ? ['prefix'] : []),
          'reject',
        ],
      },
      signal,
      origin,
    );
    return answer.startsWith('reject: ')
      ? { decision: 'reject', message: answer.slice(8) }
      : (answer as ApprovalDecision);
  }
  /** The variables or saved secrets changed: every conversation's model is told anew. */
  private secretsChanged() {
    for (const runtime of this.runtimes.values()) runtime.refreshPrompt();
    this.publish();
  }
  /** The model pressed "proceed" on a certificate warning: the person decides, auto mode passes it. */
  private async confirmCertificate(
    runtime: AgentRuntime,
    approval: CertificateApproval,
    signal: AbortSignal,
    callId?: string,
  ): Promise<'once' | 'always' | 'reject' | 'auto'> {
    // Auto mode passes it without asking; the model's result names the certificate
    if (runtime.policy.mode(runtime.session.id) === 'auto') return 'auto';
    const answer = await this.wait(
      runtime,
      {
        kind: 'approval',
        callId,
        tool: 'browser_click',
        title: `browser_click · trusts an untrusted certificate`,
        reason: 'trusts an untrusted certificate',
        target: approval.url,
        input: {
          host: approval.host,
          issued_to: approval.subject,
          issued_by: approval.issuer,
          valid_until: new Date(approval.validExpiry * 1000)
            .toISOString()
            .slice(0, 10),
          sha256: approval.fingerprint,
        },
        // Only a host on this network can be trusted for good.
        choices: [
          'approve',
          ...(approval.privateHost ? ['always'] : []),
          'reject',
        ],
      },
      signal,
    );
    return answer === 'approve'
      ? 'once'
      : answer === 'always'
        ? 'always'
        : 'reject';
  }
  /** A device whose SSH host key nobody has trusted: the person decides, auto mode trusts once. */
  private async confirmHostKey(
    runtime: AgentRuntime,
    approval: TerminalHostKeyApproval,
    signal: AbortSignal,
    callId?: string,
  ): Promise<'once' | 'always' | 'reject' | 'auto'> {
    if (runtime.policy.mode(runtime.session.id) === 'auto') return 'auto';
    const answer = await this.wait(
      runtime,
      {
        kind: 'approval',
        callId,
        tool: 'terminal_connect',
        title: 'terminal_connect · trusts an unknown device key',
        reason: 'trusts an unknown device host key',
        target: approval.host,
        input: {
          host: approval.host,
          key_type: approval.keyType || 'unknown',
          sha256: approval.fingerprint,
        },
        // Only a device on this network can be trusted for good.
        choices: [
          'approve',
          ...(approval.privateHost ? ['always'] : []),
          'reject',
        ],
      },
      signal,
    );
    return answer === 'approve'
      ? 'once'
      : answer === 'always'
        ? 'always'
        : 'reject';
  }
  private async confirmCoordinate(
    runtime: AgentRuntime,
    approval: CoordinateApproval,
    signal: AbortSignal,
    callId?: string,
  ): Promise<'once' | 'reject'> {
    if (runtime.policy.mode(runtime.session.id) === 'auto') return 'once';
    const answer = await this.wait(
      runtime,
      {
        kind: 'approval',
        callId,
        tool: 'browser_click_at',
        title: 'browser_click_at · clicks a coordinate target',
        reason: 'clicks a coordinate target',
        target: approval.origin,
        input: {
          site: approval.origin,
          x: approval.x,
          y: approval.y,
          element: approval.element,
        },
        choices: ['approve', 'reject'],
      },
      signal,
    );
    return answer === 'approve' ? 'once' : 'reject';
  }
  /** The model would give a page files: the person sees which and where, every time. */
  private async confirmUpload(
    runtime: AgentRuntime,
    approval: UploadApproval,
    signal: AbortSignal,
    callId?: string,
  ): Promise<'once' | 'reject'> {
    // Auto mode gives the files without asking
    if (runtime.policy.mode(runtime.session.id) === 'auto') return 'once';
    const answer = await this.wait(
      runtime,
      {
        kind: 'approval',
        callId,
        tool: 'browser_upload',
        title: 'browser_upload · gives the page files',
        reason: 'gives the page files',
        target: approval.origin,
        input: {
          site: approval.origin,
          field: approval.element,
          files: approval.files
            .map((file) => `${file.path} (${sizeText(file.size)})`)
            .join('\n'),
        },
        choices: ['approve', 'reject'],
      },
      signal,
    );
    return answer === 'approve' ? 'once' : 'reject';
  }
  /**
   * The model's action downloaded files from a site not allowed yet: auto mode keeps them,
   * the other modes ask once for each site.
   */
  private async confirmDownload(
    runtime: AgentRuntime,
    approval: DownloadApproval,
    signal: AbortSignal,
    callId?: string,
  ): Promise<'once' | 'always' | 'reject'> {
    if (runtime.policy.mode(runtime.session.id) === 'auto') return 'once';
    const answer = await this.wait(
      runtime,
      {
        kind: 'approval',
        callId,
        tool: 'browser_download',
        title: 'browser_download · keeps a download',
        reason: 'keeps a download',
        target: approval.site,
        input: {
          site: approval.site,
          files: approval.files
            .map((file) => `${file.name} (${sizeText(file.size)})`)
            .join('\n'),
        },
        choices: ['approve', 'always', 'reject'],
      },
      signal,
    );
    return answer === 'approve'
      ? 'once'
      : answer === 'always'
        ? 'always'
        : 'reject';
  }
  private async question(
    runtime: AgentRuntime,
    args: Record<string, unknown>,
    signal: AbortSignal,
    origin?: InteractionContext,
  ): Promise<string> {
    const questions = args.questions as {
      question: string;
      options: { label: string; description: string }[];
      multiple: boolean;
    }[];
    // plan_exit's question: the plan card, beside the plan it is about
    const plan = (args.plan as { file?: unknown } | undefined)?.file;
    const answers: (string | string[])[] = [];
    for (const question of questions) {
      const answer = await this.wait(
        runtime,
        {
          kind: typeof plan === 'string' ? 'plan-exit' : 'question',
          title: question.question,
          choices: question.options.map((option) => option.label),
          multiple: question.multiple,
          ...(typeof plan === 'string' ? { target: plan } : {}),
        },
        signal,
        origin,
      );
      // Closed: nothing was answered, as the terminal says of a card it closes, and the rest are not asked
      if (answer === 'cancelled') return JSON.stringify(null);
      try {
        const value = JSON.parse(answer);
        answers.push([
          ...(Array.isArray(value.choices) ? value.choices : []),
          ...(value.comment ? [value.comment] : []),
        ]);
      } catch {
        answers.push(answer);
      }
    }
    return JSON.stringify(answers);
  }
  private async secret(
    runtime: AgentRuntime,
    request: SecretRequest,
    signal: AbortSignal,
    origin?: InteractionContext,
  ): Promise<void> {
    await this.wait(
      runtime,
      {
        kind: 'secret',
        title: request.question,
        // An extension's secret goes to it; a value with no file is kept as a Circle secret
        target: request.extension
          ? `extension ${request.extension}`
          : request.target_file || `%${request.key}%`,
      },
      signal,
      origin,
      request,
    );
  }
  /**
   * Whether Circle may start a turn of its own in this runtime's folder. A person's message is refused in a folder he has not
   * trusted; a turn Circle goes on with by itself is held to the same, and is not started until he has trusted the folder and
   * the session is opened or selected again.
   */
  private mayStartTurn(runtime: AgentRuntime | undefined): boolean {
    return (
      Boolean(runtime) &&
      !this.closing &&
      !runtime!.isClosing &&
      isFolderTrusted(loadSettings(this.home), runtime!.options.workspace)
    );
  }
  /** A kept turn refused before it starts emits no error of its own: the refusal gets a line here, and the turn stays kept. */
  private async goOn(
    runtime: AgentRuntime,
    run: () => Promise<unknown>,
  ): Promise<void> {
    const id = runtime.session.id;
    let started = false;
    const off = runtime.bus.subscribe((event) => {
      if (event.kind === 'run_start' && !event.tags.subagent) started = true;
    });
    try {
      await run();
    } catch (error) {
      if (!started && this.cancelling.has(id)) {
        // Stopped by the person before it started: it is not kept, and that is no failure
        this.stoppedAt.delete(id);
      } else if (!started && !this.closing) {
        const after = this.store.get(id)?.head ?? null;
        const text = `✖ ${error instanceof Error ? error.message : String(error)}`;
        this.failures.set(id, [
          ...(this.failures.get(id) ?? []).filter(
            (row) => row.after !== after || row.text !== text,
          ),
          {
            id: `failure-${randomUUID()}`,
            after,
            text,
            at: new Date().toISOString(),
          },
        ]);
      }
      throw error;
    } finally {
      off();
    }
  }
  private maybeResumePausedTurn(runtime: AgentRuntime | undefined): boolean {
    if (!this.mayStartTurn(runtime) || !runtime!.canResumePausedTurn())
      return false;
    this.track(
      this.goOn(runtime!, () => runtime!.resumePausedTurn()),
      runtime,
    );
    return true;
  }
  /**
   * The failure line a conversation stopped at, with nothing said after it, and whether the turn can go on from there. A
   * rejected key or sign-in cannot: the same request would be rejected again. Replacing it goes on by itself in the open
   * conversation.
   */
  private stopped(
    runtime: AgentRuntime,
    head: string | null,
  ): Pick<Session, 'stopped'> {
    const id = runtime.session.id;
    const at = this.stoppedAt.get(id);
    const failure = at && this.failures.get(id)?.find((row) => row.id === at);
    if (
      !failure ||
      failure.after !== head ||
      runtime.busy ||
      this.metadata.archivedAt(id)
    )
      return {};
    const resumable =
      !['auth', 'sign_in', 'refused'].includes(failure.failureCause ?? '') &&
      this.mayStartTurn(runtime) &&
      (runtime.canResumePausedTurn() ||
        runtime.canContinueNetworkInterruptedTurn());
    return { stopped: { failure: failure.id, resumable } };
  }
  /** As a turn that was cut off, once: a goal that was at work when the runtime crashed. */
  private maybeContinueCutGoal(runtime: AgentRuntime | undefined): boolean {
    return (
      this.mayStartTurn(runtime) &&
      this.cutGoals.delete(runtime!.session.id) &&
      runtime!.continueCutGoal()
    );
  }
  private maybeContinueInterruptedTurn(
    runtime: AgentRuntime | undefined,
  ): boolean {
    if (!this.mayStartTurn(runtime) || !runtime!.canContinueInterruptedTurn())
      return false;
    this.track(runtime!.continueInterruptedTurn(), runtime);
    return true;
  }
  private maybeContinueNetworkInterruptedTurn(
    runtime: AgentRuntime | undefined,
  ): boolean {
    if (
      !this.mayStartTurn(runtime) ||
      !runtime!.canContinueNetworkInterruptedTurn()
    )
      return false;
    this.track(
      this.goOn(runtime!, () => runtime!.continueNetworkInterruptedTurn()),
      runtime,
    );
    return true;
  }
  private track(
    task: Promise<unknown>,
    runtime = this.active,
    reportFailure = false,
  ) {
    const sessionId = runtime.session.id;
    this.tasks.add(task);
    void task
      .catch((error) => {
        if (
          error &&
          typeof error === 'object' &&
          'compactionOperationId' in error
        )
          return;
        // Harness already emitted the typed failure and its transcript diagnostic.
        if (error instanceof ModelCompletionFailure && !reportFailure) return;
        if (!this.closing) {
          if (this.runtimes.lifecycle(sessionId) !== 'open') return;
          // Harness errors already arrive through run_error on the source session.
          // A manual compaction has no harness turn, so attach its error here.
          if (reportFailure && !this.cancelling.has(sessionId)) {
            const rows = this.failures.get(sessionId) ?? [];
            rows.push({
              id: `failure-${randomUUID()}`,
              after: this.store.get(sessionId)?.head ?? null,
              text: `✖ ${error instanceof Error ? error.message : 'runtime failed'}`,
              ...(error instanceof ModelCompletionFailure
                ? { completionFailure: error.code }
                : {}),
              at: new Date().toISOString(),
            });
            this.failures.set(sessionId, rows);
          }
          this.publish();
        }
      })
      .finally(() => {
        this.tasks.delete(task);
        this.settleHandback(sessionId);
        if (!this.closing) this.publish();
      });
  }
  async dispatch(input: unknown): Promise<RuntimeReply> {
    let command: RuntimeCommand;
    try {
      command = validateRuntimeCommand(input, true);
    } catch (error) {
      return {
        id: String((input as RuntimeCommand)?.id ?? 'invalid'),
        ok: false,
        error: String(error),
      };
    }
    const signature = createHash('sha256')
      .update(JSON.stringify(command))
      .digest('hex');
    const accepted = this.accepted.get(command.id);
    if (accepted)
      return accepted.signature === signature
        ? accepted.reply
        : {
            id: command.id,
            ok: false,
            error: 'command identity was reused with different input',
          };
    const operation = async (ready?: () => void): Promise<RuntimeReply> => {
      try {
        // The window asks for the usage by itself: that is no answer to what went wrong
        if (command.name !== 'plan-usage') this.error = undefined;
        if (this.closing && command.name !== 'close')
          throw Error('runtime is closing');
        // Reject stale actions after a session switch. Answer additionally binds its request origin.
        if (
          command.sessionId &&
          command.sessionId !== this.selectedSessionId &&
          !(
            command.name === 'abort' &&
            typeof command.payload.compactionOperationId === 'string'
          ) &&
          ![
            'select-session',
            'delete-session',
            'rename-session',
            'move-session',
            'archive-session',
            'answer',
            'terminal-tab-run',
            'stop-job',
            'workspace-service',
            'list-external-file-grants',
            'revoke-external-file-grant',
            'remote-bot',
            'remote-bot-native-file',
            'plan-usage',
          ].includes(command.name)
        )
          throw Error('session changed; retry from the current session');
        ready?.();
        const data = await this.execute(command);
        let appliedState: RuntimeReply['appliedState'];
        if (
          !this.closing &&
          command.name !== 'workspace-service' &&
          command.name !== 'remote-bot' &&
          command.name !== 'remote-bot-native-file'
        ) {
          const publication = this.publish();
          if (publication?.tokenStream)
            appliedState = {
              epoch: publication.tokenStream.epoch,
              seq: publication.seq,
            };
        }
        return {
          id: command.id,
          ok: true,
          data,
          ...(appliedState ? { appliedState } : {}),
        };
      } catch (error) {
        const meta =
          error instanceof Error
            ? (error as Error & {
                status?: unknown;
                code?: unknown;
                errorNumber?: unknown;
                errorLevel?: unknown;
                detail?: unknown;
                remoteMessage?: unknown;
                scope?: unknown;
                uploaded?: unknown;
                total?: unknown;
                fileName?: unknown;
                reason?: unknown;
                certificate?: unknown;
              })
            : undefined;
        const errorDetail =
          typeof meta?.detail === 'string'
            ? meta.detail
            : typeof meta?.remoteMessage === 'string'
              ? meta.remoteMessage
              : undefined;
        return {
          id: command.id,
          ok: false,
          error:
            error instanceof Error ? error.message : 'runtime command failed',
          ...(typeof meta?.errorNumber === 'number' &&
          Number.isInteger(meta.errorNumber)
            ? {
                errorNumber: meta.errorNumber,
                errorLevel:
                  meta.errorLevel === 'warn' || meta.errorLevel === 'info'
                    ? meta.errorLevel
                    : ('error' as const),
              }
            : {}),
          ...(typeof meta?.status === 'number'
            ? { errorStatus: meta.status }
            : {}),
          ...(typeof meta?.code === 'string' ? { errorCode: meta.code } : {}),
          ...(error instanceof SessionOccupiedError
            ? { errorCode: 'SESSION_OCCUPIED', errorDetail: error.sessionId }
            : {}),
          ...(errorDetail ? { errorDetail } : {}),
          ...(typeof meta?.scope === 'string' && meta.scope
            ? { errorScope: meta.scope }
            : {}),
          ...(typeof meta?.uploaded === 'number'
            ? { errorUploaded: meta.uploaded }
            : {}),
          ...(typeof meta?.total === 'number'
            ? { errorTotal: meta.total }
            : {}),
          ...(typeof meta?.fileName === 'string'
            ? { errorFileName: meta.fileName }
            : {}),
          ...(typeof meta?.reason === 'string'
            ? { errorReason: meta.reason }
            : {}),
          ...(meta?.certificate && typeof meta.certificate === 'object'
            ? {
                errorCertificate:
                  meta.certificate as UntrustedCertificateChallenge,
              }
            : {}),
        };
      }
    };
    // Answers and interrupts must remain available while an asynchronous action is running.
    const immediate = [
      'answer',
      'terminal-tab-run',
      'abort',
      'state',
      'close',
      'background',
      'stop-job',
      'delete-session',
      'workspace-service',
      'select-session',
      'list-external-file-grants',
      'revoke-external-file-grant',
      'remote-bot',
      'remote-bot-native-file',
      // A sign-in waits on the browser; pasting or cancelling must reach it meanwhile.
      'chatgpt-sign-in',
      // Read for a card of the overview: nothing waits for it
      'plan-usage',
    ].includes(command.name);
    const inTurn = (ready?: () => void): Promise<RuntimeReply> => {
      const turn = this.mutation.then(() => operation(ready));
      this.mutation = turn.then(() => {});
      return turn;
    };
    const result = immediate
      ? operation()
      : (this.lookUpModel(command)?.then(inTurn) ?? inTurn());
    if (!['state', 'export'].includes(command.name)) {
      this.accepted.set(command.id, { signature, reply: result });
    }
    return result;
  }
  /**
   * A typed model that OpenCode's kept list does not have is looked up before its command takes its
   * turn, so that nothing sent meanwhile waits for the service. What it resolves to is run in that
   * turn: it throws where the model was refused, or is no longer the one that is wanted.
   */
  private lookUpModel(
    command: RuntimeCommand,
  ): Promise<() => void> | undefined {
    const { modelId } = command.payload;
    if (command.name !== 'set-model' || typeof modelId !== 'string')
      return undefined;
    const session = command.sessionId ?? this.selectedSessionId;
    this.modelAsked.set(session, command.id);
    const { catalog, options } = this.active;
    const { auth } = options.settings;
    if (
      auth.protocol !== OPENCODE_PROTOCOL ||
      catalog.openCode.model(auth.base_url, modelId.trim())
    )
      return undefined;
    const settled = (refused?: unknown) => () => {
      if (
        this.selectedSessionId !== session ||
        this.modelAsked.get(session) !== command.id
      )
        throw Error(
          `${modelId.trim()} is not used: the model or the connection was changed while OpenCode was asked for it`,
        );
      if (refused) throw refused;
    };
    return this.active
      .requireListedModel(modelId)
      .then(() => settled(), settled);
  }
  private async assertArchivable(
    id: string,
    workspace: string,
    action = 'archiving',
    // Whether its terminal tabs and tasks count: a confirmed archive stops them.
    stoppable = true,
  ): Promise<void> {
    const owner = this.runtimes.get(id);
    if (stoppable && (await this.nativeSessionActive(id, workspace)))
      throw Error(
        `stop this session's native resources and tasks before ${action} it`,
      );
    if (
      stoppable &&
      [...this.taskServices.values()].some((service) =>
        service.hasActiveSession(id),
      )
    )
      throw Error(`stop this session's tasks before ${action} it`);
    if (
      (!owner && sessionOccupied(this.home, id)) ||
      (owner?.session.id === id &&
        (owner.busy ||
          owner.hasSessionAutomation ||
          this.runtimes.lifecycle(id) !== 'open')) ||
      owner?.jobs.list(id).some((job) => job.status === 'running') ||
      [...this.pending.values()].some((pending) => pending.row.sessionId === id)
    )
      throw Error(`stop this session before ${action} it`);
  }
  private checkoutDirectory(origin: string): string {
    return join(
      this.tasksRootFor(loadSettings(this.home)),
      'worktrees',
      identity(origin),
    );
  }
  private managedTaskCheckout(path: string): boolean {
    if (this.taskWorkspaces.has(path)) return true;
    const directory = canonicalPath(
      join(this.options.dataFolder ?? this.home, 'collaboration'),
    );
    if (!folderContains(directory, path)) return false;
    const [project, kind, checkout] = relative(directory, path).split(sep);
    return (
      /^[0-9a-f]{24}$/.test(project ?? '') && kind === 'worktrees' && !!checkout
    );
  }
  private conversationCheckoutTarget(
    root: string,
    id: string,
    expectedBranch?: string,
  ) {
    const target = checkoutTarget(root, id, expectedBranch);
    if (this.managedTaskCheckout(target.path))
      throw Error('task conversations use their own worktree');
    return target;
  }
  private async assertCheckoutMove(id: string) {
    const row = this.store.get(id);
    if (!row || row.parent_id) throw Error('session not found');
    if (this.managedTaskCheckout(row.workspace) || this.sourceTask(id))
      throw Error('task conversations use their own worktree');
    const origin = row.origin_workspace ?? row.workspace;
    this.trustedWorkspace(origin);
    this.trustedWorkspace(row.workspace);
    if (this.metadata.archivedAt(id))
      throw Error('restore this session before continuing');
    if (this.activeWorkspaceMutations.has(id))
      throw Error(
        'wait for workspace actions to finish before moving this session',
      );
    await this.assertArchivable(id, row.workspace, 'moving');
    this.assertNothingQueued(this.runtimes.get(id));
    return { row, origin };
  }
  private assertNothingQueued(
    runtime: AgentRuntime | undefined,
  ): asserts runtime is AgentRuntime {
    if (!runtime || runtime.isClosing || runtime.viewOnly)
      throw Error('stop this session before moving it');
    if (
      runtime.harness.queuedMessages.steering.length ||
      runtime.harness.queuedMessages.followUp.length ||
      runtime.harness.recoverableInputs.items.length
    )
      throw Error(
        'finish or remove queued messages before switching checkouts',
      );
  }
  /**
   * Opens an idle conversation again in another folder, with its mode, model, thinking level
   * and plan. `origin` is the project it is listed under. When the move fails the conversation
   * is opened where it was.
   */
  private async relocate(
    runtime: AgentRuntime,
    target: string,
    origin: string,
    check: () => void = () => {},
  ): Promise<AgentRuntime> {
    const id = runtime.session.id;
    const row = this.store.get(id)!;
    this.services(target);
    const restore = keepConversation(runtime);
    this.jobWakes.get(runtime)?.snooze();
    this.externalBlocked.add(id);
    try {
      await this.externalFiles?.revokeSession(id);
      this.externalGrantOwners.delete(id);
      const owner = await this.runtimes.replace(
        id,
        target,
        () => {
          check();
          this.store.bindExecution(id, row.workspace, target, origin);
        },
        () => {
          const current = this.store.get(id)!;
          if (current.workspace !== row.workspace)
            this.store.bindExecution(
              id,
              current.workspace,
              row.workspace,
              row.origin_workspace,
            );
        },
      );
      this.workspaceSessions.delete(row.workspace);
      this.workspaceSessions.set(target, id);
      if (this.selectedSessionId === id) this.selectRuntime(owner);
      restore(owner);
      if (this.selectedSessionId !== id) owner.yieldLease();
      this.persistLocation();
      return owner;
    } catch (error) {
      const restored = this.runtimes.get(id);
      if (restored && !restored.isClosing) {
        if (this.selectedSessionId === id) this.selectRuntime(restored);
        else restored.yieldLease();
      }
      throw error;
    } finally {
      this.externalBlocked.delete(id);
    }
  }
  /** An open conversation can be without a row, as when its first turn failed. */
  private conversationExists(id: string): boolean {
    return (
      !!this.store.get(id) ||
      [...this.runtimes.values(), ...this.taskRuntimes.values()].some(
        (runtime) => runtime.session.id === id,
      )
    );
  }
  /** By the conversation that is deleted: what happens once it and those that go with it are out of the store. */
  private readonly whenGone = new Map<
    string,
    (ids: readonly string[]) => void
  >();
  /** Deletes a conversation with its subagents and those of its tasks. */
  private async deleteSession(id: string, confirmed: boolean): Promise<void> {
    if (this.movingCheckouts.has(id))
      throw Error('wait for the worktree switch to finish');
    const row = this.store.get(id);
    if (!row || row.parent_id) throw Error('session not found');
    const taskRuntime = [...this.taskRuntimes.values()].find(
      (runtime) => runtime.session.id === id,
    );
    if (taskRuntime) {
      if (!confirmed)
        throw Error('confirm stopping this task before deleting it');
      await this.releaseSessionResources(id, row.workspace, true, true);
    }
    if (!this.runtimes.get(id)) this.workspacePath(row.workspace);
    const owner =
      this.runtimes.get(id) ?? this.runtimes.open(row.workspace, id);
    const owned = this.store.family(id);
    if (
      !confirmed &&
      ((await this.nativeSessionActive(id, row.workspace)) ||
        owner.busy ||
        owner.jobs.list().some((job) => job.status === 'running') ||
        [...this.pending.values()].some((pending) =>
          owned.has(pending.row.sessionId),
        ))
    )
      throw Error(
        'confirm stopping this session and its tasks before deleting it',
      );
    this.deletionFailures.delete(id);
    for (const target of owned) this.externalBlocked.add(target);
    await Promise.all(
      [...owned].map((target) => this.externalFiles?.revokeSession(target)),
    );
    this.whenGone.set(id, (ids) => {
      for (const target of ids) owned.add(target);
      this.letGo(owned);
    });
    const deletion = this.runtimes.delete(id, { confirmed });
    this.publish();
    try {
      await deletion;
    } catch (error) {
      // A cleanup that failed leaves the session in deletion with its history (#195):
      // the window says why, and deleting it again retries the cleanup.
      this.deletionFailures.set(
        id,
        error instanceof Error ? error.message : String(error),
      );
      this.publish();
      throw error;
    } finally {
      this.whenGone.delete(id);
    }
    for (const target of owned) await this.externalFiles?.revokeSession(target);
  }
  /**
   * These conversations are out of the store: nothing is kept of them here, and another one is
   * open before the window is told anything.
   */
  private letGo(gone: ReadonlySet<string>): void {
    for (const target of gone) {
      this.externalBlocked.add(target);
      this.externalGrantOwners.delete(target);
      this.streams.delete(target);
      this.activeRuns.delete(target);
      this.failures.delete(target);
      this.stoppedAt.delete(target);
      this.notices.delete(target);
      this.deletionFailures.delete(target);
      this.planCompletions.delete(target);
      this.turns.delete(target);
      this.turnUsage.delete(target);
      this.sessionEvents.delete(target);
      this.histories.delete(target);
      this.activities.delete(target);
      this.taskSessionIds.delete(target);
      this.changes.delete(target);
      for (const key of this.diffs.keys())
        if (key.startsWith(`${target}:`)) this.diffs.delete(key);
      for (const key of this.toolStates.keys())
        if (key.startsWith(`${target}:`)) this.toolStates.delete(key);
    }
    if (this.openRequest && gone.has(this.openRequest.sessionId))
      this.openRequest = undefined;
    this.history = this.history.filter((item) => !gone.has(item.sessionId));
    if (gone.has(this.previous ?? '')) this.previous = null;
    for (const [folder, session] of this.workspaceSessions)
      if (gone.has(session)) this.workspaceSessions.delete(folder);
    for (const runtime of this.pendingTrustReloads)
      if (gone.has(runtime.session.id))
        this.pendingTrustReloads.delete(runtime);
    if (!this.closing && gone.has(this.active.session.id)) this.openNext();
    try {
      this.metadata.set([...gone], false);
    } catch {
      /* A mark as archived says nothing of a conversation that is gone. */
    }
  }
  /** The open conversation is gone: opens the last one of its folder, or a new one. */
  private openNext(): void {
    const { workspace } = this.active.options;
    // None begins in the worktree of a task
    const folder = this.managedTaskCheckout(workspace)
      ? (this.taskWorkspaces.get(workspace) ?? this.startFolder())
      : workspace;
    const unusable = this.workspaceProblem(folder);
    const next =
      unusable === 'elsewhere'
        ? undefined
        : this.store
            .list(folder, false, true)
            .find(
              (item) =>
                !this.metadata.archivedAt(item.id) &&
                this.runtimes.lifecycle(item.id) === 'open' &&
                (this.runtimes.get(item.id) ||
                  !sessionOccupied(this.home, item.id)),
            );
    try {
      // No conversation starts in a folder that is gone
      this.active = next
        ? this.runtimes.open(folder, next.id)
        : unusable
          ? this.runtime(this.startFolder())
          : this.runtimes.create(folder);
    } catch {
      this.active = this.runtimes.create(this.startFolder());
    }
    // One that was off screen let go of what it had: it is on screen again
    this.active.resumeLease();
    this.workspaceSessions.set(
      this.active.options.workspace,
      this.active.session.id,
    );
  }
  /**
   * Once the work of a conversation that is deleted has stopped: closes the conversations of its
   * tasks, which go with it in one step.
   */
  private async joinTaskConversations(
    starter: AgentRuntime,
  ): Promise<string[]> {
    const { id: deleted } = starter.session;
    const conversations = await conversationsOfTasks({
      store: this.store,
      directory: join(this.options.dataFolder ?? this.home, 'collaboration'),
      deleted,
      // One that is being deleted too is as good as gone
      exists: (id) =>
        this.runtimes.lifecycle(id) === 'open' && this.conversationExists(id),
      atWork: (ledger, task) =>
        [...this.taskServices.values()].some(
          (service) => service.directory === ledger && service.atWork(task),
        ),
      failed: (error) =>
        console.error('the conversations of tasks were kept:', error),
    });
    const joined: string[] = [];
    for (const conversation of conversations) {
      const { id } = conversation;
      if (await this.ranIn(id)) continue;
      // From here to where it is closed nothing else has its turn
      const row = this.store.get(id);
      const runtime = this.runtimes.get(id);
      if (
        !row ||
        row.parent_id ||
        !this.managedTaskCheckout(row.workspace) ||
        this.runtimes.lifecycle(id) !== 'open' ||
        runtime?.busy ||
        runtime?.jobs.list().some((job) => job.status === 'running') ||
        wroteIn(this.store, conversation) ||
        // Another Circle has it open. One that closes, as the application quits, is let go
        (runtime
          ? !runtime.isClosing && !runtime.resumeLease()
          : sessionOccupied(this.home, id))
      )
        continue;
      if (this.viewedSessionId === id) this.viewedSessionId = undefined;
      if (this.active === runtime) this.active = starter;
      await this.runtimes.join(deleted, id);
      await this.releaseSessionResources(id, row.workspace, false);
      await this.options.beforeDelete?.(id);
      joined.push(id);
    }
    if (joined.length) this.publish();
    return joined;
  }
  /** Whether a person ran something in a conversation or worked on a device there. While that cannot be told, they did. */
  private async ranIn(id: string): Promise<boolean> {
    const consoles = new ConsoleRecords(
      join(this.home, CONSOLE_RECORDS_FOLDER),
    );
    if (consoles.read(id)?.person) return true;
    try {
      return (await this.savedLedger())?.ranIn(id) ?? false;
    } catch {
      return true;
    }
  }
  /**
   * `/cd`: a conversation goes on in another trusted folder, listed under that folder from then
   * on. What its old folder has become does not matter: this is the way out of one that is gone.
   */
  private async moveSession(id: string, target: string): Promise<void> {
    const row = this.store.get(id);
    if (!row || row.parent_id) throw Error('session not found');
    if (this.managedTaskCheckout(row.workspace) || this.sourceTask(id))
      throw Error('task conversations use their own worktree');
    if (this.managedTaskCheckout(target))
      throw Error('this folder belongs to a task');
    if (this.metadata.archivedAt(id))
      throw Error('restore this session before continuing');
    if (this.movingCheckouts.has(id))
      throw Error('wait for the worktree switch to finish');
    if (this.activeWorkspaceMutations.has(id))
      throw Error(
        'wait for workspace actions to finish before moving this session',
      );
    if (
      target === row.workspace &&
      (row.origin_workspace ?? row.workspace) === target
    )
      throw Error('the conversation is in this folder already');
    this.movingCheckouts.add(id);
    try {
      await this.assertArchivable(id, row.workspace, 'moving');
      const runtime = this.runtimes.get(id);
      if (runtime) {
        this.assertNothingQueued(runtime);
        runtime.requireMovable();
        await this.relocate(runtime, target, target);
      } else {
        await this.externalFiles?.revokeSession(id);
        this.externalGrantOwners.delete(id);
        this.store.bindExecution(id, row.workspace, target, target);
      }
      // Its own store holds the lease when the conversation is open
      (this.runtimes.get(id)?.store ?? this.store).append(id, [
        movedForModel(row.workspace, target),
      ]);
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `folder-${randomUUID()}`,
        after: this.store.get(id)?.head ?? null,
        text: movedForPerson(row.workspace, target, desktopChinese()),
        at: new Date().toISOString(),
      });
      this.notices.set(id, rows);
    } finally {
      this.movingCheckouts.delete(id);
    }
  }
  /**
   * A conversation whose worktree was deleted goes on in its project, where it came from, and
   * both the person and the model are told that it is not apart from the project any more.
   */
  private async leaveLostWorktree(id: string): Promise<void> {
    const row = this.store.get(id);
    const origin = row?.origin_workspace;
    if (
      !row ||
      row.parent_id ||
      !origin ||
      origin === row.workspace ||
      this.workspaceProblem(row.workspace) !== 'missing' ||
      this.workspaceProblem(origin) ||
      this.movingCheckouts.has(id) ||
      this.metadata.archivedAt(id) ||
      this.managedTaskCheckout(row.workspace) ||
      this.sourceTask(id) ||
      !isFolderTrusted(loadSettings(this.home), origin)
    )
      return;
    const runtime = this.runtimes.get(id);
    this.movingCheckouts.add(id);
    try {
      if (runtime) {
        // Work under way ends where it is; the next message asks again
        try {
          await this.assertArchivable(id, row.workspace, 'moving');
          this.assertNothingQueued(runtime);
        } catch {
          return;
        }
        await this.relocate(runtime, origin, origin);
      } else {
        if (sessionOccupied(this.home, id)) return;
        this.store.bindExecution(id, row.workspace, origin, origin);
      }
      // Its own store holds the lease when the conversation is open
      (this.runtimes.get(id)?.store ?? this.store).append(id, [
        lostWorktreeForModel(row.workspace, origin),
      ]);
      const rows = this.notices.get(id) ?? [];
      rows.push({
        id: `folder-${randomUUID()}`,
        after: this.store.get(id)?.head ?? null,
        text: lostWorktreeForPerson(row.workspace, origin, desktopChinese()),
        at: new Date().toISOString(),
      });
      this.notices.set(id, rows);
    } finally {
      this.movingCheckouts.delete(id);
    }
  }
  private async discardCheckout(
    origin: string,
    generated: GeneratedCheckout,
    failure: unknown,
  ): Promise<never> {
    const path = generated.checkout.path;
    const removed =
      this.store.list(path, true, true).length === 0 &&
      (await removeGeneratedCheckout(origin, generated).catch(() => false));
    if (!removed) {
      const reason =
        failure instanceof Error ? failure.message : String(failure);
      throw Error(`${reason}. new worktree kept at ${path}`);
    }
    const services = this.workspaceServices.get(path);
    this.workspaceServices.delete(path);
    await services?.dispose().catch(() => {});
    this.workspaceRoots.delete(path);
    saveSettingsChange(this.home, (settings) =>
      Object.assign(settings, untrustFolder(settings, path)),
    );
    throw failure;
  }
  // Archiving stops nothing unasked. Once the person confirmed it, the sessions'
  // terminal tabs and tasks stop first, as for a deletion (#201), and only when
  // nothing else keeps any of the sessions from being archived.
  private async prepareArchive(
    rows: { id: string; workspace: string }[],
    confirmed: boolean,
  ): Promise<void> {
    if (confirmed) {
      for (const row of rows)
        await this.assertArchivable(row.id, row.workspace, 'archiving', false);
      for (const row of rows)
        if (await this.nativeSessionActive(row.id, row.workspace))
          await this.releaseSessionResources(row.id, row.workspace);
    }
    for (const row of rows) await this.assertArchivable(row.id, row.workspace);
  }
  // Sessions that passed prepareArchive: they lose their grants to outside files
  // and stay archived until restored.
  private async archiveRows(rows: { id: string }[]): Promise<void> {
    for (const row of rows) this.externalBlocked.add(row.id);
    for (const row of rows) {
      await this.externalFiles?.revokeSession(row.id);
      this.externalGrantOwners.delete(row.id);
    }
    this.metadata.set(
      rows.map((row) => row.id),
      true,
    );
  }
  private resetPlan(runtime: AgentRuntime): void {
    const tracker = new PlanCompletionTracker();
    tracker.reset(runtime.todos);
    this.planCompletions.set(runtime.session.id, tracker);
  }
  /** An empty untitled session. It is not kept once the user leaves it. */
  private async unusedSession(id: string): Promise<boolean> {
    const row = this.store.get(id);
    if (
      !row ||
      row.parent_id ||
      row.head ||
      row.title ||
      this.movingCheckouts.has(id)
    )
      return false;
    const owner = this.runtimes.get(id);
    if (
      !owner ||
      owner.busy ||
      owner.hasSessionAutomation ||
      this.store.hasGoal(id)
    )
      return false;
    // An agent-only parent and recoverable drafts are real work even without a
    // chat head. Leaving the view must not delete their provenance or payload.
    if (
      this.taskAgentAttempts(id).records.length ||
      this.taskProjectionErrors.size
    )
      return false;
    if (owner.harness.recoverableInputs.items.length) return false;
    const root =
      this.workspaceRoots.get(row.workspace)?.canonical ?? row.workspace;
    if (await this.nativeSessionActive(id, root)) return false;
    if ((await this.workspaceServices.get(root)?.terminals.list(id))?.length)
      return false;
    // Durable operations are real session work even when a tool failed before
    // producing a chat message or allocating a terminal. Include every state:
    // completed/reconciled records still carry this owner's idempotency history.
    if ((await this.savedLedger())?.list({ sessionId: id, limit: 1 }).length)
      return false;
    // Resource reads yield: recheck the session before classifying it as empty.
    const current = this.store.get(id);
    if (!current || current.head || current.title || owner.busy) return false;
    if (
      this.taskAgentAttempts(id).records.length ||
      owner.harness.recoverableInputs.items.length
    )
      return false;
    if (owner.jobs.list().some((job) => job.status === 'running')) return false;
    if (
      [...this.pending.values()].some((pending) => pending.row.sessionId === id)
    )
      return false;
    return this.runtimes.lifecycle(id) === 'open';
  }
  private async dropUnused(id: string): Promise<void> {
    if (
      !id ||
      id === this.selectedSessionId ||
      !(await this.unusedSession(id)) ||
      this.movingCheckouts.has(id)
    )
      return;
    await this.runtimes.delete(id, { confirmed: true });
    this.publish();
  }
  // Conversations with no project live here, not in the default circle workspace.
  // That folder is a project of its own; sharing it made "no project" look like circle.
  private unscopedPath(): string {
    return join(this.home, 'unscoped');
  }
  private isUnscoped(target: string): boolean {
    const unscoped = this.unscopedPath();
    if (target === unscoped) return true;
    try {
      return target === realpathSync.native(unscoped);
    } catch {
      return false;
    }
  }
  private workspaceById(id: string): string {
    for (const row of this.store.list(undefined, true)) {
      const project = row.origin_workspace ?? row.workspace;
      if (identity(project) === id) return project;
    }
    if (identity(this.active.options.workspace) === id)
      return this.active.options.workspace;
    for (const owner of this.runtimes.values())
      if (identity(owner.options.workspace) === id)
        return owner.options.workspace;
    for (const folder of this.opened)
      if (identity(folder) === id) return folder;
    try {
      const scratch = realpathSync.native(this.scratchPath());
      if (identity(scratch) === id || identity(this.scratchPath()) === id)
        return scratch;
    } catch {
      /* The scratch folder is not there yet. */
    }
    throw Error('workspace not found');
  }
  // A folder's root sessions, archived ones and the open one before its first
  // message included.
  private workspaceRows(workspaceId: string) {
    return this.store
      .list(undefined, false, true)
      .filter(
        (row) =>
          identity(row.origin_workspace ?? row.workspace) === workspaceId,
      );
  }
  // The folders the workspace list shows: every folder a stored session names,
  // archived ones included, the open conversation's, and those opened on home.
  private listedFolders(
    rows = this.store.list(undefined, false, true),
  ): string[] {
    return [
      ...new Set([
        ...rows.map((row) => row.origin_workspace ?? row.workspace),
        this.store.get(this.active.session.id)?.origin_workspace ??
          this.active.options.workspace,
        ...this.opened,
      ]),
    ];
  }
  // The home composer chooses these before a session exists. Apply them to the
  // runtime that will run the first message, so the turn uses that choice.
  private async applyHomeChoices(
    runtime: AgentRuntime,
    p: Record<string, unknown>,
  ): Promise<void> {
    if (
      typeof p.modelId === 'string' &&
      p.modelId !== runtime.harness.model.model
    ) {
      const id = text(p.modelId, 'model');
      await runtime.requireListedModel(id);
      this.chooseModel(runtime, id, p.listed);
    }
    if (p.effort !== undefined) {
      const effort = text(p.effort, 'effort');
      if (effort !== 'default') runtime.setThinkingLevel(effort);
    }
    if (p.mode !== undefined) {
      if (!isSessionMode(p.mode)) throw Error('invalid mode');
      runtime.setMode(p.mode);
    }
  }
  // A leftover untitled session with no messages is reused so the first message
  // does not sit beside it. Opening a folder does not create one.
  private conversationRuntime(workspace: string): AgentRuntime {
    const empty = this.store
      .list(workspace, false, true)
      .find(
        (row) =>
          !row.parent_id &&
          !row.title &&
          !this.metadata.archivedAt(row.id) &&
          this.store.messages(row.id).length === 0 &&
          !this.store.hasGoal(row.id) &&
          this.runtimes.lifecycle(row.id) !== 'deleting' &&
          !this.runtimes.get(row.id)?.busy,
      );
    return empty
      ? this.runtimes.open(workspace, empty.id)
      : this.runtimes.create(workspace);
  }
  private async submitPrompt(
    runtime: AgentRuntime,
    p: Record<string, unknown>,
    untilStored = false,
    inputId?: string,
  ): Promise<{ sessionId?: string }> {
    this.assertTaskSettings();
    await this.reloadTrustedRuntime(runtime);
    if (!isFolderTrusted(runtime.options.settings, runtime.options.workspace))
      throw Error('trust the workspace before running Circle');
    if (!this.options.model && !isReady(runtime.options.settings))
      throw Error('connect an API URL, key and model first');
    const sent = text(p.text, 'prompt');
    const filesAt = p.filesOffset ?? p.attachmentOffset ?? sent.length;
    if (
      !Number.isSafeInteger(filesAt) ||
      (filesAt as number) < 0 ||
      (filesAt as number) > sent.length
    )
      throw Error('invalid attachments');
    // What the person typed and pasted goes as it is. The files and skills after it were read for
    // them: a saved secret there reads as its name
    const words = sent.slice(0, filesAt as number);
    const files = sent.slice(words.length);
    const prompt =
      words +
      runtime.jobs.redact(
        files,
        runtime.session.id,
        [words, ...runtime.harness.queuedRows.map((row) => row.text)],
        selectedScreen(files),
      );
    if (!prompt.trim()) throw Error('prompt is empty');
    this.jobWakes.get(runtime)?.personSent();
    const kind = p.kind ?? 'steering';
    if (!['steering', 'follow-up', 'now'].includes(String(kind)))
      throw Error('invalid queue kind');
    const attachments = givenMedia(p.attachments);
    const display =
      p.display === undefined ? undefined : text(p.display, 'display');
    // A command whose durable input is already recorded is a replay: it goes
    // through the queue under the same input id instead of starting a turn twice.
    if (
      runtime.busy ||
      runtime.harness.pendingMessageCount > 0 ||
      (inputId !== undefined &&
        this.store.inputs.get(runtime.session.id, inputId))
    ) {
      if (untilStored) throw Error('a turn is running');
      const id = runtime.harness.queue(
        prompt,
        kind === 'follow-up' ? 'followUp' : 'steer',
        attachments,
        {
          inputId,
          sent,
          display,
          attachmentOffset: p.attachmentOffset as number | undefined,
        },
      );
      if (runtime.harness.queuedRows.some((row) => row.id === id)) {
        const work =
          kind === 'now'
            ? runtime.sendQueuedThrough(id)
            : runtime.runPendingInputs();
        if (work) this.track(work, runtime);
      }
      return {};
    }
    const run = runtime.harness.run(prompt, display, attachments);
    this.track(run, runtime);
    if (!untilStored) return {};
    const failed = run.then(
      () => undefined,
      (error: unknown) => error,
    );
    const deadline = Date.now() + 8000;
    while (
      !this.store
        .messages(runtime.session.id)
        .some((message) => message.role === 'user')
    ) {
      const error = await Promise.race([
        failed,
        new Promise((resolve) => setTimeout(resolve, 15)).then(() => undefined),
      ]);
      if (
        this.store
          .messages(runtime.session.id)
          .some((message) => message.role === 'user')
      )
        break;
      if (error) throw error;
      // Connecting the session's MCP servers comes before the message is stored and can
      // take longer than this. The turn goes on and reports its own failure, so a slow
      // connection is no error here: the session exists and the window can open it.
      if (Date.now() > deadline) break;
    }
    return { sessionId: runtime.session.id };
  }
  private async execute(command: RuntimeCommand): Promise<unknown> {
    if (
      command.name === 'abort' &&
      typeof command.payload.compactionOperationId === 'string' &&
      command.sessionId
    ) {
      const owner =
        this.runtimes.get(command.sessionId) ??
        [...this.taskRuntimes.values()].find(
          (r) => r.session.id === command.sessionId,
        );
      if (!owner || owner.isClosing) return {};
      if (owner.viewOnly) throw Error('this session is read-only');
      const operationId = text(
        command.payload.compactionOperationId,
        'compaction operation',
      );
      if (
        owner.compaction?.operationId !== operationId ||
        owner.compaction.status !== 'running'
      )
        return {};
      this.cancelling.add(owner.session.id);
      try {
        await owner.cancel({
          keepQueue: true,
          compactionOperationId: operationId,
        });
      } finally {
        this.cancelling.delete(owner.session.id);
      }
      return {};
    }
    if (command.name === 'remote-bot-native-file') {
      const { binding, path, paths, action, file } = command.payload;
      if (typeof binding !== 'string') throw Error('invalid remote file');
      const port = remoteBotPort(this.home, binding);
      const fetcher = tlsAwareFetch({ home: this.home });
      if (action === 'upload-batch') {
        if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string'))
          throw Error('invalid remote file');
        return uploadSelectedBatch(port, paths as string[], fetcher);
      }
      if (typeof path !== 'string') throw Error('invalid remote file');
      if (action === 'upload') return uploadSelected(port, path, fetcher);
      if (action === 'save')
        return saveRemoteFile(
          port,
          file as import('../../../src/remote_bot_protocol.js').ChatFile,
          path,
          fetcher,
        );
      throw Error('invalid remote file operation');
    }
    if (command.name === 'remote-bot')
      return remoteBotRequest(
        remoteBotPort(this.home),
        command.payload,
        tlsAwareFetch({ home: this.home }),
      );
    if (command.name === 'knowledge') {
      if (command.sessionId && command.sessionId !== this.selectedSessionId)
        throw Error('knowledge-changed');
      if (
        this.viewedSessionId &&
        !['list', 'detail', 'source', 'history', 'settings'].includes(
          String(command.payload.op),
        )
      )
        throw Error('knowledge-read-only');
      return this.desktopKnowledge.execute(this.active, command.payload, true);
    }
    if (command.name === 'workspace-service')
      return this.workspaceCommand(command);
    this.metadata.refresh();
    this.synchronizeSharedSettings(loadSettings(this.home));
    const p = command.payload;
    if (command.name === 'checkout-branches' || command.name === 'checkouts') {
      const root = this.trustedWorkspace(
        this.workspaceById(text(p.workspaceId, 'workspace')),
      );
      if (command.name === 'checkout-branches')
        return listCheckoutBranches(root);
      const selected = command.sessionId
        ? this.store.get(command.sessionId)
        : undefined;
      const current =
        selected && (selected.origin_workspace ?? selected.workspace) === root
          ? selected.workspace
          : root;
      return listCheckouts(root, current).filter(
        (row) => !this.managedTaskCheckout(row.path),
      );
    }
    if (command.name === 'checkout-move-status') {
      try {
        await this.assertCheckoutMove(
          command.sessionId ?? this.selectedSessionId,
        );
        return {};
      } catch (error) {
        return {
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
    // The plan is the connection's, whichever conversation is looked at
    if (command.name === 'plan-usage') {
      const read = () =>
        this.planUsage.read(this.active.options.settings, 60_000);
      const usage = await read();
      // Another connection was saved meanwhile. The window waits for this answer and asks for no other
      return this.planUsage.view(this.active.options.settings) ? usage : read();
    }
    // An answer to a card: it addresses the card's own conversation
    if (command.name === 'terminal-tab-run')
      return this.runInTerminalTab(command.sessionId, p);
    // These capability operations address their explicit owner and must never
    // open or acquire the unrelated session currently being inspected.
    if (command.name === 'revoke-external-file-grant')
      return this.revokeExternalFileGrant(
        command.sessionId ?? this.selectedSessionId,
        text(p.id, 'grant'),
      );
    if (command.name === 'list-external-file-grants') {
      const ownerId = command.sessionId ?? this.selectedSessionId;
      const owner = this.externalOwner(ownerId, 'read');
      if (this.externalGrantOwners.get(ownerId) !== owner) {
        await this.externalFiles?.revokeSession(ownerId);
        return [];
      }
      return this.externalFiles?.list(ownerId) ?? [];
    }
    let runtime = this.active;
    const folder = folderNeed(command.name, p);
    if (command.name === 'select-session')
      await this.leaveLostWorktree(text(p.id, 'session'));
    else if (folder !== 'none') {
      await this.leaveLostWorktree(this.selectedSessionId);
      runtime = this.active;
    }
    const viewed = this.viewedSessionId
      ? this.store.get(this.viewedSessionId)
      : undefined;
    if (folder !== 'none')
      for (const workspace of [
        runtime.options.workspace,
        ...(viewed ? [viewed.workspace] : []),
      ])
        if (folder === 'needed') this.workspaceRoot(workspace);
        else this.workspacePath(workspace);
    if (
      this.viewedSessionId &&
      !WITHOUT_CONVERSATION.has(command.name) &&
      ![
        'state',
        'close',
        'select-session',
        'new-session',
        'begin-session',
        'open-workspace',
        'set-default-workspace',
        'delete-session',
        'archive-session',
        'archive-workspace',
        'remove-workspace',
        'rename-session',
        'move-session',
        'answer',
        'stop-job',
        'export',
        'clone',
        'fork',
      ].includes(command.name)
    ) {
      const row = this.store.get(this.viewedSessionId);
      if (!row) throw Error('session not found');
      if (
        command.name === 'switch-checkout' &&
        (this.managedTaskCheckout(row.workspace) || this.sourceTask(row.id))
      )
        throw Error('task conversations use their own worktree');
      // This acquires a lease only after the previous writer released it. A live
      // foreign writer rejects the action without touching the selected history.
      if (!(await this.takeBackViewed(row)))
        throw new SessionOccupiedError(row.id);
      runtime = this.active;
    }
    if (
      this.runtimes.lifecycle(this.selectedSessionId) !== 'open' &&
      ![
        'state',
        'close',
        'select-session',
        'new-session',
        'begin-session',
        'delete-session',
        'answer',
      ].includes(command.name)
    )
      throw Error('session is deleting; wait for cleanup to finish');
    if (
      this.metadata.archivedAt(this.selectedSessionId) &&
      [
        'prompt',
        'send-queued',
        'session-automation',
        'shell',
        'write-file',
        'custom-command',
        'load-skill',
        'compact',
        'share',
        'select-branch',
        'label-branch',
        'set-plan-mode',
        'set-mode',
        'set-model',
        'set-auto',
        'set-effort',
        'resume-paused-turn',
      ].includes(command.name)
    )
      throw Error('restore this session before continuing');
    switch (command.name) {
      case 'state':
        return this.snapshot();
      case 'prompt':
        await this.submitPrompt(runtime, p, false, command.id);
        return {};
      case 'switch-checkout': {
        const id = runtime.session.id;
        const create = p.createWorktree === true;
        if (
          (p.createWorktree !== undefined && !create) ||
          create === (p.checkoutId !== undefined)
        )
          throw Error('choose an existing checkout or a new worktree');
        this.movingCheckouts.add(id);
        let generated: GeneratedCheckout | undefined;
        let origin: string | undefined;
        try {
          const eligibility = await this.assertCheckoutMove(id);
          const { row } = eligibility;
          origin = eligibility.origin;
          if (
            p.expectedPath !== undefined &&
            text(p.expectedPath, 'execution path') !== row.workspace
          )
            throw Error('execution location changed; reopen the worktree menu');
          if (create)
            generated = await createGeneratedCheckout(
              row.workspace,
              this.checkoutDirectory(origin),
              {
                expectedBranch:
                  p.expectedBranch === undefined
                    ? undefined
                    : text(p.expectedBranch, 'execution branch'),
              },
            );
          const expectedTargetBranch =
            create || p.expectedTargetBranch === undefined
              ? undefined
              : text(p.expectedTargetBranch, 'destination branch');
          const target =
            generated?.checkout ??
            this.conversationCheckoutTarget(
              origin,
              text(p.checkoutId, 'checkout'),
              expectedTargetBranch,
            );
          if (target.path === row.workspace)
            return { ...target, switched: false };
          this.bindWorkspace(target.path);
          saveSettingsChange(this.home, (settings) =>
            Object.assign(settings, trustFolder(settings, target.path)),
          );
          await this.relocate(runtime, target.path, eligibility.origin, () => {
            if (expectedTargetBranch !== undefined)
              this.conversationCheckoutTarget(
                eligibility.origin,
                target.id,
                expectedTargetBranch,
              );
          });
          return { ...target, switched: true, changesMoved: false };
        } catch (error) {
          if (
            generated &&
            origin &&
            this.store.get(id)?.workspace !== generated.checkout.path
          )
            return await this.discardCheckout(origin, generated, error);
          throw error;
        } finally {
          this.movingCheckouts.delete(id);
        }
      }
      case 'move-session': {
        // The folder was chosen in the native dialog, which made it one the window knows
        const target = this.trustedWorkspace(
          this.workspaceById(text(p.workspaceId, 'workspace')),
        );
        const id = text(p.id, 'session');
        await this.moveSession(id, target);
        return { sessionId: id, workspaceId: identity(target) };
      }
      case 'begin-session': {
        const promptText = text(p.text, 'prompt');
        if (!promptText.trim()) throw Error('prompt is empty');
        if (p.prepareOnly !== undefined && typeof p.prepareOnly !== 'boolean')
          throw Error('invalid command preparation');
        if (
          p.worktreeBase !== undefined &&
          (p.workspaceId === undefined || p.checkoutId !== undefined)
        )
          throw Error('choose a project and one checkout or worktree branch');
        const workspace =
          p.workspaceId === undefined
            ? // Work with no project: the first message opens in a task folder of its own.
              this.taskFolder()
            : this.workspaceById(text(p.workspaceId, 'workspace'));
        if (!isFolderTrusted(loadSettings(this.home), workspace))
          throw Error('trust the workspace before running Circle');
        // A root replaced since it was opened is refused, as for every session.
        this.bindWorkspace(workspace);
        const generated =
          p.worktreeBase === undefined
            ? undefined
            : await createGeneratedCheckout(
                workspace,
                this.checkoutDirectory(workspace),
                { base: text(p.worktreeBase, 'worktree branch') },
              );
        const target =
          generated?.checkout.path ??
          (p.checkoutId === undefined
            ? workspace
            : this.conversationCheckoutTarget(
                workspace,
                text(p.checkoutId, 'checkout'),
                p.expectedTargetBranch === undefined
                  ? undefined
                  : text(p.expectedTargetBranch, 'destination branch'),
              ).path);
        const previous = this.active;
        let owner: AgentRuntime | undefined;
        try {
          this.bindWorkspace(target);
          if (target !== workspace)
            saveSettingsChange(this.home, (settings) =>
              Object.assign(settings, trustFolder(settings, target)),
            );
          owner = this.conversationRuntime(target);
          if (target !== workspace)
            owner.store.bindExecution(
              owner.session.id,
              target,
              target,
              workspace,
            );
          this.selectRuntime(owner);
          await this.applyHomeChoices(owner, p);
          const started =
            p.prepareOnly === true
              ? { sessionId: owner.session.id }
              : await this.submitPrompt(owner, p, true);
          // Home shows the notice. Starting the session from there marks it
          // seen, the same as dismissing it.
          if (this.whatsNew) {
            dismissWhatsNew(this.home);
            this.whatsNew = undefined;
          }
          return { sessionId: started.sessionId ?? owner.session.id };
        } catch (error) {
          if (!generated) throw error;
          if (
            owner &&
            !owner.busy &&
            !this.store.messages(owner.session.id).length
          ) {
            const id = owner.session.id;
            await this.runtimes.delete(id, { confirmed: true }).catch(() => {});
            if (this.runtimes.lifecycle(id) === 'deleted') {
              this.workspaceSessions.delete(target);
              if (this.selectedSessionId === id) this.selectRuntime(previous);
            }
          }
          return this.discardCheckout(workspace, generated, error);
        }
      }
      case 'abort': {
        const operationId =
          p.compactionOperationId === undefined
            ? undefined
            : text(p.compactionOperationId, 'compaction operation');
        if (
          operationId &&
          (runtime.compaction?.operationId !== operationId ||
            runtime.compaction.status !== 'running')
        )
          return {};
        // The turn that it meant has ended, and the goal waits for background jobs: it goes on waiting
        if (
          !operationId &&
          !runtime.busy &&
          runtime.automationView().goal?.waits
        )
          return {};
        if (!operationId) this.jobWakes.get(runtime)?.snooze();
        const id = runtime.session.id;
        this.cancelling.add(id);
        try {
          await runtime.cancel({
            keepQueue: true,
            compactionOperationId: operationId,
          });
        } finally {
          this.cancelling.delete(id);
        }
        // What the turn had not read yet is sent next, one turn each, as esc in the terminal does it
        if (
          !runtime.isClosing &&
          !runtime.busy &&
          runtime.harness.pendingMessageCount
        ) {
          this.jobWakes.get(runtime)?.personSent();
          const work = runtime.runPendingInputs();
          if (work) this.track(work, runtime);
        }
        return {};
      }
      case 'session-automation': {
        if (p.name !== 'goal' && p.name !== 'loop')
          throw Error('unknown session command');
        await this.reloadTrustedRuntime(runtime);
        if (
          !isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        )
          throw Error('trust the workspace before running Circle');
        // The card and the row act on the goal they show, never on one that took its place. Where
        // nothing may be written, that is the reason that is said
        if (
          p.goal !== undefined &&
          !runtime.viewOnly &&
          !meansGoal(runtime.automationView().goal, p.goal)
        )
          throw new AutomationRefused('the goal has changed meanwhile');
        const args = text(p.args ?? '', 'arguments');
        // Read for the person, as the files of a message are: a saved secret in one reads as its name
        const files = runtime.jobs.redact(
          text(p.files ?? '', 'files'),
          runtime.session.id,
          [args],
        );
        const media = givenMedia(p.attachments);
        const notice = runtime.sessionAutomation(
          p.name,
          args,
          files || media.length ? { files, media } : undefined,
        );
        if (goalWent(notice)) this.jobWakes.get(runtime)?.snooze();
        return { notice };
      }
      case 'send-queued': {
        this.track(
          runtime.sendQueuedThrough(text(p.id, 'queued input id')),
          runtime,
        );
        return {};
      }
      case 'clear-queue':
        return runtime.harness.clearQueue();
      case 'remove-queued': {
        if (p.id !== undefined)
          return runtime.harness.removeInput(text(p.id, 'queued input id'));
        if (!['steering', 'follow-up'].includes(String(p.kind)))
          throw Error('invalid queue kind');
        return runtime.harness.removeQueued(
          p.kind === 'steering' ? 'steer' : 'followUp',
          Number(p.index),
          text(p.text, 'queued message'),
        );
      }
      case 'edit-queued': {
        if (p.id !== undefined)
          return runtime.harness.editInput(
            text(p.id, 'queued input id'),
            text(p.text, 'queued message'),
            text(p.updatedText, 'updated message'),
          );
        if (
          !Number.isSafeInteger(p.expectedQueueVersion) ||
          Number(p.expectedQueueVersion) < 0
        )
          throw Error('queued message revision is required');
        if (!['steering', 'follow-up'].includes(String(p.kind)))
          throw Error('invalid queue kind');
        return runtime.harness.editQueued(
          p.kind === 'steering' ? 'steer' : 'followUp',
          Number(p.index),
          text(p.text, 'queued message'),
          text(p.updatedText, 'updated message'),
          Number(p.expectedQueueVersion),
        );
      }
      case 'background':
        return runtime.jobs.backgroundForeground();
      case 'new-session': {
        const previous = this.selectedSessionId;
        // `/new` typed in a conversation takes its goal and its loops away. The new session
        // button only opens another one beside it.
        const left =
          p.leaves === undefined
            ? undefined
            : this.runtimes.get(text(p.leaves, 'session'));
        // Work with no project of its own gets a task folder; a project keeps its
        // own sessions together. The draft conversation the app fell back to is not
        // this task's, so it stays where it was, ready for the next loose question.
        const task = await this.projectlessTask(runtime, previous, left);
        if (task) return { sessionId: task.session.id };
        this.workspaceRoot(this.selectedWorkspace);
        if ((await this.unusedSession(previous)) && !this.viewedSessionId)
          return { sessionId: previous };
        const owner = this.runtimes.create(this.selectedWorkspace);
        await this.carryExtensions(owner, previous);
        // While it still holds what it leaves
        this.leaveForNew(left, owner);
        this.selectRuntime(owner);
        if (previous !== owner.session.id) await this.dropUnused(previous);
        return { sessionId: owner.session.id };
      }
      case 'select-session': {
        const id = text(p.id, 'session');
        const row = this.store.get(id);
        const taskRuntime = [...this.taskRuntimes.values()].find(
          (task) => task.session.id === id,
        );
        if (taskRuntime && !taskRuntime.isClosing) {
          this.selectRuntime(taskRuntime);
          return { sessionId: id };
        }
        if (!row || row.parent_id) throw Error('session not found');
        if (id === this.selectedSessionId && !this.viewedSessionId)
          return { sessionId: id };
        const previous = this.selectedSessionId;
        if (!this.runtimes.get(id)) this.workspacePath(row.workspace);
        try {
          const owner = this.runtimes.open(row.workspace, id);
          await this.reloadTrustedRuntime(owner);
          await this.carryExtensions(owner, previous);
          if (owner.isClosing || this.closing)
            throw Error('session is closing');
          // Opened again from another conversation: its instruction files are read as they are now
          if (previous !== id) owner.reopened();
          this.selectRuntime(owner);
          if (previous !== id) await this.dropUnused(previous);
          if (!this.maybeContinueCutGoal(owner))
            this.maybeContinueInterruptedTurn(owner);
        } catch (error) {
          if (!(error instanceof SessionOccupiedError)) throw error;
          const leaving = this.runtimes.get(previous);
          if (leaving && leaving.session.id !== id) leaving.yieldLease();
          this.previous = this.selectedSessionId;
          this.viewedSessionId = id;
        }
        return { sessionId: id };
      }
      case 'delete-session':
        await this.deleteSession(text(p.id, 'session'), p.confirmed === true);
        return { sessionId: this.selectedSessionId };
      case 'archive-session': {
        const id = text(p.id, 'session');
        const row = this.store.get(id);
        if (!row || row.parent_id) throw Error('session not found');
        const archive = flag(p.archived);
        if (archive) await this.prepareArchive([row], p.confirmed === true);
        if (archive) {
          this.externalBlocked.add(id);
          await this.externalFiles?.revokeSession(id);
          this.externalGrantOwners.delete(id);
        }
        if (!archive) this.externalBlocked.delete(id);
        this.metadata.set([id], archive);
        return { sessionId: id, archivedAt: this.metadata.archivedAt(id) };
      }
      case 'archive-workspace': {
        const workspaceId = text(p.workspaceId, 'workspace');
        const rows = this.workspaceRows(workspaceId);
        // A folder that only holds archived sessions is still one Circle can name,
        // so ask workspaceById before deciding there is nothing to hide.
        this.workspaceById(workspaceId);
        await this.prepareArchive(rows, p.confirmed === true);
        await this.archiveRows(rows);
        return { archived: rows.length };
      }
      case 'remove-workspace': {
        // Removing a folder on the settings page is one step: its sessions are
        // archived, Circle stops trusting it and forgets it was opened. What keeps
        // a session from being archived refuses the step before any of that, so a
        // refused remove changes nothing.
        const workspaceId = text(p.workspaceId, 'workspace');
        const folder = this.workspaceById(workspaceId);
        const rows = this.workspaceRows(workspaceId);
        await this.prepareArchive(rows, p.confirmed === true);
        await this.archiveRows(rows);
        await this.saveFolderTrust(folder, false);
        // An opened folder with no sessions would otherwise stay listed, which
        // reads as a remove that does nothing.
        this.opened.delete(folder);
        // Archived sessions keep their folder listed. The settings page says which
        // happened from this answer, not from the sessions it counted.
        return {
          archived: rows.length,
          listed: this.listedFolders().some(
            (path) => identity(path) === workspaceId,
          ),
        };
      }
      case 'rename-session':
        if (!this.store.get(String(p.id ?? command.sessionId)))
          throw Error('session not found');
        // The person chose this name. A later open, here or in the terminal,
        // does not replace it with a generated title.
        this.store.rename(
          String(p.id ?? command.sessionId),
          text(p.title, 'title'),
          true,
        );
        return {};
      case 'fork':
      case 'clone':
      case 'select-branch': {
        if (
          command.name === 'select-branch' &&
          (runtime.busy ||
            runtime.jobs.list().some((job) => job.status === 'running'))
        )
          throw Error('stop the current turn before branching');
        const sourceId = this.selectedSessionId;
        const workspace = this.selectedWorkspace;
        const nodes = this.store.tree(sourceId);
        const node = p.messageId
          ? nodes.find((node) => node.id === p.messageId)
          : undefined;
        if ((p.messageId || command.name !== 'clone') && !node)
          throw Error('checkpoint not found');
        const head =
          command.name === 'clone'
            ? this.store.get(sourceId)!.head
            : command.name === 'fork'
              ? node!.parent
              : node!.id;
        this.store.requireBalancedTools(this.store.messages(sourceId, head));
        if (command.name === 'select-branch') {
          this.jobWakes.get(runtime)?.snooze();
          await runtime.selectBranch(head);
        } else {
          const previous = sourceId;
          const fork = this.store.fork(sourceId, workspace, head);
          const owner = this.runtimes.open(workspace, fork.id);
          this.selectRuntime(owner);
          runtime = owner;
          this.previous = previous;
        }
        runtime.policy.setYolo(runtime.session.id, false);
        this.resetPlan(runtime);
        return { sessionId: runtime.session.id };
      }
      case 'label-branch': {
        const node = runtime.store
          .tree(runtime.session.id)
          .find((node) => node.id === p.messageId);
        if (!node?.message) throw Error('checkpoint not found');
        runtime.store.setLabel(
          runtime.session.id,
          node.message.id,
          text(p.label, 'label'),
        );
        return {};
      }
      case 'set-model': {
        const id = text(p.modelId, 'model');
        await runtime.requireListedModel(id);
        this.chooseModel(runtime, id, p.listed);
        if (p.saveDefault === true) {
          const settings = saveSettingsChange(this.home, (saved) => {
            saved.auth.model = runtime.harness.model.model;
          });
          runtime.options.settings.auth.model = settings.auth.model;
        }
        this.maybeResumePausedTurn(runtime);
        return {};
      }
      case 'set-effort': {
        runtime.applyThinkingChoice(text(p.effort, 'effort'));
        const settings = saveSettingsChange(this.home, (saved) => {
          saved.default_thinking = runtime.options.settings.default_thinking;
        });
        this.applySharedEffort(settings.default_thinking, runtime);
        return {};
      }
      case 'set-plan-mode':
        runtime.setPlanMode(flag(p.enabled));
        if (flag(p.enabled))
          await this.externalFiles?.revokeSession(runtime.session.id);
        return {};
      case 'set-auto':
        runtime.policy.setYolo(runtime.session.id, flag(p.enabled));
        return {};
      case 'set-mode':
        if (!isSessionMode(p.mode)) throw Error('invalid mode');
        runtime.setMode(p.mode);
        if (p.mode === 'plan')
          await this.externalFiles?.revokeSession(runtime.session.id);
        return {};
      case 'configure': {
        if (
          [...this.runtimes.values()].some(
            (owner) =>
              owner.isClosing ||
              owner.busy ||
              owner.jobs.list().some((job) => job.status === 'running'),
          )
        )
          throw Error('finish the current turn before changing connection');
        const endpoint = this.endpointOf(p.endpoint);
        const provider = this.providerOf(p.provider, endpoint);
        const protocol =
          provider === p.provider
            ? text(p.protocol, 'protocol')
            : OPENCODE_PROTOCOL;
        // A ChatGPT plan signs in; it is never configured with a key here.
        if (!isProtocol(protocol) || protocol === 'chatgpt')
          throw Error('invalid protocol');
        if (provider) {
          const selected = providerPreset(provider);
          if (selected.source === 'signin') throw Error('invalid provider');
          if (selected.protocol && selected.protocol !== protocol)
            throw Error('provider protocol mismatch');
        }
        // OpenCode's service is chosen as a provider, never as a kind of API
        if (
          protocol === OPENCODE_PROTOCOL &&
          (!provider || providerPreset(provider).protocol !== protocol)
        )
          throw Error('invalid protocol');
        const baseUrl = normalizeBaseUrl(endpoint, protocol);
        const model = text(p.model, 'model');
        if (!model.trim()) throw Error('model required');
        // An empty key keeps the saved one on the same host, so the path or the model can
        // change alone; another host needs its own key.
        const secret = this.keyFor(baseUrl, p.apiKey);
        if (!secret) throw Error('enter the API key for this endpoint');
        // Its list alone says how a model is asked: a model it does not have is refused before anything is saved
        if (protocol === OPENCODE_PROTOCOL)
          await runtime.catalog.openCode.find(baseUrl, model, secret);
        const settings = withConnectionLock(this.home, () => {
          saveCredentials({ api_key: secret }, this.home);
          return saveSettingsChange(this.home, (saved) => {
            Object.assign(
              saved,
              withConnection(
                {
                  ...(provider ? { provider } : {}),
                  protocol,
                  base_url: baseUrl,
                  model,
                  api_key_ref: 'api_key',
                },
                this.home,
              ),
            );
          });
        });
        this.keySaved = true;
        this.modelAsked.clear();
        // Keep the form's selected source: an online list or the provider presets.
        const probed = this.probed;
        this.probed = undefined;
        this.discoveredModels =
          probed &&
          probed.provider === (provider ?? 'custom') &&
          probed.keyHash ===
            createHash('sha256').update(secret).digest('hex') &&
          probed.protocol === protocol &&
          normalizeBaseUrl(probed.baseUrl, protocol) === baseUrl
            ? [...probed.models]
            : undefined;
        for (const owner of this.runtimes.values()) {
          owner.refreshConnection({
            ...owner.options.settings,
            auth: structuredClone(settings.auth),
            initialized: settings.initialized,
            // withConnection empties it when the endpoint changes: it named the old one's models
            enabled_models: [...settings.enabled_models],
          });
        }
        this.maybeResumePausedTurn(this.runtimes.get(this.selectedSessionId));
        return {};
      }
      case 'probe-connection': {
        // Setup's discovery (src/probe.ts): which kind of API answers at the URL, or its /v1,
        // and what models it lists. Nothing is saved; the key is neither returned nor kept.
        const endpoint = this.endpointOf(p.endpoint);
        const key = this.keyFor(endpoint, p.apiKey);
        if (!key) throw Error('enter the API key for this endpoint');
        const provider = this.providerOf(p.provider, endpoint);
        const found = await connectionModels(
          endpoint,
          key,
          provider,
          undefined,
          runtime.catalog,
        );
        const baseUrl = found.base_url || endpoint;
        this.probed = {
          baseUrl,
          protocol: found.protocol,
          provider: provider ?? 'custom',
          keyHash: createHash('sha256').update(key).digest('hex'),
          models: [...found.models],
        };
        const resultLine =
          found.status === 'preset'
            ? runtime.messages?.('circle.model_availability_unverified')
            : found.status === 'failed' && found.base_url
              ? runtime.messages?.('circle.model_discovery_failed')
              : undefined;
        const resultLineZh =
          found.status === 'preset'
            ? runtime.messages?.zh?.('circle.model_availability_unverified')
            : found.status === 'failed' && found.base_url
              ? runtime.messages?.zh?.('circle.model_discovery_failed')
              : undefined;
        return {
          status: found.status,
          ...(resultLine ? { resultLine } : {}),
          ...(resultLineZh ? { resultLineZh } : {}),
          protocol: found.protocol,
          models: found.models,
          ...(found.named ? { named: found.named } : {}),
          // Another provider than the form asked with: it goes on as this one
          ...(provider === p.provider ? {} : { provider }),
          // The service did not answer: the list from before, and why it is not the newest
          ...(found.kept ? { kept: found.kept } : {}),
          baseUrl,
          inferred: found.inferred,
          summary: connectionSummary(found),
          detail: found.detail,
        };
      }
      case 'chatgpt-sign-in': {
        // The renderer opens the returned address in the system browser; the browser
        // comes back to the loopback callback, or the person pastes where it ended.
        const action = text(p.action, 'action');
        const current = this.chatgptSignIn;
        if (action === 'paste') {
          if (!current) throw Error('no ChatGPT sign-in is waiting');
          const pasted = text(p.url, 'address');
          let url: URL;
          try {
            url = new URL(pasted.trim());
          } catch {
            throw Error('paste the whole address the browser ended on');
          }
          if (url.pathname !== '/auth/callback')
            throw Error('paste the whole address the browser ended on');
          current.paste(url.href);
          return {};
        }
        if (action === 'cancel') {
          current?.abort.abort();
          this.chatgptSignIn = undefined;
          return {};
        }
        if (action === 'wait') {
          if (!current) throw Error('no ChatGPT sign-in is waiting');
          // A command must end well inside the supervisor's limit, and a person may take
          // minutes in the browser: answer `pending` after a while and let the form ask again.
          const limit = Math.min(
            Math.max(Number(p.timeoutMs) || 30_000, 0),
            30_000,
          );
          let timer: ReturnType<typeof setTimeout> | undefined;
          const outcome = await Promise.race([
            current.done.then(
              (value) => ({ value }),
              (error: unknown) => ({ error }),
            ),
            new Promise<'pending'>((resolve) => {
              timer = setTimeout(() => resolve('pending'), limit);
            }),
          ]).finally(() => clearTimeout(timer));
          if (outcome === 'pending') return { pending: true };
          if (this.chatgptSignIn === current) this.chatgptSignIn = undefined;
          if ('error' in outcome) throw outcome.error;
          return outcome.value;
        }
        if (action !== 'start') throw Error('invalid sign-in action');
        current?.abort.abort();
        const abort = new AbortController();
        let paste: (text: string) => void = () => {};
        const pasted = new Promise<string>((resolve) => (paste = resolve));
        let shown: (url: string) => void = () => {};
        const address = new Promise<string>((resolve) => (shown = resolve));
        const base = this.options.chatgptBaseUrl ?? CHATGPT_RESOURCE;
        const done = signInWithChatGPT({
          home: this.home,
          pasted,
          signal: abort.signal,
          progress: ({ url }) => shown(url),
          env: this.options.agentHostFile
            ? {
                ...process.env,
                CIRCLE_AGENT_HOST_FILE: this.options.agentHostFile,
              }
            : process.env,
        }).then(async (account) => {
          // A model list that cannot be read leaves a typed model id.
          const models = await chatgptModels(base, account.access_token!).catch(
            () => [] as string[],
          );
          this.chatgptModelList = models;
          return { email: account.email, models };
        });
        // Settled here too, so a sign-in nobody waits for is not an unhandled rejection.
        done.catch(() => {});
        this.chatgptSignIn = { abort, paste, done };
        const url = await Promise.race([
          address,
          done.then(() => {
            throw Error('ChatGPT sign-in ended before it began');
          }),
        ]);
        return { url };
      }
      case 'chatgpt-connect': {
        if (
          [...this.runtimes.values()].some(
            (owner) =>
              owner.isClosing ||
              owner.busy ||
              owner.jobs.list().some((job) => job.status === 'running'),
          )
        )
          throw Error('finish the current turn before changing connection');
        const model = text(p.model, 'model');
        if (!model.trim()) throw Error('model required');
        if (!activeChatGPTAccount(this.home)?.refresh_token)
          throw Error('sign in with ChatGPT first');
        const base = this.options.chatgptBaseUrl ?? CHATGPT_RESOURCE;
        const settings = withConnectionLock(this.home, () =>
          // No key is written: the plan's tokens are in the account file.
          saveSettingsChange(this.home, (saved) => {
            Object.assign(
              saved,
              withConnection(
                {
                  provider: 'chatgpt',
                  protocol: 'chatgpt',
                  base_url: base,
                  model,
                  api_key_ref: 'api_key',
                },
                this.home,
              ),
            );
          }),
        );
        this.modelAsked.clear();
        // The models listed are the ones this sign-in read from the account.
        this.probed = undefined;
        this.discoveredModels = [...this.chatgptModelList];
        for (const owner of this.runtimes.values()) {
          owner.refreshConnection({
            ...owner.options.settings,
            auth: structuredClone(settings.auth),
            initialized: settings.initialized,
            enabled_models: [...settings.enabled_models],
          });
        }
        this.maybeResumePausedTurn(this.runtimes.get(this.selectedSessionId));
        return {};
      }
      case 'logout': {
        this.keySaved = undefined;
        if (
          [...this.runtimes.values()].some(
            (owner) =>
              owner.isClosing ||
              owner.busy ||
              owner.jobs.list().some((job) => job.status === 'running'),
          )
        )
          throw Error('stop the current turn before signing out');
        // A ChatGPT plan's renewable session is revoked before its tokens are cleared.
        let revoked: boolean | undefined;
        if (loadSettings(this.home).auth.protocol === 'chatgpt')
          ({ revoked } = await signOutOfChatGPT(this.home));
        const settings = withConnectionLock(this.home, () => {
          clearCredentials(this.home);
          return saveSettingsChange(this.home, (saved) => {
            saved.initialized = false;
            saved.auth.base_url = '';
          });
        });
        // OpenCode's kept model lists go with the key
        for (const owner of this.runtimes.values())
          owner.catalog.openCode.forget();
        for (const owner of this.runtimes.values()) {
          owner.refreshConnection({
            ...owner.options.settings,
            auth: structuredClone(settings.auth),
            initialized: settings.initialized,
          });
        }
        this.discoveredModels = undefined;
        this.probed = undefined;
        this.modelAsked.clear();
        this.chatgptModelList = [];
        return revoked === undefined ? {} : { revoked };
      }
      case 'trust': {
        // Both answers are a deliberate click: trusting loads a folder's code,
        // revoking it takes that away again.
        if (typeof p.enabled !== 'boolean')
          throw Error('explicit trust confirmation required');
        const enabled = p.enabled;
        // Home can ask to trust the project in the menu while another session
        // is the one open. The id names that project; otherwise it is the open one.
        const folder =
          p.workspaceId === undefined
            ? runtime.options.workspace
            : this.workspaceById(text(p.workspaceId, 'workspace'));
        await this.saveFolderTrust(folder, enabled);
        return { workspaceId: identity(folder), trusted: enabled };
      }
      case 'save-settings': {
        const data = p.settings as Record<string, unknown>;
        let hubSwitched = false;
        const settings = saveSettingsChange(this.home, (settings) => {
          if (!data || typeof data !== 'object' || Array.isArray(data))
            throw Error('invalid settings');
          if (
            data.workspaceFolder !== undefined ||
            data.oldWorkspaceFolder !== undefined ||
            data.taskFolder !== undefined
          )
            throw Error(
              'the default workspace only changes through the native folder dialog',
            );
          if (data.theme !== undefined) {
            if (!['auto', 'light', 'dark'].includes(String(data.theme)))
              throw Error('invalid theme');
            settings.theme = data.theme as CircleSettings['theme'];
          }
          if (data.hideThinking !== undefined)
            settings.hide_thinking = flag(data.hideThinking);
          if (data.showHookAllow !== undefined)
            settings.show_hook_allow = flag(data.showHookAllow);
          if (data.updateCheck !== undefined)
            settings.update_check = flag(data.updateCheck);
          if (data.attribution !== undefined)
            settings.attribution = {
              ...settings.attribution,
              enabled: flag(data.attribution),
            };
          if (data.defaultModel !== undefined)
            settings.auth.model = text(data.defaultModel, 'model');
          if (data.defaultEffort !== undefined) {
            const value = text(data.defaultEffort, 'effort');
            if (
              ![
                'default',
                'minimal',
                'low',
                'medium',
                'high',
                'xhigh',
                'max',
              ].includes(value)
            )
              throw Error('invalid effort');
            settings.default_thinking = value === 'default' ? '' : value;
          }
          if (data.doubleEscape !== undefined) {
            if (!['tree', 'fork', 'none'].includes(String(data.doubleEscape)))
              throw Error('invalid shortcut');
            settings.double_escape =
              data.doubleEscape as CircleSettings['double_escape'];
          }
          if (data.workflowAgents !== undefined) {
            if (!isWorkflowAgents(data.workflowAgents))
              throw Error('the number of subagents is from 1 to 256');
            settings.workflow_agents = data.workflowAgents;
          }
          for (const [ui, core] of [
            ['enabledModels', 'enabled_models'],
            ['credentialFiles', 'credential_files'],
          ] as const)
            if (data[ui] !== undefined) {
              if (
                !Array.isArray(data[ui]) ||
                !(data[ui] as unknown[]).every(
                  (item) => typeof item === 'string',
                )
              )
                throw Error('invalid settings list');
              settings[core] = data[ui] as string[];
            }
          if (data.variables !== undefined) {
            if (
              !data.variables ||
              typeof data.variables !== 'object' ||
              Array.isArray(data.variables)
            )
              throw Error('invalid variables');
            const variables: Record<string, string> = {};
            for (const [name, value] of Object.entries(data.variables)) {
              if (!VARIABLE_NAME.test(name))
                throw Error(
                  'a variable name is capital letters, digits and _, starting with a letter',
                );
              // One name, one value: %NAME% must not mean two things
              if (secretNames(this.home).includes(name))
                throw Error(`${name} is already a secret`);
              variables[name] = text(value, 'variable value');
            }
            settings.variables = variables;
          }
          if (p.mcp !== undefined) {
            if (!Array.isArray(p.mcp)) throw Error('invalid MCP settings');
            // Written as mcpServers, by name: a row renamed on the page keeps what its entry had besides
            const servers: Record<string, Record<string, unknown>> = {};
            for (const entry of p.mcp) {
              if (!entry || typeof entry !== 'object')
                throw Error('invalid MCP server');
              const row = entry as Record<string, unknown>;
              const transport = text(row.transport, 'transport');
              const type = TYPE_OF_PAGE_TRANSPORT[transport];
              if (!type) throw Error('invalid transport');
              const name = text(row.name, 'server name');
              if (name === '__proto__') throw Error('invalid server name');
              const before =
                mcpServer(settings.mcpServers, name) ??
                (typeof row.id === 'string'
                  ? mcpServer(settings.mcpServers, row.id)
                  : undefined) ??
                {};
              const {
                command: _command,
                args: _args,
                url: _url,
                type: _type,
                enabled: _enabled,
                ...kept
              } = before;
              const command = text(row.command ?? '', 'command');
              const url = text(row.url ?? '', 'url');
              servers[name] = {
                ...kept,
                type,
                ...(type === 'stdio'
                  ? {
                      command,
                      args: parseMcpArguments(text(row.args ?? '', 'args')),
                    }
                  : { url }),
                ...(flag(row.enabled) ? {} : { enabled: false }),
              };
            }
            // The Hub's entry is the Hub page's, which the servers page does not list
            const hub = mcpServer(settings.mcpServers, HUB_SERVER);
            if (hub && !Object.hasOwn(servers, HUB_SERVER))
              servers[HUB_SERVER] = hub;
            settings.mcpServers = servers;
          }
          if (p.extensions !== undefined) {
            if (!Array.isArray(p.extensions)) throw Error('invalid extensions');
            const hubBefore = settings.extensions.hub?.enabled === true;
            for (const row of p.extensions as {
              name: string;
              enabled: boolean;
            }[])
              settings.extensions[text(row.name, 'extension')] = {
                ...settings.extensions[row.name],
                enabled: flag(row.enabled),
              };
            // The Hub extension's switch is its connection's: the MCP entry it keeps goes off and on with it, so a
            // Hub that is off is not connected anywhere (the MCP servers page does not list that entry)
            const hub = settings.extensions.hub?.enabled === true;
            if (hub !== hubBefore) {
              const entry = mcpServer(settings.mcpServers, HUB_SERVER);
              if (entry && (entry.enabled !== false) !== hub) {
                hubSwitched = true;
                settings.mcpServers = {
                  ...settings.mcpServers,
                  [HUB_SERVER]: { ...entry, enabled: hub },
                };
              }
            }
          }
        });
        this.synchronizeSharedSettings(settings);
        // As connecting from the Hub's page does: the runtime reads its settings again and connects or drops the
        // entry. An untrusted workspace loads nothing, and during a turn the reload is refused; until one runs, the
        // Hub's card says a reload is required.
        if (hubSwitched) {
          if (isFolderTrusted(settings, runtime.options.workspace))
            await runtime.reloadIntegrations().catch(() => {});
          await this.reloadOtherRuntimes(runtime);
        }
        if (data.defaultEffort !== undefined)
          this.applySharedEffort(settings.default_thinking);
        if (data.variables !== undefined)
          for (const owner of this.runtimes.values()) {
            owner.options.settings.variables = { ...settings.variables };
            owner.refreshPrompt();
          }
        // The next request in every open conversation says whether to credit Circle.
        if (data.attribution !== undefined)
          for (const owner of this.runtimes.values()) owner.refreshPrompt();
        return {};
      }
      case 'mcp-reload-server': {
        // One server again; the others and the programs started for them stay as they are (#559)
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          throw Error('trust the workspace first');
        await runtime.reloadMcpServer(text(p.name, 'server'));
        return {};
      }
      case 'mcp-reauthorize-server': {
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          throw Error('trust the workspace first');
        await runtime.reauthorizeMcpServer(
          text(p.name, 'server'),
          typeof p.scope === 'string' && p.scope.trim()
            ? text(p.scope, 'scope')
            : undefined,
        );
        return {};
      }
      case 'reload': {
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          throw Error('trust the workspace first');
        await runtime.reloadIntegrations();
        runtime.reloadInstructions();
        if (!this.options.model && isReady(runtime.options.settings)) {
          if (runtime.pausedTurn && runtime.usesGatewayModel)
            runtime.refreshConnection(runtime.options.settings);
          else runtime.setModel(runtime.options.settings.auth.model);
        }
        this.maybeResumePausedTurn(runtime);
        return {};
      }
      case 'resume-paused-turn': {
        if (
          !this.mayStartTurn(runtime) ||
          (!runtime.canResumePausedTurn() &&
            !runtime.canContinueNetworkInterruptedTurn())
        )
          throw Error('no paused turn to resume');
        // A key saved elsewhere meanwhile, as by `/login` in a terminal, is the one to go on with; an endpoint
        // that changed refuses here, with the turn still kept
        if (runtime.usesGatewayModel) {
          const model = runtime.harness.model.model;
          runtime.refreshConnection(runtime.options.settings);
          if (runtime.harness.model.model !== model) runtime.setModel(model);
        }
        if (
          !this.maybeResumePausedTurn(runtime) &&
          !this.maybeContinueNetworkInterruptedTurn(runtime)
        )
          throw Error('no paused turn to resume');
        // The person asked, as with a message: a turn a finished job had started is theirs now
        this.jobWakes.get(runtime)?.personSent();
        return {};
      }
      case 'answer': {
        const id = text(p.id, 'interaction');
        const pending = this.pending.get(id);
        if (
          !pending ||
          pending.signal.aborted ||
          pending.row.revision !== p.revision ||
          pending.row.sessionId !== command.sessionId
        )
          throw Error('stale interaction');
        if (p.cancel === true) {
          if (pending.secret) await cancelRequest(this.home, pending.secret.id);
          this.pending.delete(id);
          this.history.push({
            ...pending.row,
            status: 'recorded',
            decision: 'cancelled',
          });
          pending.resolve(
            pending.row.kind === 'approval' ? 'reject' : 'cancelled',
          );
          return {};
        }
        const answer = text(p.answer, 'answer');
        if (
          pending.row.kind === 'approval' &&
          !pending.row.choices?.includes(answer) &&
          !answer.startsWith('reject: ')
        )
          throw Error('invalid approval decision');
        if (pending.secret)
          await submitAnswer(this.home, pending.secret.id, answer);
        this.pending.delete(id);
        this.history.push({
          ...pending.row,
          status: 'recorded',
          decision: pending.secret ? 'submitted' : answer,
        });
        pending.resolve(pending.secret ? 'submitted' : answer);
        return {};
      }
      case 'compact':
        if (!this.options.model && !isReady(runtime.options.settings))
          throw Error('connect an endpoint before compacting');
        if (runtime.busy) throw Error('a turn is running');
        this.track(runtime.compact(text(p.hint ?? '', 'hint')), runtime, true);
        return {};
      case 'export': {
        const format = p.format ?? 'jsonl';
        if (!['jsonl', 'html', 'md'].includes(String(format)))
          throw Error('choose jsonl, html or md');
        // A foreign view reads committed history without instantiating an executable
        // owner. Its export still requires complete tool call/result pairs.
        if (!this.viewedSessionId) runtime.exportSession();
        const row = this.store.get(this.selectedSessionId)!;
        const messages = this.viewedSessionId
          ? this.store.messages(row.id)
          : runtime.harness.messages;
        this.store.requireBalancedTools(messages);
        const meta = {
          thread_id: row.id,
          title: row.title,
          workspace: row.workspace,
          model: row.model,
        };
        return {
          content:
            format === 'jsonl'
              ? this.viewedSessionId
                ? toSessionBundle(this.store, row.id)
                : runtime.exportSession()
              : format === 'html'
                ? toHtml(messages, meta)
                : toMarkdown(messages, meta),
          name: `${row.id}.${format}`,
        };
      }
      case 'import': {
        const previous = runtime.session.id;
        await runtime.importSession(text(p.content, 'session export'));
        await this.externalFiles?.revokeSession(previous);
        this.externalGrantOwners.delete(previous);
        this.runtimes.reindex(runtime, previous);
        this.workspaceSessions.set(
          runtime.options.workspace,
          runtime.session.id,
        );
        this.resetPlan(runtime);
        return { sessionId: runtime.session.id };
      }
      case 'stop-job': {
        const id = text(p.id, 'job');
        const jobId = id.split(':').at(-1)!;
        const owner = [...this.runtimes.values()].find(
          (owner) =>
            owner.jobs.get(jobId)?.sessionId === command.sessionId &&
            `${command.sessionId}:${jobId}` === id,
        );
        if (!owner) throw Error('job not found in this session');
        // One agent of a workflow's run, by its number there: the others go on. One that has ended meanwhile is as it was
        // asked to be.
        if (p.agent !== undefined) {
          const run = owner
            .workflowRunViews(command.sessionId, false)
            .find((one) => one.job === jobId);
          const agent = run?.agents.find((one) => one.index === p.agent);
          if (!run || !agent)
            throw Error('subagent not found in this workflow');
          owner.stopWorkflowAgent(run.id, agent.index);
          return {};
        }
        this.stoppedJobs.add(id);
        this.publish();
        try {
          await owner.jobs.stop(jobId, 'user');
        } catch (error) {
          this.stoppedJobs.delete(id);
          throw error;
        }
        return {};
      }
      case 'revoke-approval': {
        const id = text(p.ruleId, 'rule');
        const rules = runtime.policy.store.rules(runtime.session.id);
        const index = rules.findIndex(
          (rule) =>
            identity(
              JSON.stringify([
                runtime.session.id,
                rule.tool,
                rule.pattern,
                rule.at,
              ]),
            ) === id,
        );
        if (index < 0) throw Error('rule not found');
        runtime.policy.store.revoke(runtime.session.id, index);
        return {};
      }
      case 'open-workspace': {
        const workspace = realpathSync.native(text(p.path, 'workspace'));
        if (!statSync(workspace).isDirectory())
          throw Error('workspace is not a folder');
        // Home state only. The session is created by begin-session, with the
        // first message, and not before. Choosing the folder in the native dialog
        // is what authorizes its root for later workspace access.
        this.bindWorkspace(workspace);
        this.opened.add(workspace);
        return { workspaceId: identity(workspace) };
      }
      case 'set-default-workspace': {
        // The path comes from the native dialog through the main process, exactly
        // like open-workspace: the renderer never names one.
        const workspace = realpathSync.native(text(p.path, 'workspace'));
        if (!statSync(workspace).isDirectory())
          throw Error('the default workspace must be a folder');
        if (!this.acceptableDefaultFolder(workspace))
          throw Error(
            'the default workspace may not be the Circle data folder, a folder inside it or a folder that holds it',
          );
        saveSettingsChange(this.home, (settings) => {
          // Selecting the built-in scratch folder again resets the default.
          settings.workspace_folder = this.isScratch(workspace)
            ? ''
            : workspace;
        });
        this.defaultFolder = undefined;
        const owner = this.runtime(workspace);
        this.selectRuntime(owner);
        return {
          workspaceId: identity(workspace),
          sessionId: owner.session.id,
        };
      }
      case 'set-task-folder': {
        // The path comes from the native dialog, as the default workspace's does.
        const folder = realpathSync.native(text(p.path, 'workspace'));
        if (!statSync(folder).isDirectory())
          throw Error('the task folder must be a folder');
        const built = this.tasksPath();
        if (folder !== built && !this.acceptableDefaultFolder(folder))
          throw Error(
            'the task folder may not be the Circle data folder, a folder inside it or a folder that holds it',
          );
        saveSettingsChange(this.home, (settings) => {
          // Choosing Circle's own tasks folder again resets the default.
          settings.task_folder = folder === built ? '' : folder;
        });
        return { taskFolder: this.tasksRootFor(loadSettings(this.home)) };
      }
      case 'load-skill': {
        const skill = runtime.skills.find((skill) => skill.name === p.name);
        if (!skill) throw Error('skill not found');
        // A skill that cannot be read is not loaded: nothing of it starts
        const body = loadSkillBody(skill.name, runtime.skills);
        const tools = await runtime.activateSkillHooks(skill.name);
        runtime.applySkillTools(skill, 'person');
        return {
          name: skill.name,
          content: tools ? `${body}\n\n${tools}` : body,
        };
      }
      case 'init':
        return this.execute({
          ...command,
          name: 'prompt',
          payload: { text: readPrompt('commands', 'initialize.md') },
        });
      case 'shell': {
        if (
          !isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        )
          throw Error('trust this workspace first');
        const workspace = this.trustedWorkspace(runtime.options.workspace);
        const shellCommand = text(p.command, 'shell command');
        const quiet = p.quiet === true;
        let onStarted: (() => void) | undefined;
        const started =
          p.returnOnStart === true
            ? new Promise<void>((resolve) => {
                onStarted = resolve;
              })
            : undefined;
        let fullResult:
          Awaited<ReturnType<typeof runtime.userShells.runLine>> | undefined;
        const completion = (await this.ledger())
          .run(
            {
              id: command.id,
              sessionId: runtime.session.id,
              service: 'shell',
              method: 'run',
              paramsHash: createHash('sha256')
                .update(
                  JSON.stringify({
                    workspace,
                    grant: this.workspaceRoots.get(workspace),
                    command: shellCommand,
                    quiet,
                  }),
                )
                .digest('hex'),
            },
            async () => {
              const result = await runtime.userShells.runLine(
                shellCommand,
                quiet,
                onStarted,
              );
              fullResult = result;
              const outputPath =
                result.execution?.outputPath ?? result.job?.outputPath;
              return {
                ...(result.exit_code !== undefined
                  ? { exit_code: result.exit_code }
                  : {}),
                ...(outputPath ? { outputPath } : {}),
                ...(result.job?.virtualPath
                  ? { virtualPath: result.job.virtualPath }
                  : {}),
              };
            },
          )
          .then((stored) => fullResult ?? stored);
        if (!started) return completion;
        // The composer can deliver more input once the foreground shell owns its
        // turn. The ledger still records the outcome, including a late failure.
        await Promise.race([started, completion]);
        this.track(completion, runtime, true);
        return {};
      }
      case 'custom-command': {
        if (
          !isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        )
          throw Error('trust this workspace first');
        const name = text(p.name, 'command name');
        const args = text(p.args ?? '', 'command args');
        let found = this.extensionCommand(runtime, name);
        // GitHub connect/status/configure/cancel/disconnect only touch the
        // native connection backend and a status notice — not the running turn.
        const githubConnectionWhileBusy =
          !!found &&
          name === 'github' &&
          /^(status|connect|configure|cancel|disconnect)(?:\s|$)/.test(
            args.trim() || 'status',
          ) &&
          found.owner.extensions.isTrustedBundledCommand(
            found.command,
            'github',
          );
        if (runtime.busy && !githubConnectionWhileBusy)
          throw Error('a turn is running');
        if (
          !found &&
          isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        ) {
          await runtime.initialize();
          found = this.extensionCommand(runtime, name);
        }
        if (found) {
          const extension = found.command;
          await extension.handler(args, {
            workspace: found.owner.options.workspace,
            toast: (message) => {
              const id = runtime.session.id;
              if (this.runtimes.lifecycle(id) !== 'open') return;
              const rows = this.notices.get(id) ?? [];
              rows.push({
                id: `extension-${randomUUID()}`,
                after: this.store.get(id)?.head ?? null,
                text: message,
                at: new Date().toISOString(),
              });
              this.notices.set(id, rows);
              this.publish();
            },
            append: (content) => {
              const runtimeNotice = githubStatusNotice(
                content,
                name === 'github' &&
                  found.owner.extensions.isTrustedBundledCommand(
                    extension,
                    'github',
                  ),
              );
              if (runtimeNotice) {
                runtime.store.append(runtime.session.id, [
                  {
                    id: randomUUID(),
                    role: 'assistant',
                    content,
                    runtimeNotice,
                  },
                ]);
              } else {
                // Extension append is presentation, just like its terminal
                // notice. Only sendUserMessage may enter the model transcript.
                const id = runtime.session.id;
                if (this.runtimes.lifecycle(id) !== 'open') return;
                const rows = this.notices.get(id) ?? [];
                rows.push({
                  id: `extension-${randomUUID()}`,
                  after: this.store.get(id)?.head ?? null,
                  text: content,
                  at: new Date().toISOString(),
                });
                this.notices.set(id, rows);
                this.publish();
              }
            },
            // An extension's words, but for the arguments the person typed
            sendUserMessage: (prompt) => {
              this.track(
                runtime.harness.run(
                  runtime.jobs.redact(prompt, runtime.session.id, [args]),
                  undefined,
                  undefined,
                  {},
                ),
                runtime,
              );
            },
          });
          return {};
        }
        const custom = discoverCustomCommands(
          runtime.options.workspace,
          this.home,
          this.options.userHome,
        ).find((item) => item.name === name);
        if (!custom) throw Error('custom command not found');
        let prompt = substituteArguments(
          shownTemplate(custom.template, (text) =>
            runtime.jobs.redact(text, runtime.session.id, [args]),
          ),
          args,
        );
        for (const match of [...prompt.matchAll(/!`([^`]+)`/g)].reverse()) {
          const result = await runtime.userShells.run(match[1]!);
          if (result.exit_code !== 0)
            throw Error('command template shell did not complete successfully');
          prompt =
            prompt.slice(0, match.index) +
            result.output.trim() +
            prompt.slice(match.index! + match[0].length);
        }
        return this.execute({
          ...command,
          name: 'prompt',
          payload: { text: prompt, display: `/${name} ${args}`.trim() },
        });
      }
      case 'save-command': {
        if (runtime.busy)
          throw Error('finish the current turn before saving a command');
        const name = text(p.name, 'command name');
        if (
          !/^[a-z][a-z0-9_-]*$/.test(name) ||
          BUILTIN_SLASH.some(
            (item) => item.name === name || item.aliases?.includes(name),
          ) ||
          runtime.extensions.commands().has(name)
        )
          throw Error('invalid or reserved command name');
        const scope = p.scope ?? 'user';
        if (!['project', 'user'].includes(String(scope)))
          throw Error('invalid command scope');
        if (
          scope === 'project' &&
          !isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        )
          throw Error('trust this workspace first');
        const owner =
          scope === 'project' ? runtime.options.workspace : this.home;
        const folder =
          scope === 'project'
            ? join(owner, '.circle', 'commands')
            : join(owner, 'commands');
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const rel = relative(
          realpathSync.native(owner),
          realpathSync.native(folder),
        );
        if (rel.startsWith('..') || isAbsolute(rel))
          throw Error('command folder leaves its owner');
        const path = join(realpathSync.native(folder), name + '.md');
        if (existsSync(path) && realpathSync.native(path) !== path)
          throw Error('linked commands must be edited in their source folder');
        const template = text(p.template, 'template');
        const description = text(p.description ?? '', 'description');
        writeFileSync(
          path,
          `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\nargument-hint: ${JSON.stringify(text(p.arguments ?? '', 'argument hint'))}\n---\n\n${template}\n`,
          { mode: 0o600 },
        );
        return { name, path };
      }
      case 'create-skill': {
        if (runtime.busy)
          throw Error('finish the current turn before adding a skill');
        if (
          !isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        )
          throw Error('trust this workspace first');
        const name = text(p.name, 'skill name');
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
          throw Error('invalid skill name');
        const description = text(p.description ?? '', 'description');
        const body = text(p.body ?? '', 'skill');
        const folder = join(
          runtime.options.workspace,
          '.circle',
          'skills',
          name,
        );
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const skillPath = join(folder, 'SKILL.md');
        if (existsSync(skillPath)) throw Error('skill already exists');
        writeFileSync(
          skillPath,
          `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`,
          { mode: 0o600 },
        );
        await runtime.reloadIntegrations();
        return { name, path: skillPath };
      }
      case 'preview-file-undo':
      case 'restore-turn-files': {
        if (runtime.busy || this.metadata.archivedAt(runtime.session.id))
          throw Error(
            'finish the running turn and restore the session before undoing files',
          );
        const journal = this.fileRewinds.get(runtime);
        if (!journal) throw Error('no text-tool file history for this runtime');
        const signal = new AbortController().signal;
        if (command.name === 'preview-file-undo')
          return journal.preview(text(p.turnId, 'turn'), signal);
        if (runtime.harness.planMode)
          throw Error('leave plan mode before restoring files');
        const receipt = await journal.restore(
          text(p.previewId, 'preview'),
          signal,
        );
        return { restored: true, ...receipt };
      }
      case 'write-file': {
        if (
          !isFolderTrusted(runtime.options.settings, runtime.options.workspace)
        )
          throw Error('trust this workspace first');
        const expected = p.expectedRevision;
        if (expected !== null && typeof expected !== 'string')
          throw Error(
            'expected revision is required; read the file, or use null to create it',
          );
        const path = text(p.path, 'path');
        const target = runtime.sandbox.resolvePath(path);
        const documents = this.services(runtime.options.workspace).documents;
        const file = relative(documents.root, canonicalPath(target))
          .split(sep)
          .join('/');
        const document = await documents.save(
          file,
          text(p.content, 'file'),
          expected,
        );
        return { output: `saved ${file}`, document };
      }
      case 'share':
      case 'unshare': {
        const folder = join(this.home, 'shares');
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const path = join(folder, `${runtime.session.id}.md`);
        if (command.name === 'unshare') {
          if (existsSync(path)) unlinkSync(path);
          return { path };
        }
        const reply = (await this.execute({
          ...command,
          name: 'export',
          payload: { format: 'md' },
        })) as { content: string };
        writeFileSync(path, reply.content, { mode: 0o600 });
        return { path };
      }
      case 'save-secret': {
        const name = text(p.name, 'secret name');
        const previous =
          p.previous === undefined
            ? undefined
            : text(p.previous, 'secret name');
        // A plain variable made secret leaves settings in the same step, so the model is
        // never told its value again
        const replaces =
          p.replaces === undefined
            ? undefined
            : text(p.replaces, 'variable name');
        const settings = loadSettings(this.home);
        if (replaces !== undefined && !(replaces in settings.variables))
          throw Error(`no variable named ${replaces}`);
        const variables = Object.fromEntries(
          Object.entries(settings.variables).filter(
            ([key]) => key !== replaces,
          ),
        );
        if (name in variables) throw Error(`${name} is already a variable`);
        // Renamed without a new value: the saved value moves to the new name
        const value =
          p.value === undefined || p.value === ''
            ? previous && loadSecrets(this.home)[previous]
            : text(p.value, 'value');
        if (!value) throw Error('enter the value');
        saveSecret(this.home, name, value);
        if (previous && previous !== name) removeSecret(this.home, previous);
        if (replaces !== undefined) {
          const saved = saveSettingsChange(this.home, (current) => {
            delete current.variables[replaces];
          });
          for (const owner of this.runtimes.values())
            owner.options.settings.variables = { ...saved.variables };
        }
        this.secretsChanged();
        return {};
      }
      case 'remove-secret':
        if (!removeSecret(this.home, text(p.name, 'secret name')))
          throw Error('no such secret');
        this.secretsChanged();
        return {};
      case 'discover-models': {
        const settings = loadSettings(this.home);
        if (!isReady(settings)) throw Error('connect an endpoint first');
        const found = await availableModels(
          settings.auth,
          await connectionKey(settings, this.home),
          undefined,
          runtime.catalog,
        );
        // An endpoint that does not list its models (an Anthropic-style path without
        // GET /v1/models) is not an error: its model ids are typed instead.
        if (found.status === 'failed')
          return {
            status: 'failed',
            models: [],
            detail: found.detail || 'model discovery failed',
          };
        this.discoveredModels = found.models;
        return {
          status: found.status,
          models: found.models,
          // The service did not answer: the list from before, and why it is not the newest
          detail: found.kept ?? found.detail,
          ...(found.kept ? { kept: true } : {}),
        };
      }
      case 'check-update':
        return {
          available: await availableUpdate(this.home),
          automaticInstall: false,
        };
      case 'dismiss-whats-new':
        dismissWhatsNew(this.home);
        this.whatsNew = undefined;
        return {};
      case 'confirm-version-upgrade':
        if (this.versionRequirement) {
          this.versionRequirement = {
            ...this.versionRequirement,
            status: 'updating',
          };
          this.publish();
        }
        return { versionRequirement: this.versionRequirement };
      case 'dismiss-version-requirement':
        if (this.versionRequirement) {
          this.versionRequirement = {
            ...this.versionRequirement,
            status: 'dismissed',
          };
          this.publish();
        }
        return {};
      case 'link-opened':
        // The window opened this link; one that loads later must not open it again.
        if (this.openRequest?.id === text(p.id, 'link'))
          this.openRequest = undefined;
        return {};
      case 'hub-connect': {
        // The Hub extension: the address a person typed becomes the Hub's MCP entry, and connecting it starts its
        // sign-in, by device code where the Hub offers it.
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          throw Error('trust the workspace first');
        let found: HubDiscoveryInfo;
        try {
          found = await findHubWithDiscovery(
            text(p.address, 'hub address'),
            tlsAwareFetch({ home: this.home }),
          );
        } catch (error) {
          const certificate = untrustedCertificateOf(error);
          if (certificate) {
            throw Object.assign(
              new Error(
                error instanceof Error
                  ? error.message
                  : 'TLS certificate is not trusted',
              ),
              {
                code: 'UNTRUSTED_CERTIFICATE',
                certificate,
              },
            );
          }
          throw error;
        }
        const endpoint = found.endpoint;
        const previous = hubEndpoint(loadSettings(this.home));
        // Another Hub's sign-in is not this one's
        if (previous && previous !== endpoint)
          await revokeAuthorization(this.home, new URL(previous).href);
        // The Hub's entry, and the entries of the components it lists: ordinary servers that sign in as the Hub's
        saveSettingsChange(this.home, (settings) =>
          addHub(settings, endpoint, found.components ?? []),
        );
        // The runtime reads its settings again and connects the entries
        await runtime.reloadIntegrations();
        await this.reloadOtherRuntimes(runtime);
        const requirement = requirementFromDiscovery(
          {
            origin: new URL(endpoint).origin,
            minCircleVersion: found.minCircleVersion,
          },
          runtime.clientVersion,
        );
        if (requirement)
          await runtime.checkClientVersionRequirement(requirement, {
            force: true,
          });
        return {
          endpoint,
          ...(requirement && this.versionRequirement
            ? { versionRequirement: this.versionRequirement }
            : {}),
          ...(found.componentsLeftOut
            ? { componentsLeftOut: found.componentsLeftOut }
            : {}),
        };
      }
      case 'trust-certificate': {
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          throw Error('trust the workspace first');
        const host = normalizeTlsHost(text(p.host, 'certificate host'));
        const fingerprint = text(p.fingerprint, 'certificate fingerprint');
        if (!/^SHA256:[A-Za-z0-9+/=]{16,128}$/.test(fingerprint))
          throw Error('invalid certificate fingerprint');
        const permanent = p.permanent === true;
        const trusted = trustCertificate(
          this.home,
          host,
          fingerprint,
          permanent,
        );
        if (p.reload !== false) {
          if (typeof p.server === 'string' && p.server.trim()) {
            await runtime.reloadMcpServer(text(p.server, 'server'));
          } else {
            await runtime.reloadIntegrations();
            await this.reloadOtherRuntimes(runtime);
          }
        }
        return trusted;
      }
      case 'hub-login': {
        if (
          !isFolderTrusted(loadSettings(this.home), runtime.options.workspace)
        )
          throw Error('trust the workspace first');
        const rawAddress =
          typeof p.address === 'string' ? p.address.trim() : '';
        const previous = hubEndpoint(loadSettings(this.home));
        const targetAddress = rawAddress || previous || '';
        if (!targetAddress) throw Error('type the IP address of your Hub');
        const username = text(p.username, 'user name');
        const password = text(p.password, 'password');
        const outcome = await loginToHub({
          addressOrEndpoint: targetAddress,
          username,
          password,
          fetcher: tlsAwareFetch({ home: this.home }),
        });
        const endpoint = outcome.endpoint;
        const serverKey = new URL(endpoint).href;
        if (previous && previous !== endpoint)
          await revokeAuthorization(this.home, new URL(previous).href);
        // What the Hub lists now: its components follow the sign-in, as when it is connected; unread, they stay as they are
        const listed = await hubComponentsAt(
          endpoint,
          tlsAwareFetch({ home: this.home }),
        );
        const leftOut = listed?.leftOut.length
          ? { componentsLeftOut: listed.leftOut }
          : {};
        if (outcome.kind === 'must_change_password') {
          forgetAuthorization(this.home, serverKey);
          saveSettingsChange(this.home, (settings) =>
            addHub(settings, endpoint, listed?.components),
          );
          if (previous === endpoint) await runtime.reloadMcpServer(HUB_SERVER);
          else await runtime.reloadIntegrations();
          await this.reloadOtherRuntimes(runtime);
          const status = runtime.mcp.status.find(
            (item) => item.name === HUB_SERVER,
          );
          return {
            endpoint,
            mustChangePassword: true,
            message: outcome.message,
            ...(status?.authorize
              ? {
                  signIn: {
                    url: status.authorize,
                    ...(status.code ? { code: status.code } : {}),
                  },
                }
              : {}),
            ...leftOut,
          };
        }
        savePluginLoginTokens(this.home, serverKey, outcome.session);
        saveSettingsChange(this.home, (settings) =>
          addHub(settings, endpoint, listed?.components),
        );
        if (previous === endpoint) await runtime.reloadMcpServer(HUB_SERVER);
        else await runtime.reloadIntegrations();
        await this.reloadOtherRuntimes(runtime);
        return {
          endpoint,
          username: outcome.session.username,
          ...leftOut,
        };
      }
      case 'hub-disconnect': {
        const endpoint = hubEndpoint(loadSettings(this.home));
        const revoked = endpoint
          ? await revokeAuthorization(this.home, new URL(endpoint).href)
          : false;
        saveSettingsChange(this.home, removeHub);
        await runtime.reloadIntegrations();
        await this.reloadOtherRuntimes(runtime);
        return { revoked: revoked === true };
      }
      case 'launch-options':
        throw Error(
          'desktop launch options must be supplied when starting the application; use session controls for model, effort and plan mode',
        );
      case 'close':
        await this.close();
        return {};
    }
  }
  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.closeAll();
    return this.closePromise;
  }
  private async closeAll(): Promise<void> {
    this.persistLocation();
    this.closing = true;
    clearTimeout(this.viewedWatch);
    this.planUsage.stop();
    for (const runtime of this.runtimes.values()) runtime.beginClose();
    for (const runtime of this.taskRuntimes.values()) runtime.beginClose();
    this.publishPending?.();
    this.publishPending = undefined;
    await this.externalFiles?.close();
    this.externalGrantOwners.clear();
    for (const pending of this.pending.values())
      pending.reject(new Error('runtime closed'));
    this.pending.clear();
    this.terminalTabs.close();
    await Promise.all(
      [...this.taskServices.values()].map((service) => service.close()),
    );
    await this.runtimes.close();
    await this.commandLogs.close();
    await Promise.allSettled(this.tasks);
    await Promise.allSettled(this.workspaceEventPending);
    await Promise.all(
      [...this.workspaceServices.values()].map((service) => service.dispose()),
    );
    await this.githubProfile?.dispose();
    await (await this.operationLedger?.catch(() => undefined))?.close();
    this.store.close();
  }
}

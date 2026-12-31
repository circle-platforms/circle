import type { ModelCompletionFailureCode } from '../../../../src/model_completion';
import type { WhatsNewNotice } from '../../../../src/whats_new';

export type Theme = 'auto' | 'light' | 'dark';
export type TextSize = 'small' | 'default' | 'large' | 'larger';
/** The code fonts of the design library (type.codeFonts in its tokens.json), by id. */
export type CodeFont = 'plex' | 'system' | 'jetbrains' | 'geist' | 'source';
export type Effort =
  'default' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type PanelId = string;
export type SessionMode = 'manual' | 'accept-edits' | 'plan' | 'auto';
/** A diff as the core draws it: a summary row, then rows; `@@` rows start a hunk. */
export interface DiffRow {
  text: string;
  tone?: 'added' | 'removed';
}
export interface DiffView {
  summary: string;
  rows: DiffRow[];
}
/** A group of the settings dialog. Each has its own address, `/page/<id>`. */
export type SettingsSectionId =
  | 'appearance'
  | 'behavior'
  | 'shortcuts'
  | 'help'
  | 'about'
  | 'models'
  | 'skills'
  | 'commands'
  | 'mcp'
  | 'extensions'
  | 'tools'
  | 'hooks'
  | 'workspace'
  | 'git'
  | 'approvals'
  | 'files'
  | 'variables'
  | 'network'
  | 'launch'
  | 'sync';
/** `settings` opens the dialog at its first group; every group also has its own page id. */
export type PageId =
  | 'remote-bot'
  | 'sessions'
  | 'knowledge'
  | 'memory'
  | 'workflows'
  | 'settings'
  | SettingsSectionId;
export type DialogId =
  | 'rename'
  | 'delete-session'
  | 'archive-session'
  | 'archive-workspace'
  | 'tree'
  | 'fork'
  | 'session'
  | 'export'
  | 'editor'
  | 'connect'
  | 'trust'
  | 'move-session'
  | 'preview'
  | 'hotkeys'
  | 'exit'
  | 'secret'
  | 'job-stop'
  | 'external-files';
export interface Attachment {
  id: string;
  name: string;
  kind: 'file' | 'image' | 'document' | 'skill' | 'paste';
  content: string;
  mime?: string;
  size?: number;
  truncated?: boolean;
}
export interface ToolCall {
  resultLine?: string;
  resultLineZh?: string;
  id: string;
  name: string;
  input: Record<string, unknown>;
  output: string;
  status:
    | 'running'
    | 'success'
    | 'error'
    | 'waiting'
    | 'unknown'
    | 'cancelled'
    | 'rejected';
  attachments?: Attachment[];
  elapsed?: string;
  filePath?: string;
  before?: string;
  after?: string;
  agentId?: string;
  /** Main-process ledger links to actual child session identities. */
  agentIds?: string[];
  diff?: DiffView;
  /** What a running call last said of its progress, as an MCP server reports it. */
  progress?: string;
}
/**
 * Why a turn got no answer. Three keep their own words on the line, which say more than a headline would: `sign_in`, a
 * ChatGPT sign-in its plan does not take; `spent_limit`, a limit someone set on spending; `refused`, a 403 that is not
 * about the key, or any refusal of OpenCode, which the core puts in words. `network` is any way to the endpoint that failed and has no name of its own here.
 */
export type FailureCause =
  | import('../../../../src/model_pause').ModelPauseReason
  | 'sign_in'
  | 'spent_limit'
  | 'refused'
  | 'dns'
  | 'proxy'
  | 'timeout'
  | 'tls'
  | 'network';
export interface Message {
  resultLine?: string;
  resultLineZh?: string;
  /** An update while the model works (`commentary`), or its answer (`final_answer`). */
  phase?: 'commentary' | 'final_answer';
  id: string;
  parentId: string | null;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  text: string;
  at: string;
  thinking?: string;
  /** Seconds the model spent thinking, kept with the reply. */
  thinkingSeconds?: number;
  tool?: ToolCall;
  /** Host-projected human execution, distinct from a model tool call. */
  shell?: {
    id?: string;
    sourceSessionId: string;
    command: string;
    output: string;
    status: 'running' | 'done' | 'error' | 'stopped' | 'background';
    exitCode?: number;
    quiet?: boolean;
    interactive: boolean;
  };
  label?: string;
  attachments?: Attachment[];
  automationNotice?: import('../../../../src/session_automation_text').AutomationNotice;
  runtimeNotice?: import('../../../../src/runtime_notice').GitHubRuntimeNotice;
  /** A runtime notice, separate from user/model text, for interface translation. */
  planCompleted?: number;
  /** A deterministic hook notice. The reason is the hook's own words. */
  hookNotice?: import('../../../../src/hooks.js').HookNotice;
  /** A core completion diagnostic; arbitrary model/provider text stays untranslated. */
  completionFailure?: ModelCompletionFailureCode;
  /** Why the endpoint did not answer a turn: what the failure line says and offers goes by it. */
  failureCause?: FailureCause;
  compaction?: import('../../../../src/compaction').CompactionSnapshot;
  /** The user stopped this reply, or a crash saved no reply. */
  interrupted?: boolean;
  usage?: {
    input: number;
    output: number;
    unreported?: boolean;
    /** Absent when the connection shows no cost (a ChatGPT plan). */
    cost?: number | null;
    elapsed: string;
    /** A stopped turn's price is an estimate. The dollar figure then ends with `~`. */
    estimated?: boolean;
  };
}
/** A command the window asked for and did not get, shown where it was asked. */
export interface ActionFailure {
  /** What Circle said about it, in the interface language where it can be. */
  message: string;
  /** `timeout`: the runtime kept the command and never answered it. */
  kind: 'timeout' | 'failed';
  at: string;
  /** Structured desktop error number assigned at the throw site, when present. */
  number?: number;
  /** Structured desktop error level assigned at the throw site, when present. */
  level?: import('../../../desktop/src/desktop-error').DesktopErrorLevel;
  /** What the runtime said, in its own words, for the details and for copying. */
  detail?: string;
  /**
   * How to ask again, when asking again is safe: a slash command that failed is
   * replayed by name. One that timed out may still run, and is not replayed.
   */
  retry?: { kind: 'command'; name: string; args: string };
}
export interface Todo {
  id: string;
  text: string;
  status: 'pending' | 'running' | 'completed';
}
/** The conversation's goal while it is active or paused, as its card and its row show it. */
export interface GoalState {
  id: string;
  objective: string;
  /** The objective in a few words; '' until they come. */
  title: string;
  status: 'active' | 'paused';
  /** Why it is paused, in the runtime's words. */
  pause?: Pick<
    import('../../../../src/session_goal').GoalPause,
    'by' | 'reason'
  >;
  budget?: number;
  /** Resuming is refused until the budget is raised. */
  outOfBudget?: true;
  /** While it is active and between its turns: the background jobs it waits for, and its next look at them. */
  waits?: import('../../../../src/session_goal').GoalWait;
  /** While it is active: the time its clock counts from, which moves on with each pause. */
  since?: number;
  /** How long it has been active: all of it while it is paused, and what is saved of it while it is active. */
  ms?: number;
}
/** A loop at work in the open conversation, and when it runs next: not in the future while it runs or waits for the turn to end. */
export interface LoopState {
  id: string;
  prompt: string;
  next: number;
}
export interface Session {
  /** Controlled text-tool receipts available in the current native runtime only. */
  fileUndoTurns?: string[];
  id: string;
  /** Desktop-only organization; the core transcript and project files stay intact. */
  archivedAt?: string;
  lifecycle?: 'open' | 'deleting';
  /** Why the last deletion failed. The session stays in deletion, with its history, until
   * deleting it again succeeds. */
  deletionFailed?: string;
  /** Another process owns execution of this conversation. */
  occupied?: boolean;
  /** Owned native processes, terminal tabs or tasks still prevent archiving. */
  nativeResourcesActive?: boolean;
  /** It has started tasks or is a copy of one that has: conversations of tasks can go with it. */
  usedTasks?: boolean;
  /** The last renderer action failure, kept with its source session for this window. */
  actionError?: string;
  /** The same failure as a card the person can act on. */
  actionFailure?: ActionFailure;
  /** Renderer-only state; never changes the core conversation or execution. */
  presentation?: {
    scroll?: {
      top: number;
      follow: boolean;
      anchor?: { messageId: string; offset: number };
    };
    disclosures?: Record<string, { open: boolean; defaultOpen: boolean }>;
  };
  title: string;
  /** Project for conversation grouping. */
  workspaceId: string;
  /** Execution checkout for workspace resources and events. */
  executionWorkspaceId?: string;
  executionWorkspaceTrusted?: boolean;
  executionPath?: string;
  /** Why the folder it works in cannot be worked in now. */
  folderProblem?: WorkspaceFolderState;
  executionBranch?: string;
  model: string;
  effort: Effort;
  draft: string;
  messages: Message[];
  leafId: string | null;
  branchIds?: string[];
  hiddenIds: string[];
  undoStack: string[][];
  attachments: Attachment[];
  queue: {
    id: string;
    text: string;
    display?: string;
    editText?: string;
    kind: 'steering' | 'follow-up';
  }[];
  queueVersion?: number;
  state: 'idle' | 'waiting' | 'paused';
  controlWaiting?: boolean;
  readOnly: boolean;
  auto: boolean;
  mode?: SessionMode;
  /** The footer, as the terminal's: whole-session usage and the last answer's context. */
  meters?: {
    input: number;
    output: number;
    cacheRead: number;
    /** `N/A` when cache was not reported, otherwise a percent such as `63.7%`. */
    cache?: string;
    /** A turn is in flight and the endpoint has not reported input yet. */
    inputUnknown?: boolean;
    /** Empty when the connection shows no cost (a ChatGPT plan). */
    cost: string;
    contextInput: number | null;
    contextEstimated?: boolean;
    contextWindow: number | null;
  };
  /** The running turn: its busy word, start, tokens written, and a retry in progress. */
  compaction?: import('../../../../src/compaction').CompactionSnapshot;
  turn?: {
    verb: string;
    startedAt: number;
    waited: number;
    tokens: number;
    retry?: string;
    localToolsSyncing?: string[];
  };
  /** The failure line (its message id) the conversation stopped at, and whether its turn can go on from there. None once
   * something was said or a turn ran. */
  stopped?: { failure: string; resumable: boolean };
  /** Files this session changed while the app ran, each against its first version. */
  changes?: {
    path: string;
    kind: 'added' | 'modified' | 'deleted';
    diff: DiffView;
    at: string;
  }[];
  showThinking: boolean;
  expandTools: boolean;
  todos: Todo[];
  /** Plan mode's plan, as Circle last wrote it: the file Circle writes and its text. */
  plan?: { file: string; text: string; updatedAt: string };
  /** Of the conversation on screen only: nothing shows another one's goal and loops. */
  goal?: GoalState;
  /** Set when a saved `session_goals` row exists for this conversation but cannot be read. */
  goalUnreadable?: string;
  loops?: LoopState[];
  pinned: boolean;
  shared: boolean;
  updatedAt: string;
}
/** A folder that is gone, is a file now, is closed to this user, or whose path leads to another one. */
export type WorkspaceFolderState =
  'missing' | 'not-a-folder' | 'unreadable' | 'elsewhere';
export interface Workspace {
  id: string;
  name: string;
  path: string;
  folderProblem?: WorkspaceFolderState;
  branch: string;
  trusted: boolean;
  origin?: 'native' | 'preview';
  /**
   * `project` is a folder the person can pick, including the default circle
   * workspace. `scratch` is work that is not in any project: a task's own folder
   * under the task root, or the shared unscoped folder before it.
   */
  kind?: 'project' | 'scratch';
  /** One task's own folder under the task folder, grouped under no project. */
  task?: boolean;
  instructions: { name: string; content: string; path?: string }[];
}
export interface WorkspaceFile {
  id: string;
  workspaceId: string;
  path: string;
  content: string;
  original?: string;
  draft?: string;
  status?: 'modified' | 'added';
  language: string;
  nativeGrant?: { workspaceId: string; fileId: string };
  truncated?: boolean;
  source?: string;
}
export interface AgentRecord {
  id: string;
  sessionId: string;
  name: string;
  description: string;
  /** What it is in a workflow's run, when a run started it. */
  workflow?: AgentWorkflow;
  activity?: string;
  status: 'running' | 'completed' | 'waiting' | 'unknown';
  model: string;
  tokens: number;
  messages: Message[];
  /** Resource access remains owned by this actual child session, not its parent. */
  workspaceId?: string;
  resourceSessionId?: string;
  readOnly?: boolean;
  task?: {
    role?: 'worker' | 'reviewer';
    id: string;
    attempt: number;
    state:
      | 'queued'
      | 'preparing'
      | 'running'
      | 'waiting'
      | 'cancelling'
      | 'succeeded'
      | 'failed'
      | 'blocked'
      | 'cancelled'
      | 'interrupted'
      | 'needs_review';
    access: 'write' | 'readonly';
    baseline: string;
    /** The actual runtime execution, distinct from overall acceptance state. */
    runtimeState?: NonNullable<AgentRecord['task']>['state'];
    /** History is visible, but an old in-flight process has not been reconciled. */
    recovery?: 'needs_reconciliation';
  };
}
export interface Job {
  id: string;
  sessionId: string;
  kind: 'command' | 'agent' | 'watch';
  /** What the job does, in the model's words, or else its command. */
  title: string;
  /** Optional Chinese indexed workflow log line for `zh-CN` desktop UI. */
  titleZh?: string;
  /** The command a background command runs, after secret redaction. */
  command?: string;
  state:
    | 'running'
    | 'waiting'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'stopping'
    | 'interrupted';
  elapsed: string;
  /** While it runs, when it started, in milliseconds: the window counts its time from there. */
  since?: number;
  /** When it ended, in milliseconds. */
  endedAt?: number;
  output: string;
  outputPath: string;
  stopRequested: boolean;
  agentId?: string;
  /** The terminal a background command runs in. It has no tab: the job's row stands for it. */
  terminal?: { id: string; epoch: string };
  /** The call that started it, by which its terminal opens. */
  toolCallId?: string;
  /** The workflow run the job is, by the run's id: where it stands is in `workflows`. */
  workflow?: string;
}
/** A workflow's agent as its run knows it: the run and phase it belongs to, and the name the script gave it. */
export interface AgentWorkflow {
  /** The run's id, by which `workflows` has it while the run has a job. */
  run: string;
  /** The workflow's name. */
  name: string;
  phase: string;
  label: string;
  /** Its place in the order the run started its agents. */
  index: number;
  /** Which send of its label it is, from 1, when its phase started more than one agent under that label. */
  place?: number;
  /** Which of its attempts this record is: from 2 once it started over after a stall. */
  attempt: number;
}
/** An agent of a workflow run, as a row of its phase. */
export interface WorkflowAgentRow {
  /** Its place in the order the run started its agents. */
  index: number;
  label: string;
  phase: string;
  /** Which send of its label in its phase it is, from 1, when there was more than one: the flow sent the work again. */
  place?: number;
  state: 'queued' | 'running' | 'done' | 'failed' | 'cached' | 'stopped';
  /** From 2 once it started over after a stall. */
  attempt: number;
  tokens: number;
  /** How long it has taken, or took. */
  elapsed?: string;
  /** While it runs, when it started, in milliseconds, as a job's. */
  since?: number;
  /** When it ended, in milliseconds. */
  endedAt?: number;
  /** What ended it. */
  error?: string;
  /** The start of what it returned. */
  result?: string;
  /** The subagent that is its conversation, when it has one. */
  agentId?: string;
}
/** A phase of a workflow run: how many agents it will run, and how those it has stand. */
export interface WorkflowPhaseRow {
  title: string;
  total: number;
  running: number;
  waiting: number;
  done: number;
  failed: number;
  /** Those that were stopped, by the person or by the run as it ended without them; they are not among the failed. */
  stopped: number;
}
/** A workflow run that has a background job: where it stands, phase by phase. */
export interface WorkflowRunRecord {
  logLine?: string;
  logLineZh?: string;
  id: string;
  sessionId: string;
  /** Its job, by the job's id in `jobs`. */
  jobId: string;
  name: string;
  status: 'running' | 'done' | 'failed' | 'stopped';
  /** The phase it is in. */
  phase: string;
  /** The agents done, of those it will run as far as its script said. */
  done: number;
  total: number;
  phases: WorkflowPhaseRow[];
  agents: WorkflowAgentRow[];
}
export interface Interaction {
  callId?: string;
  input?: Record<string, unknown>;
  origin?: { jobId?: string; name?: string; agent?: string };
  id: string;
  sessionId: string;
  /** `hooks` is a hooks file's approval card, recorded in conversations from before hooks ran on folder trust. */
  kind: 'approval' | 'question' | 'secret' | 'plan-exit' | 'hooks';
  title: string;
  tool?: string;
  target?: string;
  command?: string;
  before?: string;
  after?: string;
  diff?: DiffView;
  /** The words an 'allow command prefix' answer would allow, for a command. */
  prefix?: string;
  /** Why the core asks, in its words. */
  reason?: string;
  /** A hook asked for this approval. The reason is the hook's own words. */
  hookReason?: string;
  choices?: string[];
  multiple?: boolean;
  status: 'pending' | 'recorded';
  decision?: string;
  revision: number;
}
export interface ApprovalRule {
  id: string;
  sessionId: string;
  description: string;
  kind: 'command' | 'prefix' | 'tool';
}
export interface Model {
  id: string;
  /** What the service's own list calls it, where it has a name for it. */
  name?: string;
  /** What to know of it before choosing it, as the core words it (`openCodeNote`). */
  note?: string;
  /** It trains on what it is sent: only a person's choice brings it into the cycling. */
  training?: boolean;
  effortLevels?: Exclude<Effort, 'default'>[];
  provider: string;
  contextWindow: number | null;
  inputPrice: number | null;
  outputPrice: number | null;
  vision: boolean;
}
export interface Skill {
  id: string;
  name: string;
  description: string;
  path: string;
  /** bundled: ships with Circle; a project or user skill of the same name replaces it. */
  scope: 'project' | 'user' | 'bundled';
  content: string;
  allowedTools?: string[];
  disallowedTools?: string[];
  toolProblems?: string[];
}
export interface PromptCommand {
  name: string;
  description: string;
  arguments: string;
  scope: 'project' | 'user' | 'extension';
  template: string;
}
export interface CertificateChallenge {
  url: string;
  host: string;
  fingerprint: string;
  fingerprint256: string;
  subject: string;
  issuer: string;
  validTo: string;
  privateHost: boolean;
  reason: string;
}

export interface McpServer {
  id: string;
  name: string;
  transport: 'stdio' | 'sse' | 'streamable_http' | 'websocket';
  command: string;
  args: string;
  url: string;
  enabled: boolean;
  hasAuthorizationHeader?: boolean;
  settingsPath?: string;
  mcpConnected?: boolean;
  status:
    | 'sample'
    | 'not connected'
    | 'connected'
    | 'error'
    | 'reload required'
    | 're-authorization required'
    | 'login required';
  tools: { name: string; description: string; schema: unknown }[];
  error?: string;
  /** A sign-in under way: its page, and the code to type there when it is a device sign-in. */
  signIn?: { url: string; code?: string };
  /** TLS certificate waiting for confirmation on an internal or unverified HTTPS server. */
  certificate?: CertificateChallenge;
  /** When plugin account sign-in expired (HTTP 401): remembered user name for password-only re-login. */
  loginRequired?: { username: string };
}
export interface RuntimeExtension {
  id: string;
  name: string;
  version: string;
  scope: 'project' | 'user' | 'bundled';
  enabled: boolean;
  /** The line it set with api.setStatus, shown above the sidebar footer. */
  status?: { text: string; lamp: 'running' | 'ok' | 'error' | 'wait' | 'none' };
  /** What it published with api.setView, for a UI plugin paired with it. */
  view?: unknown;
  tools: string[];
  commands: string[];
  /** Slash commands named in extension.json, including while the extension is off. */
  declaredCommands?: string[];
  events: string[];
  error?: string;
}
export interface PendingRequest {
  id: string;
  kind: string;
  sessionId: string;
  payload: Record<string, unknown>;
  at: string;
  status: 'not sent';
}
export interface Settings {
  theme: Theme;
  hideThinking: boolean;
  showHookAllow?: boolean;
  defaultModel: string;
  defaultEffort: Effort;
  enabledModels: string[];
  doubleEscape: 'tree' | 'fork' | 'none';
  /** How many subagents of one workflow run work at once. */
  workflowAgents: number;
  /** An environment variable says how many, and a saved number does nothing. */
  workflowAgentsFixed?: boolean;
  endpoint: string;
  /** The provider the connection was made with; absent for one that was typed. */
  provider?: string;
  protocol: import('../../../../src/protocols').Protocol;
  credentialFiles: string[];
  /** Values the model may use by name, as `settings.json` keeps them. */
  variables: Record<string, string>;
  /** Names of the saved secrets, used as %NAME%: never a value. */
  secrets: string[];
  updateCheck: boolean;
  /** Commits and pull requests Circle makes credit Circle (`attribution.enabled`). */
  attribution: boolean;
  /**
   * The folder new sessions start in when no other folder was opened: the
   * configured default workspace, or the built-in scratch folder. It only
   * changes through the native folder dialog, never through save-settings.
   */
  workspaceFolder: string;
  /** Where a task with no project gets a folder of its own. */
  taskFolder?: string;
  /**
   * The built-in scratch folder's path while a different default workspace is
   * configured and the scratch folder still holds files: changing the default
   * does not move anything, so the settings page names the folder to delete.
   */
  oldWorkspaceFolder?: string;
  textSize: TextSize;
  codeFont: CodeFont;
  keybindings: Record<string, string | string[]>;
  /** Hooks the connected runtime would run. Empty when none are configured. */
  hooks?: HookSetting[];
  /** The project has hooks and the folder is not trusted, so they do not run. */
  hooksUntrusted?: boolean;
  /** `disableAllHooks` is set. */
  hooksDisabled?: boolean;
}
export interface HookSetting {
  source: 'user' | 'project' | 'local' | 'pack' | 'skill';
  event: string;
  name: string;
  command: string;
  /** As written; empty matches everything. */
  matcher: string;
  /** The hook's `if`, a rule its call must match. */
  condition?: string;
  /** The pack or skill that ships this hook. A skill's hook runs only after that skill is loaded. */
  pack?: string;
  skill?: string;
  /** PostToolUse: the hook also gets a screenshot of the browser's page. */
  screenshot?: boolean;
  /** The action does not go ahead when the hook fails. */
  blocksOnFailure?: boolean;
  /** False for a skill hook this session has not loaded. Omitted means running. */
  active?: boolean;
}
/** A memory document the runtime gave the model in this session, and how much of it. */
export interface SessionMemoryDocument {
  scope: 'team' | 'personal';
  title: string;
  /** Partly: the context was cut before this document ended. */
  state: 'loaded' | 'partial';
}
export interface WorkbenchSnapshot {
  knowledgeSync?: import('../../../../src/knowledge/desktop-contract').KnowledgeSyncView;
  /** Memory loaded for the session's model; omitted when none has loaded. */
  sessionMemory?: SessionMemoryDocument[];
  tools?: {
    name: string;
    description: string;
    kind: string;
    detail: string;
    schema: unknown;
  }[];
  runtime?: {
    network?: import('../../../../src/net').NetworkStatus;
    connected: boolean;
    noticeLines?: Record<string, string | undefined>;
    noticeLinesZh?: Record<string, string | undefined>;
    configured: boolean;
    /** Whether a key is saved; the key itself never reaches the window. */
    hasKey?: boolean;
    error?: string;
    /** Set by the desktop application after the runtime process ended unexpectedly. */
    stopped?: {
      /** `stalled`: Circle ended it because its file operations stopped being carried out. */
      reason: 'out-of-memory' | 'crashed' | 'exited' | 'stalled';
      /** The exit code as reported, such as `4294930435 (0xFFFF7003)`. */
      code: string;
      /** An automatic or requested restart is under way. */
      restarting: boolean;
      at: string;
    };
    processId?: number;
    observedAt?: string;
    coreVersion?: string;
    /** A command the runtime has held unanswered for seconds: what it holds, and how long. */
    waiting?: { command: string; sessionId?: string; waitedMs: number };
  };
  version: 1;
  activeSessionId: string;
  previousSessionId: string | null;
  workspaces: Workspace[];
  sessions: Session[];
  files: WorkspaceFile[];
  fileListings?: Record<
    string,
    { loaded: number; complete: boolean; truncated: boolean; error?: string }
  >;
  agents: AgentRecord[];
  jobs: Job[];
  /** The workflow runs that have a job; absent while there is none. */
  workflows?: WorkflowRunRecord[];
  interactions: Interaction[];
  approvalRules: ApprovalRule[];
  models: Model[];
  modelsListed?: boolean;
  /** How much of the connection's plan is used; absent until it was asked for (`plan-usage`). */
  planUsage?: import('../../../../src/plan_usage').PlanUsageView;
  skills: Skill[];
  commands: PromptCommand[];
  mcp: McpServer[];
  extensions: RuntimeExtension[];
  requests: PendingRequest[];
  settings: Settings;
  uiPlugins: string[];
  /** The last link an extension asked to open; the window opens each id once. */
  openUrl?: { id: string; url: string; sessionId: string };
  /**
   * The one-time upgrade notice, in both languages. Present only until it is
   * dismissed, and only drawn on the new-session home page.
   */
  whatsNew?: WhatsNewNotice;
  /** Minimum Circle client version required by connected Hub discovery or a task pack. */
  versionRequirement?: VersionRequirementView;
  /** A turn, a goal, a loop or a background job is at work in one of the conversations: a restart would cut it. */
  working?: true;
  /** The conversations, on screen or not, whose goal is at work: a runtime that is started again after a crash goes on with them. */
  goalsAtWork?: string[];
  /** The conversations, on screen or not, that have a loop. */
  loopsAtWork?: string[];
}
export interface VersionRequirementView {
  currentVersion: string;
  requiredVersion: string;
  source: 'hub-discovery' | 'task-pack';
  sourceName: string;
  mode: SessionMode;
  status: 'pending' | 'updating' | 'dismissed';
}
export interface CommandResult {
  openQueue?: boolean;
  automationNotice?: Message['automationNotice'];
  openSession?: boolean;
  /** Ctrl+N / new session: the empty conversation should take the keyboard. */
  focusComposer?: boolean;
  notice?: string;
  page?: PageId;
  dialog?: DialogId;
  panel?: PanelId;
  selection?: string;
  effect?: 'copy' | 'import' | 'download';
}
/** Local fields only: this API cannot edit history, permissions or execution. */
export type SessionViewPatch = Partial<
  Pick<
    Session,
    | 'draft'
    | 'attachments'
    | 'hiddenIds'
    | 'undoStack'
    | 'showThinking'
    | 'expandTools'
    | 'pinned'
    | 'shared'
    | 'presentation'
  >
>;
/** The first message from the home composer. No session exists until this runs. */
export interface BeginConversation {
  /** A known project. Omit it, or pass null, to work without a project. */
  workspaceId?: string | null;
  checkoutId?: string;
  /** The branch shown for the chosen existing worktree. */
  expectedTargetBranch?: string;
  /** Start the conversation in a new worktree based on this local branch. */
  worktreeBase?: string;
  text: string;
  /** Choices from the home composer, applied to the session this message starts. */
  model?: string;
  effort?: Effort;
  mode?: SessionMode;
  /** Files chosen on the home composer, folded the same way as a session send. */
  attachments?: Attachment[];
}
export type BeginResult =
  { sessionId: string; commandResult?: CommandResult } | { dialog: 'trust' };
export interface RuntimePort {
  readonly mode: 'preview' | 'live';
  /** Changes when a reset replaces renderer session identities, even if IDs recur. */
  readonly presentationEpoch?: number;
  getSnapshot: () => WorkbenchSnapshot;
  subscribe: (listener: () => void) => () => void;
  change: (update: (draft: WorkbenchSnapshot) => void) => void;
  updateSessionView: (sessionId: string, patch: SessionViewPatch) => boolean;
  /**
   * Record a command's one-line answer in the conversation that asked for it, and
   * keep it there: a toast the person missed must not leave the answer nowhere.
   */
  appendNotice: (
    sessionId: string,
    text: string,
    automationNotice?: Message['automationNotice'],
  ) => void;
  send: (
    kind?: 'steering' | 'follow-up' | 'now',
  ) => CommandResult | Promise<CommandResult>;
  command: (
    name: string,
    args?: string,
    sessionId?: string,
    /** For `goal`: the goal it is meant for. It is refused when that is another one by then, or has another text or budget. */
    goal?: Pick<GoalState, 'id' | 'objective' | 'budget'>,
  ) => CommandResult | Promise<CommandResult>;
  request: (
    kind: string,
    payload?: Record<string, unknown>,
    sessionId?: string,
  ) => string | Promise<unknown>;
  /**
   * Load a skill into the open conversation and send a message that asks for it, as one
   * step; the person's own draft and attachments are left alone. `display` is what the
   * transcript shows as the person's message.
   */
  runSkill?: (input: {
    name: string;
    text: string;
    display: string;
  }) => Promise<void>;
  /** Drop a session error the page is already showing, so it is not also a toast. */
  dismissActionError?: (sessionId?: string) => void;
  /** Ask again the message or command the failure card says failed. */
  retryActionFailure?: (sessionId?: string) => void | Promise<void>;
  /** Start the desktop runtime again after it stopped. */
  restartRuntime?: () => Promise<void>;
  /**
   * Another window of the application wrote `key` to the storage this one read at start
   * (any key, when null), such as the main window's text size: a window that only reads
   * that storage, as a mode's window of its own does, takes the change in.
   */
  storageChanged?: (key: string | null) => void;
  newSession: (workspaceId?: string) => string | Promise<string>;
  beginConversation: (
    input: BeginConversation,
  ) => BeginResult | Promise<BeginResult>;
  selectSession: (id: string) => void | Promise<void>;
  deleteSession: (id: string, confirmed?: boolean) => void | Promise<void>;
  branch: (messageId: string, kind: 'tree' | 'fork') => void | Promise<void>;
  answer: (
    id: string,
    revision: number,
    answer: string,
  ) => void | Promise<void>;
  reset: () => void;
}

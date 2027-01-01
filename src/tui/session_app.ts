import {
  automationText,
  goalWent,
  type AutomationNotice,
} from '../session_automation_text.js';
import { connectionKey } from '../chatgpt_plan.js';
import { QuestionCard } from '../ink/components/question_card.js';
import { flushTerminalWrite, settleTerminalInput } from './terminal_write.js';
import { circleNotice, expiredSignIn } from '../message_index.js';
import { completionFailure } from '../model_completion.js';
import { ApprovalCard } from '../ink/components/approval_card.js';
import { SecretCard } from '../ink/components/secret_card.js';
import type { Card } from '../ink/components/dialog_card.js';
import { approvalRequest } from './approval_preview.js';
import type { Question } from '../questions.js';
import {
  submitAnswer,
  cancelRequest,
  listPending,
  secretDestination,
  type SecretRequest,
} from '../secret_prompt.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { openInBrowser } from '../open_url.js';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import {
  AgentRuntime,
  type InteractionContext,
  type RuntimeOptions,
} from '../runtime.js';
import { SessionRuntimeManager } from '../session_manager.js';
import { fromJsonl } from '../session_export.js';
import { sessionOccupied, SessionOccupiedError } from '../session_lock.js';
import {
  friendlyModelError,
  modelErrorFolded,
  runErrorCodes,
} from '../model_error.js';
import { isGoalPrompt } from '../session_goal.js';
import { goalClock } from './automation_line.js';
import { agentName, agentTitle } from './strip_rows.js';
import type { CircleSettings } from '../settings.js';
import {
  applyProjectSettings,
  loadSettings,
  saveCredentials,
  saveSettingsChange,
  trustFolder,
  isFolderTrusted,
  isReady,
  withConnectionLock,
} from '../settings.js';
import {
  availableModels,
  keptModels,
  modelRow,
  type ConnectionModels,
} from '../connection_models.js';
import { NotListedError, openCodeNote } from '../opencode.js';
import {
  planUsageLine,
  PlanUsageReader,
  type PlanUsageView,
} from '../plan_usage.js';
import { PROVIDER_PRESETS } from '../providers.js';
import { SetupCard, SetupFlow } from './setup_flow.js';
import {
  formatCertificatePrompt,
  tlsAwareFetch,
  trustCertificate,
  type UntrustedCertificateChallenge,
} from '../tls_trust.js';
import { InputParser, type InputEvent } from '../ink/parse_keypress.js';
import { ThemeWatch } from '../ink/theme_watch.js';
import { lampPhase, palette } from '../ink/theme.js';
import {
  Picker,
  type PickerItem,
  type PickerOptions,
} from '../ink/components/picker.js';
import { logoCellsFor, welcomeRows } from '../ink/components/welcome.js';
import type { WhatsNewNotice } from '../whats_new.js';
import { dismissWhatsNew, pendingWhatsNew } from '../whats_new_state.js';
import { whatsNewRows } from './whats_new_rows.js';
import { renderScreen, type ScreenCursor, type ScreenState } from './render.js';
import { InputHistory } from './input_history.js';
import { Composer, followCursor } from './composer.js';
import { TranscriptFind } from './transcript_find.js';
import { InteractionQueue, ParkedDraft } from './interaction_queue.js';
import {
  CompactionProgress,
  compactionDone,
  compactionNotice,
  type CompactionEvent,
} from '../compaction.js';
import { formatCosts } from '../pricing.js';
import { printable } from '../ink/components/dialog_card.js';
import type { WorkflowRunView } from '../workflows.js';
import { SubagentNavigation, type SubagentView } from './subagents.js';
import {
  WORKFLOW_FILTERS,
  workflowListing,
  workflowPageState,
  type WorkflowAction,
  type WorkflowHit,
  type WorkflowPageState,
} from './workflow_page.js';
import { stepName } from '../workflow_step.js';
import { TurnStatus } from './turn_status.js';
import { PlanCompletionTracker, planVisible } from '../plan_state.js';
import {
  stepAgentActivity,
  type AgentActivityState,
} from '../session_activity.js';
import { networkIsPlain, networkSummary } from '../net.js';
import { terminalText } from '../ink/components/markdown_renderer.js';
import { WelcomeState } from './welcome_state.js';
import { windowTitle } from './status_rows.js';
import {
  runInBackground,
  TerminalStatus,
  type TerminalState,
} from './terminal_status.js';
import { loadRemap } from '../keybindings.js';
import { emptyUsage, type ToolCall } from '../types.js';
import { FRAME_BEAT_MS } from '../ink/components/loop_frame.js';
import { ScreenRenderer } from '../ink/screen.js';
import { Clipboard } from '../ink/clipboard.js';
import { hasSelection } from '../ink/selection.js';
import { MouseSelection } from './mouse_selection.js';
import { type ApprovalDecision, type QueuedMessage } from '../harness.js';
import {
  BUILTIN_SLASH,
  closeMatch,
  commandWord,
  knownSlashNames,
  parseSlash,
  refusedSlash,
} from './slash_commands.js';
import {
  cycleThinking,
  endpointName,
  runCommand,
  type CommandHost,
} from './slash_handlers.js';
import { UndoHistory, type ScreenSnapshot } from './undo_history.js';
import { editorCommand } from './external_editor.js';
import { GatewayModel } from '../model.js';
import { discoverCustomCommands } from '../commands.js';
import {
  complete,
  completeFolder,
  mentions,
  pastedFiles,
} from '../mentions.js';
import { mediaType } from '../media.js';
import { normalizeWorkspace, projectDataDir } from '../paths.js';
import { CheckpointStore } from '../checkpoint_store.js';
import {
  keepConversation,
  movedForModel,
  movedForPerson,
  typedFolder,
} from '../conversation_move.js';
import { folderProblem } from '../workspace_folder.js';
import { folderInventory, folderItemText } from './folder_inventory.js';
import { buildVersion } from '../build_info.js';
import { VERSION } from '../version.js';
import {
  availableUpdate,
  runCircleTerminalUpgrade,
  updateCheckEnabled,
  updateNotice,
} from '../update.js';
import type {
  CircleVersionRequirement,
  TerminalUpgradeResult,
} from '../circle_version_gate.js';
import type { SessionMode } from '../approvals.js';
import { PlanPanel } from '../ink/components/plan_panel.js';
import { stripAnsi, truncate } from '../ink/string_width.js';
import { modelScope, sameModel } from '../model_scope.js';
import { resumeHint, runningJobs, stoppedJobsLine } from './exit_lines.js';
import { ChromeBrowser, findBrowser } from '../browser/chrome.js';
import {
  browserTools,
  hookScreenshot,
  runtimeBrowserOptions,
} from '../browser/tools.js';
import type {
  BrowserApproval,
  CertificateApproval,
} from '../browser/protocol.js';
import { sizeText } from '../browser/files.js';
import { TerminalSessions } from '../terminal/sessions.js';
import {
  CONSOLE_RECORDS_FOLDER,
  ConsoleRecords,
} from '../terminal/console_records.js';
import { terminalTools, runtimeTerminalOptions } from '../terminal/tools.js';
import { onboardingTools } from '../onboarding_tools.js';
import { sshConnector } from '../terminal/ssh.js';
import { telnetConnector } from '../terminal/telnet.js';
import { loadProfiles, saveProfiles } from '../terminal/profiles.js';
import { TrustedHostKeys } from '../terminal/hostkeys.js';
import { terminalKeyBytes } from '../terminal/keys.js';
import type { TerminalApproval } from '../terminal/protocol.js';
import { loadSecrets, maxSecretValueLength, shownEach } from '../secrets.js';
import { KnowledgeService } from '../knowledge/service.js';
import {
  knowledgeLamp,
  knowledgeSyncNotice,
  showKnowledgeSyncLamp,
} from './knowledge_view.js';
import { isSignInRow, signInChanges } from './sign_in_notice.js';
import { COMMAND_MARK, DONE_MARK, WAITING_MARK } from './notice_marks.js';
import { commandEcho, commandHistory } from './command_echo.js';
import { OPENCODE_PROTOCOL, pricedPerCall, PROTOCOLS } from '../protocols.js';
import { JobWake, unsaidNotices, waitingSentence } from '../job_wake.js';
import {
  HUB_SERVER,
  hubComponentsAt,
  loginToHub,
  syncHubComponents,
} from '../hub_connection.js';
import { forgetAuthorization, savePluginLoginTokens } from '../mcp_auth.js';
import { mcpFailedLine, type McpStatus } from '../mcp_loader.js';
export { VERSION } from '../version.js';
interface DialogPending {
  complete: (answer: unknown) => void;
  abort?: () => void;
}
interface SessionView {
  runtime?: AgentRuntime;
  /** The folder Circle works in while this conversation is on screen: /cd gives it another. */
  folder: string;
  state: ScreenState;
  plan: PlanPanel;
  undo: UndoHistory;
  turns: TurnStatus;
  agents: SubagentNavigation;
  selection: MouseSelection;
  history: InputHistory;
  composer: Composer;
  interactions: InteractionQueue;
  parked: ParkedDraft;
  pending?: DialogPending;
  suspendedDialog?: ScreenState['dialog'];
  flashTimer?: NodeJS.Timeout;
  card?: Card<unknown>;
  secretReady?: SecretRequest;
  backgroundCard: boolean;
  meterCleared?: string;
  shared?: string;
  jobWake: JobWake;
  jobsList?: { list: Picker; rows: () => PickerItem[] };
  terminalsList?: { list: Picker; rows: () => PickerItem[] };
  // The handoff's own card: unlike any other card, it does not drop the attached page.
  handoffDialog?: NonNullable<ScreenState['dialog']>;
  // The last turn ended with an error, not a stop; the next turn clears it.
  failed?: boolean;
  /** The Hub's row that the password was last asked for: connected or loaded again, the Hub has another. */
  hubReloginRow?: McpStatus;
  hubReloginRunning?: boolean;
  /** What the conversation was told of the MCP servers that did not connect as it began; empty when all did. */
  serversSaid?: string;
  /** The MCP servers that waited for the person to sign in at the last change of their status. */
  signInWaiting?: Set<string>;
  /** By server, the row the conversation has for it while it waits for its sign-in. */
  signInRows?: Map<string, string>;
  /** By server, the last line said of a sign-in that is done: its own, or that of the last server said under it. */
  signInTails?: Map<string, string>;
  /** Unsent clipboard PNGs created for this conversation in `pasted_images/`. */
  unsentImages?: Set<string>;
  /** Unsent clipboard PNGs currently kept alive for the `ctrl+y` restore stash. */
  stashedImages?: Set<string>;
}
function pastedDirOf(workspace: string, home: string): string {
  return join(projectDataDir(workspace, home), 'pasted_images');
}
/** The command being run, as it was typed, until the conversation has shown it above the first line it leaves there. */
const typedCommand = new AsyncLocalStorage<{
  text: string;
  shown: boolean;
  /** The input box as it was sent, for a command that gives it back. */
  box?: { raw: string; pastes?: Record<string, string> };
}>();
// A layout of the whole conversation that takes longer than a frame is put off while the
// window's edge is dragged. A few rows never take that long, whatever else slowed their frame.
const SLOW_LAYOUT_MS = 16;
const SHORT_ROWS = 500;
export class SessionApp {
  private view!: SessionView;
  private selectedView!: SessionView;
  private views = new Map<AgentRuntime, SessionView>();
  /** The last knowledge sync state each runtime left a notice for. */
  private readonly knowledgeNotices = new WeakMap<AgentRuntime, string>();
  private sessions?: SessionRuntimeManager;
  private browsers = new Map<AgentRuntime, ChromeBrowser>();
  // Each conversation's device terminals, owned beside its browser
  private terminals = new Map<AgentRuntime, TerminalSessions>();
  private subscriptions = new Map<AgentRuntime, () => void>();
  private runtimeOptions?: Omit<RuntimeOptions, 'approve' | 'question'>;
  private selecting: Promise<void> = Promise.resolve();
  private inView<T>(view: SessionView, action: () => T): T {
    const previous = this.view;
    this.view = view;
    try {
      return action();
    } finally {
      this.view = previous;
    }
  }
  private get plan(): PlanPanel {
    return this.view.plan;
  }
  private knownModels?: string[];
  private knownModelsEndpoint = '';
  private knownModelsStatus?: ConnectionModels['status'];
  private knownModelsDetail = '';
  /** How much of the connection's plan is used, for /usage, /login and /models. */
  private readonly planUsage: PlanUsageReader;
  private runScopeOnly?: boolean;
  /** Optional override for running terminal upgrades in tests. */
  upgradeRunner?: (
    requirement: CircleVersionRequirement,
  ) => Promise<TerminalUpgradeResult>;
  private versionHandling = Promise.resolve();
  get runtime(): AgentRuntime | undefined {
    return this.view.runtime;
  }
  set runtime(value: AgentRuntime | undefined) {
    this.view.runtime = value;
  }
  get state(): ScreenState {
    return this.view.state;
  }
  private input = new InputParser((event) => this.handle(event));
  private screen = new ScreenRenderer((text) => process.stdout.write(text));
  private theme: ThemeWatch;
  private remap: Record<string, string>;
  private get pending() {
    return this.view.pending;
  }
  private set pending(value: DialogPending | undefined) {
    this.view.pending = value;
  }
  private get card() {
    return this.view.card;
  }
  private set card(value: Card<unknown> | undefined) {
    this.view.card = value;
  }
  private get parked() {
    return this.view.parked;
  }
  private get secretReady() {
    return this.view.secretReady;
  }
  private set secretReady(value: SecretRequest | undefined) {
    this.view.secretReady = value;
  }
  private ended = false;
  /** Head last drawn for a view-only session, so the lock poll can refresh totals. */
  private watchedHead = '';
  /** /exit during a turn: keys stop here while the turn is cancelled. */
  private leaving = false;
  private closing?: Promise<void>;
  private externalEditor = false;
  private animation?: NodeJS.Timeout;
  private drawnPhase = 0;
  private get flashTimer() {
    return this.view.flashTimer;
  }
  private set flashTimer(value: NodeJS.Timeout | undefined) {
    this.view.flashTimer = value;
  }
  private keyProblems: string[];
  private done!: (code: number) => void;
  private completion: Promise<number>;
  private previousSession = '';
  private lastEscape = 0;
  private lastCtrlC = 0;
  // /login while its lists are open: the answers so far.
  private loginFlow?: SetupFlow;
  // The /jobs list while it is open, with its rows: it follows the jobs as they change.
  private get jobsList() {
    return this.view.jobsList;
  }
  private set jobsList(value: SessionView['jobsList']) {
    this.view.jobsList = value;
  }
  private get terminalsList() {
    return this.view.terminalsList;
  }
  private set terminalsList(value: SessionView['terminalsList']) {
    this.view.terminalsList = value;
  }
  private get terminalManager(): TerminalSessions | undefined {
    return this.runtime ? this.terminals.get(this.runtime) : undefined;
  }
  // After /undo or /redo, the answer whose request the footer's ctx no longer describes.
  private get meterCleared() {
    return this.view.meterCleared;
  }
  private set meterCleared(value: string | undefined) {
    this.view.meterCleared = value;
  }
  private get history() {
    return this.view.history;
  }
  private get composer() {
    return this.view.composer;
  }
  private commandList?: Map<string, string>;
  private off?: () => void;
  private offSignals?: () => void;
  private get jobWake() {
    return this.view.jobWake;
  }
  // A background agent's card shows whether a turn runs or not: after the
  // turn's own cards (the queue takes those first) and once typing pauses.
  // The conversation browser, when a Chrome or Edge is installed
  private get interactions() {
    return this.view.interactions;
  }
  private get backgroundCard() {
    return this.view.backgroundCard;
  }
  private set backgroundCard(value: boolean) {
    this.view.backgroundCard = value;
  }
  private get agents() {
    return this.view.agents;
  }
  private planCompletions = new Map<string, PlanCompletionTracker>();
  private agentActivity = new Map<
    string,
    {
      state: 'running' | 'waiting' | 'done' | 'error';
      name: string;
      background?: boolean;
      jobId?: string;
      activity?: string;
      tracker?: AgentActivityState;
      streaming?: string;
      updated?: number;
    }
  >();
  private frameRows: string[] = [];
  // Frame scheduling, as pi's TUI does it: `repaint` draws now and stays synchronous (the
  // tests read the frame right after calling it), while high-frequency sources (stream
  // tokens, the animation tick) ask through `requestRender`, which coalesces them into one
  // frame at most every 16 ms.
  private renderTimer?: NodeJS.Timeout;
  private renderQueued = false;
  private lastRenderAt = 0;
  // The subagent rows, rebuilt only when the store or the agents' activity moved: a
  // repaint otherwise re-walked every child session and re-summed its tokens each frame.
  private subagentCache?: {
    store: import('../checkpoint_store.js').CheckpointStore;
    sessionId: string;
    version: number;
    activity: number;
    detail?: string;
    saved: SubagentView[];
    views: NonNullable<ScreenState['subagents']>;
    /** What each one's messages come to, by the head they were read at. */
    read: Map<
      string,
      { head: string | null } & Pick<
        SubagentView,
        'messages' | 'state' | 'tokens'
      >
    >;
  };
  private activityVersion = 0;
  // The terminal's and the system's clipboard; tests put their own in its place.
  clipboard = new Clipboard();
  private get selection() {
    return this.view.selection;
  }
  private get shared() {
    return this.view.shared;
  }
  private set shared(value: string | undefined) {
    this.view.shared = value;
  }
  private get turns() {
    return this.view.turns;
  }
  private welcomeState: WelcomeState;
  // The runtime is loading the folder's things (attach): the welcome's lamps blink.
  private connecting = false;
  /** `/new` was typed and its session is not there yet: what is typed meanwhile is for that one. */
  private opening?: Promise<void>;
  /** What is typed into this box while another conversation opens is for that one. */
  private typedAhead?: SessionView;
  /** The conversation on screen is opened again after another Circle had it. */
  private reopening?: Promise<void>;
  // Setup asks before a session: the welcome shows no model until one is saved.
  private settingUp = false;
  private started = false;
  private title = '';
  private titleAt = 0;
  // A turn running, a card waiting or a failure, for the terminal outside the screen.
  private terminalStatus = new TerminalStatus({
    write: (text) => void this.terminal.write(text),
    run: runInBackground,
  });
  private get undo() {
    return this.view.undo;
  }
  // A turned wheel sends many reports in one read: the transcript moves by all of them
  // and is drawn once, before anything else in the read and at its end.
  private wheelBatch = false;
  private wheelPending = false;
  // A drag sends a report for every cell the mouse crosses; those of one read are drawn once too.
  private selectionPending = false;
  // An input method, dictation or a paste without marks sends many characters in one read: they
  // are drawn once, and so are the cursor keys held while the last frame was drawn.
  private editPending = false;
  private drawnInRead = false;
  // Where the last frame parked the cursor
  private frameCursor?: ScreenCursor;
  private dataListener = (data: string): void => {
    if (this.externalEditor) return;
    const events = this.input.feed(data);
    let drop = false;
    this.wheelBatch = true;
    this.drawnInRead = false;
    try {
      for (const event of events) {
        if (drop && event.type === 'key') continue;
        // A click after the wheel lands on what the wheel brought into view, and enter after
        // text acts on what a frame reads from the runtime
        if (!this.canWait(event)) this.flushFrame();
        const open = Boolean(this.state.dialog);
        this.handle(event);
        // Keys already in this burst were typed at the card. Closing it must
        // not deliver the rest as a prompt.
        if (open && !this.state.dialog && event.type === 'key') drop = true;
      }
    } finally {
      this.wheelBatch = false;
      this.flushFrame();
      if (this.selectionPending) this.repaintSelection();
    }
  };
  /** Whether an event needs nothing of the frame that was put off: the wheel after the wheel, an edit after an edit. */
  private canWait(event: InputEvent): boolean {
    if (event.type === 'mouse')
      return this.wheelPending && event.action === 'wheel';
    return (
      this.editPending &&
      event.type === 'key' &&
      this.composer.onlyEdits(this.remap[event.key] || event.key, event.char)
    );
  }
  private flushFrame(): void {
    if (!this.wheelPending && !this.editPending) return;
    this.wheelPending = false;
    this.editPending = false;
    this.repaint();
  }
  // A terminal that gets shorter drops rows at the top and moves the rest up, and a width
  // change rewraps them: the previous frame no longer says what is where, so every row is
  // written again, as ctrl+l does, without clearing, which would flicker during a drag.
  private resizeListener = (): void => {
    this.screen.invalidate();
    if (
      this.relayoutMs > SLOW_LAYOUT_MS &&
      (this.state.viewport?.total ?? 0) > SHORT_ROWS &&
      (process.stdout.columns || 80) !== this.laidColumns
    ) {
      if (this.resizeTimer) clearTimeout(this.resizeTimer);
      this.resizeTimer = setTimeout(
        () => {
          this.resizeTimer = undefined;
          this.repaint();
        },
        Math.min(400, Math.max(80, this.relayoutMs)),
      );
    }
    this.repaint();
  };
  // Dragging a window edge reports every width on the way, and a new width lays the whole
  // conversation out. Where that takes long it keeps the width it has, cut to the window, until
  // the edge has stood still: set while it is waited for.
  private resizeTimer?: NodeJS.Timeout;
  // The columns the conversation is laid out at, and how long that takes: the last change of
  // them, or a slower frame since, such as the first one of a conversation that was opened
  private laidColumns = 0;
  private relayoutMs = 0;
  // The terminal and the process as lending the screen out uses them (ctrl+z to the shell,
  // /editor to $EDITOR). Tests put their own in place.
  terminal: {
    platform: NodeJS.Platform;
    write(text: string, flush?: boolean): void | Promise<void>;
    input(on: boolean): void;
    kill(signal: NodeJS.Signals): void;
    settle?(): Promise<void>;
  } = {
    platform: process.platform as NodeJS.Platform,
    write: (text: string, flush = false): void | Promise<void> => {
      if (!flush) {
        process.stdout.write(text);
        return;
      }
      return flushTerminalWrite(process.stdout, text);
    },
    // on: Circle reads the keys, raw; off: the shell or the editor has them, in line mode.
    input: (on: boolean): void => {
      if (on) {
        process.stdin.setRawMode(true);
        process.stdin.resume();
        process.stdin.on('data', this.dataListener);
      } else {
        process.stdin.off('data', this.dataListener);
        process.stdin.pause();
        process.stdin.setRawMode(false);
      }
    },
    kill: (signal: NodeJS.Signals): void => {
      process.kill(process.pid, signal);
    },
    // Leaving: what the terminal still owes is read in, with keys no longer handled, before
    // the shell gets the input (terminal_write.ts).
    settle: async (): Promise<void> => {
      process.stdin.off('data', this.dataListener);
      if (process.stdin.isTTY)
        await settleTerminalInput(process.stdin, process.stdout);
    },
  };
  private signalListener = (): void => {
    if (this.externalEditor) return;
    if (this.backgroundCard) return;
    this.jobWake.snooze();
    if (this.runtime?.busy)
      void this.runtime.cancel({
        compactionOperationId:
          this.runtime.compaction?.status === 'running'
            ? this.runtime.compaction.operationId
            : undefined,
      });
    else if (!this.runtime?.interruptGoal()) this.exit(0);
  };
  constructor(
    // Where Circle was started; each conversation has its own from then on
    private readonly startFolder: string,
    readonly home: string,
    public settings: CircleSettings,
  ) {
    this.settingsFolder = startFolder;
    this.planUsage = new PlanUsageReader(home);
    const keys = loadRemap(home);
    this.remap = keys.remap;
    this.keyProblems = keys.problems;
    this.view = this.makeView();
    this.selectedView = this.view;
    this.theme = new ThemeWatch(
      settings.theme,
      (text) => {
        if (!this.externalEditor) process.stdout.write(text);
      },
      (flip) => (flip ? this.flash(`Theme → ${flip}`) : this.repaint()),
    );
    this.completion = new Promise((resolve) => {
      this.done = resolve;
    });
    this.welcomeState = new WelcomeState(startFolder);
    this.whatsNew = pendingWhatsNew(home);
  }
  /** The folder of the conversation on screen, or of the one an action is for. */
  get workspace(): string {
    return this.view?.folder ?? this.startFolder;
  }
  /** The folder whose project settings lie over the saved ones in `settings`. */
  private settingsFolder: string;
  /** Upgrade notes still waiting. Shown under the welcome on an empty session. */
  private whatsNew?: WhatsNewNotice;
  /** The notice was painted on the home page. Dismiss or a real prompt marks it seen. */
  private whatsNewShown = false;
  private transcriptIsHome(): boolean {
    const messages = this.runtime?.harness.messages ?? this.state.messages;
    return !messages.some((message) => !message.internal);
  }
  private dismissNotice(): void {
    if (!this.whatsNew) return;
    dismissWhatsNew(this.home);
    this.whatsNew = undefined;
    this.repaint();
  }
  private makeView(folder = this.workspace): SessionView {
    const settings = this.settings;
    const state: ScreenState = {
      messages: [],
      notices: [],
      noticeAnchors: [],
      noticeLines: [],
      welcome: [],
      draft: '',
      draftCursor: 0,
      model: settings.auth.model || '',
      workspace: folder,
      version: buildVersion(),
      busy: false,
      waiting: false,
      planMode: false,
      autoMode: false,
      todos: [],
      showThinking: !settings.hide_thinking,
      showHookAllow: settings.show_hook_allow === true,
      showTools: false,
      streaming: '',
      thinking: '',
      usage: emptyUsage(),
      flash: '',
      started: Date.now(),
      scroll: 0,
      hiddenTurns: 0,
    };
    const view = {
      folder,
      state,
      plan: new PlanPanel(),
      undo: new UndoHistory(),
      turns: new TurnStatus(),
      agents: new SubagentNavigation(),
      parked: new ParkedDraft(),
      backgroundCard: false,
    } as SessionView;
    // The jobs this view has said wait for your message, until a turn reads their notices
    const said = new Set<string>();
    // The clock that repaints the screen looks for it, in this view.
    view.jobWake = new JobWake(
      {
        hasNotice: () =>
          !!this.runtime?.jobs.hasNotices(this.runtime.session.id, true),
        // A turn, a card, a list the person chooses from and what they typed hold it back; a list or a page that only
        // shows the jobs does not (see `choosing`)
        occupied: () =>
          !!this.runtime?.busy ||
          !!this.runtime?.reviewsGoal ||
          !!this.state.waiting ||
          this.choosing() ||
          !!this.state.draft,
        closed: () => !this.runtime || this.ended,
        start: (owed) =>
          this.runtime!.runJobNotices(owed).finally(() => this.repaint()),
        // A notice no turn starts for is not shown until the model reads it with your next message
        holding: (hold) => {
          const runtime = this.runtime;
          if (!runtime) return;
          // An active goal reads them in a turn of its own
          if (runtime.goal?.status === 'active') return false;
          for (const notice of unsaidNotices(runtime, said))
            this.notice(waitingSentence(notice.line, hold));
        },
      },
      { timed: false },
    );
    view.selection = new MouseSelection({
      scroll: (delta) => this.inView(view, () => this.scrollTranscript(delta)),
      copy: (text) => this.inView(view, () => this.copySelection(text)),
      repaint: () => this.inView(view, () => this.repaintSelection()),
    });
    view.interactions = new InteractionQueue(
      () =>
        this.selectedView === view &&
        !this.externalEditor &&
        !state.dialog &&
        !view.suspendedDialog,
      () => Boolean(state.draft || state.picker),
    );
    view.history = InputHistory.forHome(this.home);
    view.composer = new Composer(state, {
      history: view.history,
      columns: () => process.stdout.columns || 80,
      viewRows: () =>
        this.state.view?.rows ?? Math.max(1, (process.stdout.rows || 24) - 8),
      scroll: (rows) => {
        if (rows === 'top')
          this.state.scroll =
            this.state.view?.maxScroll ?? Number.MAX_SAFE_INTEGER;
        else if (rows === 'bottom') this.state.scroll = 0;
        else this.scrollBy(rows);
      },
      send: (kind) => this.send(kind),
      watchLease: () => this.watchLease(),
      command: (name) =>
        void this.command(name, '').catch((error) => this.fail(error)),
      flash: (text) => this.flash(text),
      commands: () => this.completionCommands(),
      files: (partial, limit, walk) =>
        complete(partial, this.workspace, limit, walk),
      folders: (partial, limit) =>
        completeFolder(partial, this.workspace, limit),
      onRestorePastes: (pastes) => {
        if (!pastes.size || !this.view.stashedImages?.size) return;
        const restored = this.pastedPathsIn(
          Object.fromEntries(pastes),
          this.state.draft,
        );
        for (const full of restored) {
          if (this.view.stashedImages.has(full)) {
            this.recordUnsentImage(this.view, full);
          }
        }
      },
      onStashChanged: (killedPastes) => {
        if (!this.view.stashedImages?.size && !killedPastes.size) return;
        const keptStashed = this.pastedPathsIn(
          Object.fromEntries(killedPastes),
        );
        const nextStashed = new Set(
          [...(this.view.unsentImages ?? [])].filter((path) =>
            keptStashed.has(path),
          ),
        );
        this.view.stashedImages = nextStashed.size ? nextStashed : undefined;
        const kept = new Set([
          ...this.pastedPathsIn(
            this.composer.pastesOf(this.state.draft),
            this.state.draft,
          ),
          ...nextStashed,
        ]);
        this.discardUnsentImages(this.view, kept);
      },
    });
    return view;
  }
  start(): void {
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
    process.stdin.resume();
    process.stdin.on('data', this.dataListener);
    process.stdout.on('resize', this.resizeListener);
    process.on('SIGINT', this.signalListener);
    // The terminal keeps the title it had, to give back on close (xterm's title stack).
    process.stdout.write(
      '\x1b[22;0t\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h',
    );
    this.started = true;
    this.theme.start();
    this.animation = setInterval(() => this.tick(), FRAME_BEAT_MS);
    this.repaint();
  }
  /** What the screen's clock does. It draws only while something on screen moves by itself. */
  private tick(): void {
    this.watchLease();
    if (this.jobsList) this.refreshJobsList();
    // A lamp blinks at this pace, and nothing about a job without a page moves faster
    const phase = lampPhase();
    const blinked = phase !== this.drawnPhase;
    this.drawnPhase = phase;
    if (
      [...this.views.values()].some(
        (view) => view.runtime?.busy || view.interactions.pendingCount > 0,
      ) ||
      this.state.busy ||
      this.state.waiting ||
      // A goal that is reviewed or waits moves its clock, a loop that waits nothing. Lamps draw
      // more often than a clock needs
      (this.runtime?.jobs.list().some((job) => job.status === 'running')
        ? blinked
        : goalClock(this.runtime?.automationView()) !==
          goalClock(this.state.automation)) ||
      this.state.jobDetail ||
      this.state.agentDetail ||
      this.state.workflowPage ||
      this.state.terminalDetail ||
      (this.state.terminals?.length ?? 0) > 0 ||
      this.connecting
    )
      this.requestRender();
    for (const view of this.views.values())
      this.inView(view, () => {
        this.jobWake.check();
        this.refreshTerminalsList();
      });
  }
  // A repaint can come from work that settles after leaving (a stopped job, a late reply):
  // the session store may be closed by then.
  private get mayDraw(): boolean {
    return !(
      this.view !== this.selectedView ||
      this.ended ||
      this.externalEditor ||
      (this.runtime?.isClosing &&
        this.sessions?.lifecycle(this.runtime.session.id) !== 'deleting')
    );
  }
  // The mouse moved the selection and nothing else changed: the last frame is drawn again with
  // it. Laying the conversation out anew for every cell the mouse crosses made a long one crawl.
  private repaintSelection(): void {
    if (this.wheelBatch) {
      this.selectionPending = true;
      return;
    }
    this.selectionPending = false;
    if (!this.mayDraw) return;
    // Beside an active goal stands what esc does, and with words selected it does something else
    const same =
      this.state.automation?.goal?.status !== 'active' ||
      hasSelection(this.selection.state) === this.state.selected;
    const rows = this.selection.painted();
    if (rows.length && same) this.screen.render(rows, this.frameCursor);
    else this.repaint();
  }
  private repaint(): void {
    if (!this.mayDraw) return;
    // A direct draw supersedes any coalesced frame still waiting.
    if (this.renderTimer) clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    this.renderQueued = false;
    this.wheelPending = false;
    this.editPending = false;
    this.selectionPending = false;
    this.drawnInRead = true;
    this.lastRenderAt = performance.now();
    if (this.runtime && !this.runtime.isClosing) {
      this.state.messages = this.undo.visible(this.runtime.harness.messages);
      this.state.messageIndex = this.runtime.messages;
      this.projectCompletionNotices();
      const compaction = this.runtime.compaction;
      if (compaction?.status === 'running') {
        if (
          this.state.compaction?.snapshot?.operationId !==
          compaction.operationId
        )
          this.state.compaction = new CompactionProgress(compaction.trigger);
        this.state.compaction.apply({
          sessionId: compaction.sessionId,
          trigger: compaction.trigger,
          phase: 'chunks',
          snapshot: compaction,
        });
      } else this.state.compaction = undefined;
      this.state.userShells = this.runtime.userShells.views.filter(
        (shell) => shell.sessionId === this.runtime!.session.id,
      );
      this.state.todos = this.runtime.todos;
      if (!this.planCompletions.has(this.runtime.session.id)) {
        const tracker = new PlanCompletionTracker();
        tracker.reset(this.runtime.todos);
        this.planCompletions.set(this.runtime.session.id, tracker);
        this.state.planFocused = false;
      }
      if (
        !planVisible(this.state.todos) ||
        this.state.dialog ||
        this.state.picker
      )
        this.state.planFocused = false;
      this.plan.update(this.state.todos);
      this.state.planStart = this.plan.start;
      this.state.queue = this.runtime.harness.queuedShown;
      this.state.queueRows = this.runtime.harness.queuedRows;
      this.state.model = this.runtime.harness.model.model;
      this.state.planMode = this.runtime.harness.planMode;
      this.state.viewOnly = this.runtime.viewOnly;
      this.state.autoMode = this.runtime.policy.yoloEnabled(
        this.runtime.session.id,
      );
      this.state.acceptEdits =
        this.runtime.policy.mode(this.runtime.session.id) === 'accept-edits';
      this.state.busy = this.runtime.busy;
      const stats = this.runtime.stats();
      this.state.usage = { ...stats.usage };
      this.state.usageUnreported =
        this.state.busy && this.state.usage.input_tokens === 0;
      if (this.state.busy && this.turns.pendingOutput)
        this.state.usage.output_tokens += this.turns.pendingOutput;
      const facts =
        this.runtime.harness.model.modelFacts ??
        this.runtime.catalog.facts(
          this.runtime.harness.model.model,
          this.runtime.options.settings,
          this.runtime.harness.model.contextWindow,
        );
      this.state.contextWindow = facts.windowKnown
        ? facts.contextWindow
        : undefined;
      const lastAnswer = this.runtime.harness.messages
        .filter((message) => message.role === 'assistant' && message.usage)
        .at(-1);
      const context = this.runtime.contextMeter();
      this.state.contextInput = context.input;
      this.state.contextWindow = context.window;
      this.state.contextEstimated = context.estimated;
      // After /undo or /redo the meter is unknown until the next answer.
      if (this.meterCleared !== undefined) {
        if ((lastAnswer?.id ?? '') === this.meterCleared)
          this.state.contextInput = undefined;
        else this.meterCleared = undefined;
      }
      const priced =
        facts.rates?.input !== undefined && facts.rates.output !== undefined;
      const pending = this.state.busy ? this.turns.pendingOutput : 0;
      const costs = stats.costs;
      if (pending && facts.rates?.output !== undefined) {
        const extra = (pending * facts.rates.output) / 1_000_000;
        costs.amounts = { ...costs.amounts };
        costs.amounts.USD = (costs.amounts.USD ?? 0) + extra;
        costs.estimated_amounts = {
          ...costs.estimated_amounts,
          USD: (costs.estimated_amounts?.USD ?? 0) + extra,
        };
      }
      // A plan has no cost to show, not even an unknown one.
      this.state.costText = pricedPerCall(this.settings.auth.protocol)
        ? formatCosts([costs], priced)
        : '';
      this.state.jobs = this.runtime.jobs.list();
      this.state.automation = this.runtime.automationView();
      const terminals = this.terminalManager;
      this.state.terminals = terminals?.views(this.runtime.session.id) ?? [];
      if (this.state.terminalDetail) {
        // The page keeps reading the live screen; a console that vanished leaves the page
        const one = terminals?.session(
          this.runtime.session.id,
          this.state.terminalDetail.id,
        );
        this.state.terminalDetail = one;
        if (!one || one.state !== 'ready') this.state.terminalAttached = false;
      }
      const cache = this.subagentCache;
      const store = this.runtime.store,
        sessionId = this.runtime.session.id;
      const detail = this.agents.detail ?? this.workflowDetail();
      const current =
        cache &&
        cache.store === store &&
        cache.sessionId === sessionId &&
        cache.version === store.version
          ? cache
          : undefined;
      if (
        current &&
        current.activity === this.activityVersion &&
        current.detail === detail
      ) {
        this.state.subagents = current.views;
      } else {
        // Changing focus or streaming a token only changes the live overlay.
        // Persisted titles, child membership and checkpoints follow the store: the list is
        // read again with every write, the messages of one only when its head has moved.
        const known = cache?.store === store ? cache.read : undefined;
        const read: NonNullable<typeof cache>['read'] =
          current?.read ?? new Map();
        const collect = (): SubagentView[] =>
          store.descendants(sessionId).map((session) => {
            let one = known?.get(session.id);
            if (one?.head !== session.head) {
              const messages = store.messages(session.id);
              const last = messages.at(-1);
              one = {
                head: session.head,
                messages,
                state:
                  last?.role === 'assistant' && !last.tool_calls?.length
                    ? 'done'
                    : 'interrupted',
                tokens: messages.reduce(
                  (sum, m) =>
                    sum +
                    (m.usage?.input_tokens ?? 0) +
                    (m.usage?.output_tokens ?? 0),
                  0,
                ),
              };
            }
            read.set(session.id, one!);
            const { messages, state, tokens } = one!;
            return {
              id: session.id,
              name: session.title.split(':')[0] || 'subagent',
              description: session.title,
              summary: session.agent_summary ?? undefined,
              messages,
              state,
              started: session.created,
              updated: session.updated,
              tokens,
            };
          });
        const saved = current?.saved ?? collect();
        // At every rebuild: a secret can have been saved since the last one
        const descriptions = shownEach(
          saved.map((base) => base.description),
          (text) => this.runtime!.redact(text, {}),
        );
        const views = saved.map((base, index) => {
          const activity = this.agentActivity.get(base.id);
          const description = descriptions[index]!;
          if (!activity) return { ...base, description };
          return {
            ...base,
            description,
            name: activity.name || base.name,
            activity: activity.activity,
            liveThinking: activity.tracker?.thinking || undefined,
            liveStreaming: activity.streaming || undefined,
            background: activity.background,
            jobId: activity.jobId,
            state: activity.state ?? base.state,
            updated: Math.max(
              base.updated ?? base.started,
              activity.updated ?? 0,
            ),
          };
        });
        this.subagentCache = {
          store,
          sessionId,
          version: store.version,
          activity: this.activityVersion,
          detail,
          saved,
          views,
          read,
        };
        this.state.subagents = views;
      }
      // A selection outlives its subagent only while its record is open; with nothing
      // running the strip is gone, and a scrolled window starts over next time.
      const running = this.state.subagents
        .filter(
          (agent) =>
            !agent.background && ['running', 'waiting'].includes(agent.state),
        )
        .map((agent) => agent.id);
      this.agents.prune(running);
      if (!running.length) this.state.stripStart = undefined;
      if (this.state.hoverAgent && !running.includes(this.state.hoverAgent))
        this.state.hoverAgent = undefined;
      this.state.selectedAgent = this.agents.selected;
      this.state.agentDetail = this.state.subagents.find(
        (agent) => agent.id === this.agents.detail,
      );
      this.state.jobText = this.runtime.jobs.redact;
      if (this.state.jobDetail)
        this.state.jobDetail = this.runtime.jobs.get(this.state.jobDetail.id);
      // The run's page and the strip's workflow rows read the runs. Pages are exclusive: with
      // another one open, or its run gone, the run's page is closed.
      this.state.workflowRuns = this.state.workflowPage
        ? this.workflowPageRuns(this.state.workflowPage.run)
        : this.runtime.jobs
              .list()
              .some((job) => job.workflow && job.status === 'running')
          ? this.runtime.workflowRunViews(undefined, false)
          : undefined;
      if (
        this.state.workflowPage &&
        (this.agents.detail ||
          this.state.jobDetail ||
          this.state.terminalDetail ||
          !this.state.workflowRuns?.some(
            (run) => run.id === this.state.workflowPage!.run,
          ))
      )
        this.state.workflowPage = undefined;
      if (!this.state.workflowPage) this.state.workflowHover = undefined;
      this.state.workflowCommand = this.state.workflowPage
        ? (run, index) => {
            const runtime = this.runtime;
            if (!runtime || runtime.session.id !== run.sessionId) return;
            return runtime.jobs.commandActivity(
              run.sessionId,
              run.id + '-' + index,
              (text) => runtime.redact(text),
            );
          }
        : undefined;
      this.state.rendererRev = this.runtime.extensions.rendererRev();
      this.state.renderToolResult = (message) => {
        const renderer = this.runtime!.extensions.renderer(message.name || '');
        if (!renderer) return undefined;
        try {
          const rows = renderer({
            tool_name: message.name,
            tool_call_id: message.tool_call_id,
            status: message.status,
            output: message.content,
            content: message.content,
          });
          if (
            !Array.isArray(rows) ||
            !rows.every((row) => typeof row === 'string')
          )
            throw new Error('renderer must return text lines');
          return rows;
        } catch (error) {
          const note =
            '✖ Extension renderer failed: ' +
            (error instanceof Error ? error.message : String(error));
          if (!this.state.notices.includes(note)) this.addNotice(note);
          return undefined;
        }
      };
    }
    if (!this.runtime?.isClosing) this.syncStatus();
    else this.state.busy = false;
    this.state.selected = hasSelection(this.selection.state);
    const cursor: { value?: ScreenCursor } = {};
    const columns = process.stdout.columns || 80;
    const laidColumns = this.resizeTimer ? this.laidColumns : columns;
    this.state.layoutWidth = laidColumns;
    const draw = () =>
      renderScreen(this.state, columns, process.stdout.rows || 24, cursor);
    const begun = performance.now();
    let rows = draw();
    const took = performance.now() - begun;
    if (
      this.state.welcomeAway! < 0 &&
      this.welcomeState.behind &&
      !this.runtime?.isClosing
    ) {
      // It came into view: the frame that shows it has what is there now
      this.renewWelcome();
      rows = draw();
    }
    if (laidColumns !== this.laidColumns || took > this.relayoutMs)
      this.relayoutMs = took;
    this.laidColumns = laidColumns;
    this.frameRows = rows;
    this.frameCursor = cursor.value;
    this.screen.render(this.selection.frame(rows, this.state), cursor.value);
    this.sizeOpenTerminal();
  }
  /**
   * The console on the page takes the page's size, as a device console takes its
   * window's. Without this a switch lays its tables out for 80 columns and the page
   * cuts them in half at 62, which is what makes a device page look broken.
   */
  private sizeOpenTerminal(): void {
    const page = this.state.terminalPage;
    const detail = this.state.terminalDetail;
    const manager = this.terminalManager;
    if (!page || !detail || !manager || !this.runtime) return;
    // resize() answers to nothing when the size is the one it has, so this is quiet
    // unless the page really changed, and a device's reply repaints through onChange.
    manager.resize(this.runtime.session.id, detail.id, page.cols, page.rows);
  }
  // Coalesced frame request for high-frequency sources; one draw at most every 16 ms.
  requestRender(): void {
    if (this.view !== this.selectedView || this.ended || this.externalEditor)
      return;
    if (this.renderQueued) return;
    this.renderQueued = true;
    const wait = Math.max(0, 16 - (performance.now() - this.lastRenderAt));
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (!this.renderQueued) return;
      this.renderQueued = false;
      this.repaint();
    }, wait);
  }
  // The welcome's rows: what of them a saved message can change waits while they are far out
  // of view, unless they are searched. Two screens away they are kept up to date, so that
  // scrolling there knows how high they are.
  private syncWelcome(): void {
    const { welcomeAway = 0, view, find } = this.state;
    const inView =
      welcomeAway < 2 * (view?.rows ?? 1) ||
      find !== undefined ||
      this.transcriptIsHome();
    this.state.welcome = welcomeRows(
      process.stdout.columns || 80,
      this.welcomeState.info(
        {
          version: buildVersion(),
          settings: this.settings,
          runtime: this.runtime,
          connected: this.state.connected ?? false,
          trusted: isFolderTrusted(this.settings, this.workspace),
          settingUp: this.settingUp,
        },
        Date.now(),
        inView,
      ),
      logoCellsFor(),
      // Without the message box, or the card before a session, the rows round it and the network's
      (process.stdout.rows || 24) -
        (!this.runtime && this.state.dialog ? 12 : 6) -
        (networkIsPlain() ? 0 : 1),
    );
    if (!networkIsPlain())
      this.state.welcome.splice(
        -1,
        0,
        palette().dim +
          truncate(
            ' ' + terminalText(networkSummary()),
            Math.max(12, (process.stdout.columns || 80) - 1),
          ) +
          palette().reset,
      );
    if (this.whatsNew && this.transcriptIsHome()) {
      this.whatsNewShown = true;
      const blank = this.state.welcome.pop() ?? '';
      this.state.welcome.push(
        ...whatsNewRows(this.whatsNew, process.stdout.columns || 80),
        blank,
      );
    }
  }
  // It can come out higher or lower. The conversation keeps its place, which is counted from
  // the end, and a view that was scrolled to the top stays there.
  private renewWelcome(): void {
    const { scroll, view, viewport, welcome } = this.state;
    this.syncWelcome();
    if (!scroll || !view || !viewport) return;
    const total = viewport.total + this.state.welcome.length - welcome.length;
    const top = Math.max(0, total - view.rows);
    this.state.scroll = scroll < view.maxScroll ? Math.min(scroll, top) : top;
  }
  // The header, the welcome and the window title follow the session.
  private syncStatus(): void {
    this.state.gate = !this.runtime && Boolean(this.state.dialog);
    this.state.connected = Boolean(this.runtime) && !this.connecting;
    this.state.branch = this.welcomeState.branch();
    this.state.thinkingDepth = this.runtime?.thinkingLevel;
    this.state.extensionStatus = this.runtime?.extensions.statuses() ?? [];
    const knowledge = this.runtime?.knowledge.status();
    if (knowledge && showKnowledgeSyncLamp(knowledge))
      this.state.extensionStatus.push(knowledgeLamp(knowledge));
    this.state.otherSessions = [...this.views.entries()].flatMap(
      ([runtime, view]) => {
        if (runtime === this.runtime || runtime.isClosing) return [];
        const waiting =
          view.state.waiting || view.interactions.pendingCount > 0;
        if (!waiting && !runtime.busy) return [];
        return [
          {
            id: runtime.session.id,
            title:
              runtime.store.get(runtime.session.id)?.title ||
              runtime.session.id,
            waiting,
          },
        ];
      },
    );
    this.turns.fill(this.state);
    if (!pricedPerCall(this.settings.auth.protocol) && this.state.turnUsage) {
      this.state.turnUsage = Object.fromEntries(
        Object.entries(this.state.turnUsage).map(([id, usage]) => [
          id,
          { ...usage, cost: undefined },
        ]),
      );
    }
    if (this.state.compaction?.snapshot?.trigger === 'tool') {
      this.state.busyVerb = 'compacting';
      this.state.busyTokens =
        this.state.compaction.snapshot.usage.output_tokens +
        this.state.compaction.snapshot.liveTokens;
    }
    // Behind, it can come out higher or lower than in the frame the keys went by
    if (this.welcomeState.behind && Number.isFinite(this.state.welcomeAway))
      this.renewWelcome();
    else this.syncWelcome();
    if (this.started && !this.ended && !this.externalEditor)
      this.terminalStatus.report(
        this.terminalState(),
        this.runtime?.session.id ?? '',
      );
    if (!this.started || Date.now() - this.titleAt < 1000) return;
    this.titleAt = Date.now();
    const runtime = this.runtime;
    const title = windowTitle(
      (runtime && runtime.store.get(runtime.session.id)?.title) || '',
      this.workspace,
    );
    if (title !== this.title) {
      this.title = title;
      void this.terminal.write(`\x1b]0;${title}\x07`);
    }
  }
  // One state for all the conversations open here, the most urgent first: a card waiting
  // for you in any of them, this conversation's failed turn, a turn running in any of them.
  private terminalState(): TerminalState {
    const views = [...this.views.entries()]
      .filter(([runtime]) => !runtime.isClosing)
      .map(([, view]) => view);
    if (
      this.state.dialog ||
      views.some(
        (view) => view.state.waiting || view.interactions.pendingCount > 0,
      )
    )
      return 'waiting';
    if (this.view.failed) return 'failed';
    if (views.some((view) => view.runtime?.busy)) return 'working';
    return 'idle';
  }
  private flash(text: string, ttl = 1800, code?: string): void {
    const view = this.view;
    view.state.flash = text;
    view.state.flashLine = code && this.runtime?.messages?.('circle.' + code);
    if (this.flashTimer) clearTimeout(this.flashTimer);
    this.flashTimer = setTimeout(() => {
      view.state.flash = '';
      view.state.flashLine = undefined;
      this.repaint();
    }, ttl);
    this.repaint();
  }
  private notice(text: string, code?: string): void {
    this.addNotice(text, true, code);
    this.repaint();
  }
  /** The resume line is written before a title repair returns. Replace it. */
  private retitleNotice(sessionId: string, title: string): void {
    const line = title.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (!sessionId || !line) return;
    const escaped = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(
      `^((?:Resumed|Continued) ${escaped})(?: · .*|)$`,
    );
    // The repair can finish on the runtime that started it, after the screen
    // has moved to the opened session.
    const states = [this.selectedView.state];
    if (this.view.state !== this.selectedView.state)
      states.push(this.view.state);
    let changed = false;
    for (const state of states) {
      for (let index = state.notices.length - 1; index >= 0; index--) {
        const note = state.notices[index];
        const match = note?.match(pattern);
        if (!match?.[1]) continue;
        const next = `${match[1]} · ${line}`;
        if (note === next) return;
        state.notices[index] = next;
        changed = true;
        break;
      }
    }
    if (changed) this.repaint();
  }
  private projectedCompletionNotices = new WeakMap<SessionView, string[]>();
  // The message a finished compaction's notice goes after, by the checkpoint it started
  // from: a checkpoint never changes once written, so it is read once, not every frame.
  // Ids are unique across sessions; the map is emptied when it grows past 256.
  private compactionAnchors = new Map<string, string>();
  private get persistedCompletionNotices(): string[] {
    let notices = this.projectedCompletionNotices.get(this.view);
    if (!notices) {
      notices = [];
      this.projectedCompletionNotices.set(this.view, notices);
    }
    return notices;
  }
  private projectCompletionNotices(): void {
    const lookup = this.state.showTools ? undefined : this.runtime?.messages;
    const anchors = this.state.noticeAnchors ?? [];
    const lines = this.state.noticeLines ?? [];
    const projected = new Map<string, number>();
    for (const key of this.persistedCompletionNotices)
      projected.set(key, (projected.get(key) ?? 0) + 1);
    const kept = this.state.notices
      .map((text, index) => [text, anchors[index], lines[index]] as const)
      // Remove exactly the projected occurrence: a later, unsaved request may
      // fail with the same text at the same history position.
      .filter(([text, anchor]) => {
        const key = `${anchor}\0${text}`,
          count = projected.get(key) ?? 0;
        if (!count) return true;
        projected.set(key, count - 1);
        return false;
      });
    this.state.notices = kept.map(([text]) => text);
    this.state.noticeAnchors = kept.map(([, anchor]) => anchor);
    this.state.noticeLines = kept.map(([, , line]) => line);
    this.persistedCompletionNotices.length = 0;
    for (const [index, message] of this.state.messages.entries()) {
      if (
        message.role !== 'assistant' ||
        (!message.completion && !message.truncated)
      )
        continue;
      const failure = completionFailure(message);
      if (!failure) continue;
      let anchor = message.id;
      // The failed tool results belong to this response and follow it in history.
      for (
        let next = index + 1;
        this.state.messages[next]?.role === 'tool';
        next++
      )
        anchor = this.state.messages[next]!.id;
      const text = lookup?.('circle.turn_failed') ?? `✖ ${failure.message}`;
      this.state.notices.push(text);
      this.state.noticeAnchors.push(anchor);
      this.state.noticeLines.push(undefined);
      this.persistedCompletionNotices.push(`${anchor}\0${text}`);
    }
    for (const snapshot of this.runtime?.compactionHistory() ?? []) {
      if (snapshot.status === 'running') continue;
      let anchor = this.compactionAnchors.get(snapshot.branchHead);
      if (anchor === undefined) {
        const checkpoint = this.runtime!.store.checkpoint(snapshot.branchHead);
        anchor = checkpoint?.message?.id;
        if (anchor) {
          if (this.compactionAnchors.size >= 256)
            this.compactionAnchors.clear();
          this.compactionAnchors.set(snapshot.branchHead, anchor);
        }
      }
      if (!anchor || !this.state.messages.some((m) => m.id === anchor))
        continue;
      const text =
        circleNotice(lookup, { compaction: snapshot }) ??
        (snapshot.status === 'failed' ? '✖ ' : '') + compactionNotice(snapshot);
      this.state.notices.push(text);
      this.state.noticeAnchors.push(anchor);
      this.state.noticeLines.push(undefined);
      this.persistedCompletionNotices.push(`${anchor}\0${text}`);
    }
  }
  // A notice goes after the message on screen when it came, not under everything that
  // arrives later: `''` before the first message, nothing when no session is open yet.
  private addNotice(
    text: string,
    echo = true,
    code?: string,
    foldedLine?: string,
  ): void {
    // A second Resumed line for the same switch is the same event drawn twice.
    if (
      /^(?:Resumed|Continued|Forked) /.test(text) &&
      this.state.notices.at(-1) === text
    )
      return;
    const anchors = (this.state.noticeAnchors ??= []);
    const lines = (this.state.noticeLines ??= []);
    while (anchors.length < this.state.notices.length) anchors.push(undefined);
    while (lines.length < this.state.notices.length) lines.push(undefined);
    const trail =
      /^(?:Resumed|Continued|Forked|Open in another terminal) /.test(text) ||
      text === 'this session is writable again' ||
      text === 'view only, the draft stays';
    const anchor = trail ? undefined : this.noticeAnchor();
    const typed = typedCommand.getStore();
    if (echo && typed && !typed.shown) {
      typed.shown = true;
      this.state.notices.push(COMMAND_MARK + typed.text);
      anchors.push(anchor);
      lines.push(undefined);
    }
    const line =
      (code && this.runtime?.messages?.('circle.' + code)) || foldedLine;
    this.state.notices.push(text);
    anchors.push(anchor);
    lines.push(line || undefined);
  }
  /** Runs a command a person typed: it stands above the first line it leaves, without what it keeps off the screen. */
  private async opened(): Promise<void> {
    this.flash('goes to the new session, which is opening', 4000);
    while (this.opening) await this.opening;
  }
  private runTyped(
    typed: string,
    name: string,
    args: string,
    box?: { raw: string; pastes?: Record<string, string> },
  ): Promise<void> {
    return typedCommand.run(
      { text: commandEcho(typed), shown: false, box },
      () => this.command(name, args),
    );
  }
  /** Where a notice goes now: after the newest message on screen, `''` before the first, nothing with no session open. */
  private noticeAnchor(): string | undefined {
    return this.runtime?.store.open
      ? (this.undo
          .visible(this.runtime.harness.messages)
          .filter(
            (message) =>
              !message.internal ||
              message.internal === 'job_notice' ||
              message.internal === 'hook_notice' ||
              message.internal === 'interrupted',
          )
          .at(-1)?.id ?? '')
      : undefined;
  }
  private fail(error: unknown, code?: string): void {
    if (
      error &&
      typeof error === 'object' &&
      'compactionOperationId' in error
    ) {
      this.repaint();
      return;
    }
    this.notice(
      '✖ ' + (error instanceof Error ? error.message : String(error)),
      code,
    );
  }
  private setDraft(text: string): void {
    this.composer.set(text);
    this.state.completion = undefined;
  }
  async initialize(force = false, trust = false): Promise<boolean> {
    // Set up, but with no URL or model (an older release's OAuth sign-in): ask again, as
    // print mode does
    if (force || !isReady(this.settings)) {
      this.settingUp = !this.runtime;
      // One card, a step at a time; it says what Circle is doing while the endpoint lists
      // its models, and is drawn again when it has answered.
      const flow = new SetupFlow(this.home);
      const card = new SetupCard(flow);
      card.changed = () => {
        if (this.card !== card) return;
        this.state.dialog = card.state();
        this.repaint();
      };
      const answer = await this.showCard(card);
      if (this.ended || answer !== 'done') return false;
      this.saveConnection(flow);
      this.settingUp = false;
    }
    if (!isFolderTrusted(this.settings, this.workspace)) {
      if (trust) this.trustWorkspace();
      else {
        const answer = await this.askChoice(
          'trust',
          `${this.workspace}\nThis folder can supply instructions, skills, commands, extensions and hooks. Extensions and hooks execute code.`,
          ['trust this folder', 'quit'],
        );
        if (answer !== 'trust this folder') return false;
        this.trustWorkspace();
      }
    }
    return !this.ended;
  }
  // The URL that answered (`<url>/v1` when only that lists models), as line-mode setup
  // saves it; the typed one when nothing answered.
  private saveConnection(flow: SetupFlow): void {
    const auth = flow.auth();
    withConnectionLock(this.home, () => {
      if (flow.savesKey) saveCredentials({ api_key: flow.apiKey }, this.home);
      this.settings = saveSettingsChange(this.home, (saved) => {
        if (
          saved.auth.base_url.replace(/\/+$/, '') !==
          auth.base_url.replace(/\/+$/, '')
        )
          saved.enabled_models = [];
        saved.auth = auth;
        saved.initialized = true;
      });
    });
  }
  private trustWorkspace(): void {
    this.settings = trustFolder(this.settings, this.workspace);
    saveSettingsChange(this.home, (saved) => {
      saved.trusted_folders = trustFolder(
        saved,
        this.workspace,
      ).trusted_folders;
    });
  }
  // Once a day, whether a newer release exists; if so, one line stays in the transcript.
  async checkForUpdate(latest?: () => Promise<string>): Promise<void> {
    if (!updateCheckEnabled(this.settings)) return;
    const found = await availableUpdate(this.home, VERSION, latest);
    if (found && !this.ended) this.notice(updateNotice(found));
  }
  private enqueueVersionRequirement(
    view: SessionView,
    requirement: CircleVersionRequirement,
    mode: SessionMode,
  ): Promise<void> {
    const task = this.versionHandling.then(() =>
      this.handleVersionRequirement(view, requirement, mode),
    );
    this.versionHandling = task.catch(() => {});
    return task;
  }
  private async handleVersionRequirement(
    view: SessionView,
    requirement: CircleVersionRequirement,
    mode: SessionMode,
  ): Promise<void> {
    if (this.ended) return;
    const runUpgrade = this.upgradeRunner ?? runCircleTerminalUpgrade;
    const upgrade = async () => {
      const outcome = await runUpgrade(requirement);
      const code = outcome.cancelled
        ? 'update_cancelled'
        : outcome.status === 'failed'
          ? 'update_failed'
          : undefined;
      if (!this.ended)
        this.inView(view, () => this.notice(outcome.message, code));
    };
    if (mode === 'auto') {
      this.inView(view, () =>
        this.notice(
          `Circle ${requirement.currentVersion} is older than minimum version ${requirement.requiredVersion} required by ${requirement.sourceName}. Running \`circle update\` automatically; restart Circle afterwards.`,
          'update_started',
        ),
      );
      await upgrade();
      return;
    }
    const controller = new AbortController();
    const answer = await view.interactions.run(
      () =>
        this.inView(view, () =>
          this.showCard(
            new QuestionCard([
              {
                header: 'Circle update',
                question: `Circle ${requirement.currentVersion} is older than minimum version ${requirement.requiredVersion} required by ${requirement.sourceName}. Run \`circle update\` now? Restart Circle after upgrading.`,
                options: [
                  {
                    label: 'Update now',
                    description: `Run circle update (${requirement.currentVersion} -> >= ${requirement.requiredVersion}, restart required)`,
                  },
                  {
                    label: 'Later',
                    description: 'Keep current version for now',
                  },
                ],
                multiple: false,
                custom: false,
              },
            ]),
            controller.signal,
          ),
        ),
      controller.signal,
    );
    if (this.ended) return;
    if (answer?.[0]?.includes('Update now')) {
      await upgrade();
    } else {
      this.inView(view, () =>
        this.notice(
          `Kept Circle ${requirement.currentVersion} (minimum required: ${requirement.requiredVersion} by ${requirement.sourceName}). Run \`circle update\` and restart when ready.`,
          'update_required',
        ),
      );
    }
  }
  // The project's .circle/settings.json and `--model` over the saved settings, in memory only.
  // Runs once the folder is trusted.
  applyRunSettings(modelOverride?: string): void {
    const { problems } = applyProjectSettings(
      this.settings,
      this.settingsFolder,
      this.home,
    );
    if (modelOverride) this.settings.auth.model = modelOverride;
    for (const problem of [...this.keyProblems, ...problems])
      this.fail(problem);
    this.keyProblems = [];
    this.state.model = this.settings.auth.model;
    this.state.showThinking = !this.settings.hide_thinking;
    this.state.showHookAllow = this.settings.show_hook_allow === true;
    if (this.theme.mode !== this.settings.theme) {
      this.theme.mode = this.settings.theme;
      this.theme.apply();
    }
  }
  /**
   * The settings and the header go by the folder of the conversation on screen: the saved
   * settings, that project's own over them, then `--model`.
   */
  private useFolder(folder: string): void {
    if (folder === this.settingsFolder) return;
    this.settingsFolder = folder;
    this.settings = loadSettings(this.home);
    this.welcomeState = new WelcomeState(folder);
    if (isFolderTrusted(this.settings, folder))
      this.applyRunSettings(this.runtimeOptions?.modelOverride);
  }
  async attach(
    options: Omit<RuntimeOptions, 'approve' | 'question'> & {
      suppressInterruptedContinue?: boolean;
    },
  ): Promise<void> {
    this.connecting = true;
    this.runtimeOptions = options;
    this.sessions = new SessionRuntimeManager((workspace, session) =>
      this.createRuntime(
        {
          ...this.runtimeOptions!,
          workspace,
          session,
          sessionId: undefined,
          continue: false,
          fork: undefined,
        },
        this.makeView(workspace),
      ),
    );
    // `circle -c` on a session another terminal holds opens it view only. The other
    // ways in (`--session`, a new session) still say it is taken.
    const runtime = this.createRuntime(
      { ...options, viewOccupied: Boolean(options.continue) },
      this.view,
    );
    // Old builds inserted a row on startup and on every /new. Drop the ones
    // nobody is using; a leased empty session stays until that runtime ends.
    runtime.store.purgeEmptySessions();
    this.sessions.register(runtime);
    this.off = () => {
      for (const off of this.subscriptions.values()) off();
      this.subscriptions.clear();
    };
    this.offSignals?.();
    const stop = (code: number): void => {
      void this.close().then(
        () => process.exit(code),
        () => process.exit(code),
      );
    };
    const term = (): void => stop(143);
    const hup = (): void => stop(129);
    process.on('SIGTERM', term);
    process.on('SIGHUP', hup);
    this.offSignals = () => {
      process.off('SIGTERM', term);
      process.off('SIGHUP', hup);
    };
    try {
      await runtime.initialize();
    } finally {
      this.connecting = false;
    }
    // Loading the integrations reports no change of status: take note of the servers that wait for a sign-in now
    this.noticeSignIns(this.view);
    this.noticeFailedServers(this.view);
    this.maybePromptHubRelogin(this.view);
    if (runtime.viewOnly)
      this.notice(
        `Open in another terminal · view only · circle --fork ${runtime.session.id} copies it here`,
      );
    runtime.repairRecentTitles();
    this.repaint();
    if (
      (options.continue || options.session) &&
      !options.suppressInterruptedContinue
    )
      if (!this.maybeContinueInterruptedTurn(runtime))
        if (!this.maybeResumePausedTurn())
          this.maybeContinueNetworkInterruptedTurn(runtime);
  }
  private createRuntime(
    options: Omit<RuntimeOptions, 'approve' | 'question'>,
    view: SessionView,
  ): AgentRuntime {
    let runtime!: AgentRuntime;
    // Each conversation owns its browser, callbacks and grants, just like its MCP/LSP clients.
    const executable = findBrowser();
    const browser = executable
      ? new ChromeBrowser({
          executable,
          trustFile: join(this.home, 'browser-certificates.json'),
          headless: process.env.CIRCLE_BROWSER_HEADLESS === '1',
          handoff: (reason, signal) =>
            view.interactions.run(
              () => this.inView(view, () => this.handBrowser(reason, signal)),
              signal,
            ),
          mode: () => runtime?.mode,
        })
      : undefined;
    // The device terminals: SSH and Telnet consoles the model drives and the person can
    // take over. Unlike the browser they need no external program, so they are always on.
    const profilesFile = join(this.home, 'terminal-sessions.json');
    const terminals = new TerminalSessions({
      connectors: { ssh: sshConnector, telnet: telnetConnector },
      // Kept beside the profiles: the conversation opened again in another run of Circle is told of
      // the consoles that ended with this one
      records: new ConsoleRecords(join(this.home, CONSOLE_RECORDS_FOLDER)),
      profiles: () => loadProfiles(profilesFile),
      save: (list) => saveProfiles(profilesFile, list),
      hostkeys: new TrustedHostKeys(join(this.home, 'terminal-host-keys.json')),
      secret: (name) => loadSecrets(this.home)[name] ?? '',
      maxSecretLength: () => maxSecretValueLength(loadSecrets(this.home)),
      keyFile: (path) => {
        const full = runtime.sandbox.resolvePath(path);
        runtime.sandbox.checkCredentialPath(full);
        return full;
      },
      onChange: () =>
        this.inView(view, () => {
          this.requestRender();
          this.refreshTerminalsList();
        }),
      hand: (_conversation, name, reason, signal) =>
        runtime.mode === 'plan'
          ? Promise.reject(Error('plan mode does not hand a terminal over'))
          : view.interactions.run(
              () =>
                this.inView(view, () =>
                  this.handTerminal(name, reason, signal),
                ),
              signal,
            ),
    });
    runtime = new AgentRuntime({
      ...options,
      deferSession: true,
      agentTitles: true,
      // A person is at this terminal: the model keeps a memory of its own, unless they said no
      autoMemory: options.autoMemory ?? options.headless !== true,
      // An after_tool hook that asks for a screenshot gets the page the terminal's browser shows
      ...(browser ? { hookScreenshot: hookScreenshot(browser) } : {}),
      extraTools: [
        ...(options.extraTools ?? []),
        ...terminalTools(terminals, {
          confirm: (_session, approval, signal) =>
            view.interactions.run(
              () =>
                this.inView(view, () => this.confirmHostKey(approval, signal)),
              signal,
            ),
          ...runtimeTerminalOptions(() => runtime),
        }),
        ...onboardingTools({
          home: () => this.home,
          workspace: () => this.workspace,
          secrets: () => loadSecrets(this.home),
          profiles: () => loadProfiles(profilesFile),
          terminal: terminals,
        }),
      ],
      // Browser manuals are thousands of tokens. A greeting does not send them;
      // the turn that asks for a page, or one that already used the browser, does.
      deferredTools: browser
        ? browserTools(browser, {
            confirm: (_session, approval, signal) =>
              view.interactions.run(
                () =>
                  this.inView(view, () =>
                    this.confirmBrowser(approval, signal),
                  ),
                signal,
              ),
            ...runtimeBrowserOptions(() => runtime),
          })
        : [],
      settings: structuredClone(this.settings),
      beforeDelete: async () => {
        await browser?.close();
        // The conversation goes, and the record of its consoles with it
        terminals.releaseSession(runtime.session.id);
        terminals.close();
        await options.beforeDelete?.();
      },
      ...this.cardHooks(view),
      onExtensionStatus: () => this.inView(view, () => this.requestRender()),
      onMcpStatus: () =>
        this.inView(view, () => {
          this.requestRender();
          this.noticeSignIns(view);
          this.maybePromptHubRelogin(view);
        }),
      onStoreBusy: () => {
        this.state.storeWait = true;
        this.repaint();
      },
      openUrl: async (url) => {
        await openInBrowser(url);
        this.inView(view, () => this.flash('Opened in the browser'));
      },
      onVersionRequirement: (requirement, mode) =>
        this.enqueueVersionRequirement(view, requirement, mode),
    });
    view.runtime = runtime;
    if (this.state.storeWait) {
      this.state.storeWait = false;
      this.repaint();
    }
    this.views.set(runtime, view);
    if (browser) this.browsers.set(runtime, browser);
    this.terminals.set(runtime, terminals);
    this.subscriptions.set(
      runtime,
      runtime.bus.subscribe((event) => {
        this.inView(view, () => {
          // Stream tokens and job progress draw through the coalescing scheduler;
          // everything else at once.
          let coalesce = false;
          this.turns.apply(
            event,
            () => this.runtime?.harness.messages.at(-1)?.id,
          );
          if (event.kind === 'compaction') {
            const progress = event.payload as unknown as CompactionEvent;
            if (progress.sessionId === this.runtime?.session.id) {
              if (progress.phase === 'start')
                this.state.compaction = new CompactionProgress(
                  progress.trigger,
                );
              this.state.compaction?.apply(progress);
              if (progress.phase === 'done') {
                this.state.compaction = undefined;
                if (!progress.snapshot) this.notice(compactionDone(progress));
              }
              if (progress.phase === 'error') this.state.compaction = undefined;
            }
          }
          if (event.kind === 'job_ended') this.jobWake.jobEnded();
          if (event.kind === 'todo_list' && !event.tags.subagent) {
            const sessionId = this.runtime!.session.id;
            let tracker = this.planCompletions.get(sessionId);
            if (!tracker) {
              tracker = new PlanCompletionTracker();
              this.planCompletions.set(sessionId, tracker);
            }
            const completed = tracker.update(this.runtime!.todos);
            if (completed !== undefined)
              this.addNotice(`plan completed · ${completed} steps`);
          }
          // The goal and the loops stand in that list too
          if (
            ['job_started', 'job_updated', 'job_ended'].includes(event.kind) ||
            event.payload.automation_notice ||
            event.payload.automation_changed
          )
            this.refreshJobsList();
          // A background subagent reports every step on its job's row
          if (event.kind === 'job_updated') coalesce = true;
          if (
            event.kind === 'info' &&
            typeof event.payload.agent_title === 'string'
          ) {
            this.requestRender();
            return;
          }
          if (event.tags.subagent) {
            const id = String(event.tags.subagent);
            const old = this.agentActivity.get(id);
            const state =
              event.kind === 'run_end'
                ? 'done'
                : event.kind === 'run_error'
                  ? 'error'
                  : event.kind === 'tool_waiting'
                    ? 'waiting'
                    : event.kind === 'tool_start' ||
                        event.kind === 'llm_start' ||
                        event.kind === 'run_start'
                      ? 'running'
                      : (old?.state ?? 'running');
            const tracker = stepAgentActivity(old?.tracker, event);
            const streaming = [
              'run_start',
              'llm_start',
              'llm_end',
              'run_end',
              'run_error',
              'steer',
            ].includes(event.kind)
              ? ''
              : event.kind === 'llm_token' && !event.payload.thinking
                ? (old?.streaming ?? '') + String(event.payload.text ?? '')
                : (old?.streaming ?? '');
            const next = {
              state,
              name: String(event.tags.name || old?.name || 'subagent'),
              background: Boolean(event.tags.job_id) || old?.background,
              jobId: event.tags.job_id ? String(event.tags.job_id) : old?.jobId,
              activity: tracker.activity,
              tracker,
              streaming,
              updated: Date.now(),
            };
            this.agentActivity.set(id, next);
            // The rows are rebuilt only for what they show: the open page shows the live
            // text and the clock too, the rest only these fields. What the subagent
            // writes to its record moves the store's version instead.
            const shown =
              !old ||
              this.agents.detail === id ||
              this.workflowDetail() === id ||
              old.state !== next.state ||
              old.name !== next.name ||
              old.background !== next.background ||
              old.jobId !== next.jobId ||
              old.activity !== next.activity;
            if (shown) this.activityVersion++;
            if (event.kind === 'llm_end')
              for (const key of Object.keys(
                this.state.usage,
              ) as (keyof typeof this.state.usage)[])
                this.state.usage[key] += event.usage?.[key] ?? 0;
            // Tokens and progress come many times a second and mostly change nothing on
            // screen; the animation tick moves the clocks. A step draws on the next frame.
            if (
              shown ||
              (event.kind !== 'llm_token' && event.kind !== 'tool_progress')
            )
              this.requestRender();
            return;
          }
          if (event.kind === 'run_start') {
            view.failed = false;
            this.state.pendingPrompt = undefined;
            this.plan.follow();
            this.state.started = Date.now();
            // The stop mark belongs to the turn that was stopped. Snapshot it for /undo,
            // then drop it: a new turn has started, so it must not stay at the bottom.
            const before = this.screenBefore(event.payload.message);
            this.undo.push(before);
            const anchors = this.state.noticeAnchors ?? [];
            const lines = this.state.noticeLines ?? [];
            const kept = this.state.notices
              .map(
                (note, index) => [note, anchors[index], lines[index]] as const,
              )
              .filter(([note]) => note !== '✖ Interrupted');
            this.state.notices = kept.map(([note]) => note);
            // Older snapshots may have no anchor, or name a message no longer in
            // view. Freeze their fallback at the previous turn instead of letting
            // them follow every new reply to the bottom of the transcript.
            const visible = this.runtime!.harness.messages.filter(
              (message) =>
                before.shown.has(message.id) &&
                (!message.internal ||
                  message.internal === 'job_notice' ||
                  message.internal === 'hook_notice'),
            );
            const visibleIds = new Set(visible.map((message) => message.id));
            const previous = visible.at(-1)?.id ?? '';
            this.state.noticeAnchors = kept.map(([, anchor]) =>
              anchor === '' || (anchor !== undefined && visibleIds.has(anchor))
                ? anchor
                : previous,
            );
            this.state.noticeLines = kept.map(([, , line]) => line);
            this.state.scroll = 0;
          } else if (event.kind === 'llm_start' || event.kind === 'steer') {
            // A step stopped to read a message drops the reply it was writing
            this.state.streaming = '';
            this.state.thinking = '';
          } else if (event.kind === 'llm_token') {
            if (event.payload.thinking)
              this.state.thinking += String(event.payload.text);
            else this.state.streaming += String(event.payload.text);
            coalesce = true;
          } else if (event.kind === 'llm_end') {
            this.state.streaming = '';
            this.state.thinking = '';
            for (const key of Object.keys(
              this.state.usage,
            ) as (keyof typeof this.state.usage)[])
              this.state.usage[key] += event.usage?.[key] ?? 0;
          } else if (event.kind === 'run_error') {
            // A stop is a dim marker. A key the endpoint turned down (401, 403)
            // says where to change it.
            view.failed = !event.payload.interrupted;
            this.state.streaming = '';
            this.state.thinking = '';
            const assistant = event.payload.completion_message_id
              ? this.runtime?.harness.messages.find(
                  (message) =>
                    message.role === 'assistant' &&
                    message.id === event.payload.completion_message_id,
                )
              : undefined;
            const persisted =
              assistant && (assistant.completion || assistant.truncated)
                ? completionFailure(assistant)
                : undefined;
            if (event.payload.compaction_operation_id) {
              // Projected from the operation record, including after restart.
            } else if (event.payload.interrupted) {
              const saved = this.runtime?.harness.messages.findLast(
                (message) => !message.internal,
              );
              // The saved reply draws this mark itself. A second live notice
              // shows it twice, and again after switching back to the session.
              // A stop before any text has no reply, so the notice is the mark.
              if (!(saved?.role === 'assistant' && saved.interrupted))
                this.addNotice('✖ Interrupted');
            } else if (
              !event.payload.completion_failure ||
              persisted?.code !== event.payload.completion_failure
            ) {
              const rawStatus = event.payload.status;
              const parsedStatus =
                typeof rawStatus === 'number'
                  ? Number.isFinite(rawStatus)
                    ? rawStatus
                    : undefined
                  : typeof rawStatus === 'string' && rawStatus.trim() !== ''
                    ? Number(rawStatus)
                    : undefined;
              const status =
                parsedStatus !== undefined && Number.isFinite(parsedStatus)
                  ? parsedStatus
                  : undefined;
              const codes = runErrorCodes(event.payload);
              const rawError = String(event.payload.message);
              const friendly = friendlyModelError(rawError, status, codes);
              const authSuffix =
                status !== undefined &&
                [401, 403].includes(status) &&
                !friendly.includes('/login') &&
                // Another key would not help: it is a balance, a model or a region
                !/^OpenCode (?:refused this|does not let this key use)\b/.test(
                  friendly,
                )
                  ? ' · /login to change the key'
                  : '';
              const folded = modelErrorFolded(rawError, status, codes);
              this.addNotice(
                '✖ ' + friendly + authSuffix,
                true,
                expiredSignIn(codes) ? 'sign_in_expired' : undefined,
                folded
                  ? '✖ ' +
                      folded +
                      (authSuffix && !folded.includes('/login')
                        ? authSuffix
                        : '')
                  : undefined,
              );
            }
          } else if (
            event.kind === 'error' &&
            event.payload.session_ownership_lost
          ) {
            this.addNotice('✖ ' + String(event.payload.message));
          } else if (event.kind === 'info' && event.payload.automation_notice) {
            this.addNotice(
              automationText(
                event.payload.automation_notice as AutomationNotice,
              ),
            );
          } else if (event.kind === 'info' && event.payload.model_notice) {
            const notice = event.payload.model_notice as {
              event: string;
              [key: string]: unknown;
            };
            if (notice.event === 'retry') {
              // What the failed request had written is not kept: it starts again
              this.state.streaming = '';
              this.state.thinking = '';
              this.flash(
                `Retry ${notice.attempt}/${notice.max} in ${(Number(notice.wait_ms) / 1000).toFixed(1)}s`,
                1800,
                'model_request_retrying',
              );
            } else if (notice.event === 'param_dropped')
              this.notice(
                `Endpoint does not support ${notice.param}; continuing without it`,
                'model_options_adjusted',
              );
            else if (notice.event === 'images_left_out')
              this.notice(
                `${notice.model} does not read images; sent their paths only`,
                'model_options_adjusted',
              );
            else if (notice.event === 'files_left_out')
              this.notice(
                `✖ Not attached: ${(notice.problems as string[]).join('; ')}`,
              );
            else if (notice.event === 'model_api_changed')
              this.notice(
                `OpenCode now serves ${notice.model} over ${notice.api} (${notice.was} before) · reasoning of earlier answers is not sent back`,
                'model_options_adjusted',
              );
            else if (
              ['repeat_retry', 'missing_finish_retry'].includes(notice.event)
            ) {
              this.state.streaming = '';
              this.state.thinking = '';
              this.flash(
                'Retrying model request',
                1800,
                'model_request_retrying',
              );
            }
            // Completion failures are rendered from saved evidence and run_error once.
          } else if (
            event.kind === 'info' &&
            typeof event.payload.local_tools_notice === 'string'
          ) {
            // What a Hub's local tools could not be installed for: said once by the runtime, kept in the conversation
            this.addNotice(event.payload.local_tools_notice);
          } else if (
            event.kind === 'info' &&
            typeof event.payload.instructions_notice === 'string'
          ) {
            // Instruction files cut short or large together: said once for a conversation, and kept in it
            this.addNotice(event.payload.instructions_notice);
          } else if (
            event.kind === 'info' &&
            typeof event.payload.folder_notice === 'string'
          ) {
            // The workspace folder went away under the conversation, or is back
            const code = event.payload.folder_event;
            this.addNotice(
              event.payload.folder_notice,
              true,
              typeof code === 'string' ? code : undefined,
            );
          } else if (
            event.kind === 'info' &&
            typeof event.payload.memory_notice === 'string'
          ) {
            // What the turn saved to the model's own memory or read from it
            this.addNotice(event.payload.memory_notice);
          } else if (
            event.kind === 'info' &&
            typeof event.payload.knowledge_sync === 'string'
          ) {
            // A sync change the person must act on leaves one notice; the rest only relight the lamp.
            const next = knowledgeSyncNotice(
              this.knowledgeNotices.get(runtime),
              runtime.knowledge.status(),
            );
            this.knowledgeNotices.set(runtime, next.key);
            if (next.text) this.addNotice(next.text);
          } else if (
            event.kind === 'info' &&
            typeof event.payload.title === 'string'
          )
            this.retitleNotice(
              String(event.payload.session_id ?? event.run_id ?? ''),
              String(event.payload.title),
            );
          // What a running call says of its progress shows on its row until it ends (#554)
          if (event.kind === 'tool_progress') {
            this.state.toolProgress = {
              ...this.state.toolProgress,
              [String(event.payload.id)]: String(event.payload.text),
            };
            coalesce = true;
          } else if (event.kind === 'tool_end' && this.state.toolProgress) {
            const { [String(event.payload.id)]: _ended, ...rest } =
              this.state.toolProgress;
            this.state.toolProgress = rest;
          } else if (['run_start', 'run_end', 'run_error'].includes(event.kind))
            this.state.toolProgress = undefined;
          if (coalesce) this.requestRender();
          else this.repaint();
        });
        // Another conversation's stream and progress show nothing on this screen
        if (
          view !== this.selectedView &&
          event.kind !== 'llm_token' &&
          event.kind !== 'tool_progress'
        )
          this.requestRender();
      }),
    );
    return runtime;
  }
  /** Redraw footer totals when the other terminal has saved messages. */
  private refreshWatchedFooter(): void {
    const runtime = this.runtime;
    if (!runtime) return;
    let stamp = '';
    try {
      const session = runtime.store.get(runtime.session.id);
      stamp = `${session?.head ?? ''}:${session?.updated ?? 0}`;
    } catch {
      return;
    }
    if (stamp === this.watchedHead) return;
    this.watchedHead = stamp;
    this.repaint();
  }
  /**
   * A view-only session stays that way until something asks again. The screen
   * asks on its timer, and enter and picking the session ask at once.
   */
  private watchLease(): void {
    const runtime = this.runtime;
    if (this.ended || !runtime?.viewOnly || runtime.isClosing) return;
    if (sessionOccupied(this.home, runtime.session.id)) {
      this.refreshWatchedFooter();
      return;
    }
    if (runtime.lost) {
      void this.reopen(runtime).catch((error) => this.fail(error));
      return;
    }
    if (!runtime.resumeLease()) return;
    this.writableAgain();
    this.maybeContinueInterruptedTurn(runtime);
  }
  private writableAgain(): void {
    const text = 'this session is writable again';
    if (this.state.notices.at(-1) !== text) this.notice(text);
    else this.repaint();
  }
  /** A conversation that another Circle had taken over goes on in a runtime of its own: the one before stopped for good. */
  private reopen(lost: AgentRuntime): Promise<void> {
    if (this.reopening) return this.reopening;
    const work = this.selecting.then(async () => {
      if (this.runtime !== lost || lost.busy || lost.isClosing || this.ended)
        return;
      const sessions = this.ensureSessions();
      const { id } = lost.session;
      const view = this.view;
      const restore = keepConversation(lost);
      // Closed from here on: what is drawn meanwhile is what it held, not its closed store
      view.state.messages = [...lost.harness.messages];
      view.runtime = undefined;
      this.typedAhead = view;
      let owner: AgentRuntime;
      try {
        owner = await sessions.replace(
          id,
          lost.options.workspace,
          () => {},
          () => {},
        );
        restore(owner);
      } catch (error) {
        // Somebody was faster: it is watched on
        if (!(error instanceof SessionOccupiedError)) throw error;
        owner = this.openOccupied(id);
      }
      await this.selectRuntime(owner);
      await this.dropView(lost);
      if (owner.viewOnly) return;
      this.writableAgain();
      if (!lost.lostGoal || !owner.continueCutGoal('returned'))
        this.maybeContinueInterruptedTurn(owner);
    });
    this.selecting = work.catch(() => {});
    this.opening = this.selecting;
    this.reopening = work.finally(() => {
      this.reopening = undefined;
      this.opening = undefined;
      this.typedAhead = undefined;
    });
    return this.reopening;
  }
  /** `leaving`: what the goal and the loops of the conversation on screen are left with. */
  private async selectRuntime(
    runtime: AgentRuntime,
    leaving: 'new' | 'switch' = 'switch',
  ): Promise<void> {
    await runtime.initialize();
    if (this.ended || this.sessions?.lifecycle(runtime.session.id) !== 'open')
      throw new Error('session is closing');
    const oldRuntime = this.runtime;
    const old = oldRuntime?.session.id;
    if (oldRuntime && oldRuntime !== runtime) {
      // What its jobs bring is for the goal that went: it waits until the person speaks there
      if (oldRuntime.leaveAutomation(leaving).some(goalWent))
        this.jobWake.snooze();
      oldRuntime.yieldLease();
      // Opened again from another conversation: its instruction files are read as they are now
      runtime.reopened();
    }
    runtime.resumeLease();
    this.state.picker = undefined;
    this.jobsList = undefined;
    // Nobody leaves a conversation holding its device console's keys
    if (this.state.terminalAttached) this.attachTerminal(false);
    this.terminalsList = undefined;
    if (this.view.suspendedDialog) {
      this.state.dialog = this.view.suspendedDialog;
      this.view.suspendedDialog = undefined;
    }
    this.view = this.views.get(runtime)!;
    this.selectedView = this.view;
    this.typedAhead?.composer.handOver(this.view.composer);
    this.typedAhead = undefined;
    this.useFolder(this.view.folder);
    this.noticeSignIns(this.view);
    this.noticeFailedServers(this.view);
    this.maybePromptHubRelogin(this.view);
    if (old && old !== runtime.session.id) this.previousSession = old;
    this.commandList = undefined;
    this.subagentCache = undefined;
    this.screen.invalidate();
    this.repaint();
  }
  private ensureSessions(): SessionRuntimeManager {
    if (!this.sessions) {
      const runtime = this.runtime!;
      this.runtimeOptions = runtime.options;
      this.sessions = new SessionRuntimeManager((workspace, session) =>
        this.createRuntime(
          {
            ...this.runtimeOptions!,
            workspace,
            session,
            sessionId: undefined,
            continue: false,
            fork: undefined,
            // Of the conversation the options come from, which may be open elsewhere
            inspect: undefined,
          },
          this.makeView(workspace),
        ),
      );
      this.sessions.register(runtime);
      this.views.set(runtime, this.view);
    }
    return this.sessions;
  }
  private changeSession(
    id?: string,
    leaving: 'new' | 'switch' = 'switch',
  ): Promise<void> {
    // /new always opens another runtime. An unused one stays deferred (no
    // sqlite row) until its first message, so startup and /new do not persist
    // empty sessions, and a live conversation can still sit beside it.
    this.ensureSessions();
    const work = this.selecting.then(async () => {
      let runtime: AgentRuntime;
      try {
        // One already open here is shown where it works, which /cd may have made another folder
        const open = id ? this.sessions!.get(id) : undefined;
        runtime =
          open && this.sessions!.lifecycle(id!) === 'open'
            ? open
            : id
              ? this.sessions!.open(this.workspace, id)
              : this.sessions!.create(this.workspace);
      } catch (error) {
        if (!(error instanceof SessionOccupiedError) || !id) throw error;
        runtime = this.openOccupied(id);
      }
      await this.selectRuntime(runtime, leaving);
      if (id && this.runtime === runtime)
        this.maybeContinueInterruptedTurn(runtime);
    });
    this.selecting = work.catch(() => {});
    return work;
  }
  /** History of a session another terminal is running. No lease, no writes. */
  private openOccupied(id: string): AgentRuntime {
    const source =
      this.runtime?.store.get(id) ?? this.sessions?.get(id)?.store.get(id);
    if (!source) throw new Error('unknown session');
    const runtime = this.createRuntime(
      {
        ...this.runtimeOptions!,
        workspace: source.workspace,
        session: id,
        sessionId: undefined,
        continue: false,
        fork: undefined,
        inspect: true,
      },
      this.makeView(),
    );
    return this.ensureSessions().register(runtime);
  }
  /** Lets go of what a conversation's view held, once its runtime is closed or deleted. */
  private async dropView(runtime: AgentRuntime): Promise<void> {
    const view = this.views.get(runtime);
    view?.interactions.close();
    view?.selection.close();
    if (view?.flashTimer) clearTimeout(view.flashTimer);
    this.subscriptions.get(runtime)?.();
    this.subscriptions.delete(runtime);
    await this.browsers.get(runtime)?.close();
    this.browsers.delete(runtime);
    this.terminals.get(runtime)?.close();
    this.terminals.delete(runtime);
    this.views.delete(runtime);
  }
  /**
   * /cd: the conversation on screen goes on in another folder, its history with it, under that
   * folder's settings, hooks, MCP servers, skills and instructions. A folder without trust is
   * asked about first, and a no leaves everything as it is.
   */
  private async moveSession(typed: string): Promise<void> {
    const sessions = this.ensureSessions();
    const runtime = this.runtime!;
    const from = this.workspace;
    const target = normalizeWorkspace(typedFolder(typed, from));
    const problem = folderProblem(target);
    if (problem)
      throw new Error(
        problem === 'missing'
          ? `No such folder: ${target}`
          : problem === 'not-a-folder'
            ? `Not a folder: ${target}`
            : `Cannot open ${target}: permission denied`,
      );
    if (target === from) {
      this.flash('Already there');
      return;
    }
    runtime.requireMovable();
    if (!isFolderTrusted(loadSettings(this.home), target)) {
      const loads = folderInventory(target).map(folderItemText).join(' · ');
      const answer = await this.askChoice(
        'trust',
        `${target}\nThis folder can supply instructions, skills, commands, extensions and hooks. Extensions and hooks execute code.${loads ? `\nIt holds: ${loads}` : ''}`,
        ['trust this folder', 'stay here'],
      );
      if (answer !== 'trust this folder') {
        this.notice(`Stayed in ${from}`);
        return;
      }
      saveSettingsChange(this.home, (saved) => {
        saved.trusted_folders = trustFolder(saved, target).trusted_folders;
      });
      // Something may have started while the question was up
      runtime.requireMovable();
    }
    const id = runtime.session.id;
    const row = this.stored((store) => store.get(id));
    const previous = this.previousSession;
    let owner: AgentRuntime;
    try {
      this.useFolder(target);
      if (!row) {
        // Nothing was said in it: there is no history to take along, and the new one is empty too
        owner = sessions.create(target);
        await this.selectRuntime(owner);
        await this.deleteSession(id);
      } else {
        const restore = keepConversation(runtime);
        // Closed from here on: what is drawn meanwhile is what it held, not its closed store
        const view = this.view;
        view.state.messages = [...runtime.harness.messages];
        view.runtime = undefined;
        owner = await sessions.replace(
          id,
          target,
          () =>
            this.stored((store) =>
              store.bindExecution(id, row.workspace, target, target),
            ),
          () => {
            // The manager opens it again where it was, under that folder's settings
            this.useFolder(from);
            this.stored((store) => {
              const now = store.get(id)!;
              if (now.workspace !== row.workspace)
                store.bindExecution(
                  id,
                  now.workspace,
                  row.workspace,
                  row.origin_workspace,
                );
            });
          },
        );
        restore(owner);
        owner.store.append(id, [movedForModel(from, target)]);
        await this.selectRuntime(owner);
        await this.dropView(runtime);
      }
    } catch (error) {
      // The manager opened it again where it was
      const back = sessions.get(id);
      this.useFolder(from);
      if (back && back !== runtime) {
        await this.selectRuntime(back);
        await this.dropView(runtime);
      } else if (back) this.views.get(runtime)!.runtime = runtime;
      throw error;
    }
    this.previousSession = previous === id ? '' : previous;
    this.notice(movedForPerson(from, target));
  }
  private stored<T>(act: (store: CheckpointStore) => T): T {
    const store = new CheckpointStore(this.home);
    try {
      return act(store);
    } finally {
      store.close();
    }
  }
  private async deleteSession(id: string): Promise<boolean> {
    this.ensureSessions();
    const active = this.runtime;
    // A session that has never been written lives only on the runtime that
    // created it. The selected runtime's store does not have that deferred row.
    const owned = this.sessions!.get(id);
    const source = owned?.store.get(id) ?? active!.store.get(id);
    if (!source) throw new Error('unknown session');
    const runtime =
      this.sessions!.get(id) ?? this.sessions!.open(source.workspace, id);
    const view = this.views.get(runtime)!;
    const sessions = this.sessions!;
    const listed = runtime.store.list(this.workspace);
    await sessions.delete(id, { confirmed: true });
    await this.dropView(runtime);
    if (this.previousSession === id) this.previousSession = '';
    if (this.selectedView !== view) return false;
    // Chosen now: one that was listed then can have been deleted meanwhile
    const nextId = [
      ...listed,
      // Another /new may still be deferred, so it is absent from the table.
      ...[...sessions.values()]
        .filter((other) => other.options.workspace === this.workspace)
        .map((other) => other.session),
    ].find(
      ({ id: other }) =>
        other !== id &&
        sessions.lifecycle(other) === 'open' &&
        (sessions.get(other) || !sessionOccupied(this.home, other)),
    )?.id;
    let next: AgentRuntime;
    try {
      next = nextId
        ? sessions.open(this.workspace, nextId)
        : sessions.create(this.workspace);
    } catch {
      next = sessions.create(this.workspace);
    }
    // On screen before its MCP servers have started: the one that is gone takes no more keys
    const shown = this.views.get(next)!;
    this.view = this.selectedView = shown;
    this.useFolder(shown.folder);
    this.connecting = true;
    this.screen.invalidate();
    this.repaint();
    try {
      await next.initialize();
    } finally {
      this.connecting = false;
    }
    // Another one can have been chosen meanwhile
    if (this.selectedView !== shown) return true;
    await this.selectRuntime(next);
    next.reopened();
    this.previousSession = '';
    return true;
  }
  // Approvals, questions and secrets reach the runtime through the card queue: one card at
  // a time, the turn's own before a background agent's, none while you are typing.
  private cardHooks(
    view: SessionView = this.view,
  ): Pick<RuntimeOptions, 'approve' | 'question' | 'secret'> {
    const asCard = <T>(
      action: () => Promise<T>,
      signal: AbortSignal,
      origin?: { jobId?: string },
    ): Promise<T> =>
      view.interactions.run(
        async () => {
          view.backgroundCard = Boolean(origin?.jobId);
          try {
            return await this.inView(view, action);
          } finally {
            view.backgroundCard = false;
          }
        },
        signal,
        Boolean(origin?.jobId),
      );
    // Whose card: a background job by its id, a subagent of this turn by its strip name
    // (`general-purpose·1a2b3c4d`), the main agent by nothing.
    const label = (origin?: InteractionContext): string =>
      origin?.jobId
        ? `${origin.jobId} ${origin.name ?? ''}`.trim()
        : origin?.agent
          ? agentName({ id: origin.agent, name: origin.name || 'subagent' })
          : '';
    return {
      approve: (call, signal, origin) =>
        asCard(() => this.approve(call, signal, label(origin)), signal, origin),
      question: (args, signal, origin) =>
        asCard(
          async () => {
            if (!Array.isArray(args.questions))
              throw new Error('invalid questions');
            // every question in one card; null (cancelled) tells the model nothing was answered
            return JSON.stringify(
              await this.showCard(
                new QuestionCard(args.questions as Question[], label(origin)),
                signal,
              ),
            );
          },
          signal,
          origin,
        ),
      secret: (request, signal, origin) =>
        asCard(
          () =>
            this.enterSecret(
              {
                ...request,
                question:
                  (label(origin) ? `${label(origin)} · ` : '') +
                  request.question,
              },
              signal,
            ),
          signal,
          origin,
        ),
    };
  }
  private async showCard<T>(card: Card<T>, signal?: AbortSignal): Promise<T> {
    const view = this.view;
    view.card = card as Card<unknown>;
    try {
      return await this.dialog<T>(card.state(), signal);
    } finally {
      view.card = undefined;
    }
  }
  private async enterSecret(
    request: SecretRequest,
    signal: AbortSignal,
  ): Promise<void> {
    const view = this.view;
    view.secretReady = request;
    const masked = request.mask !== false;
    const title = masked ? 'secret' : 'input';
    const option = masked ? 'enter secret' : 'enter value';
    const hint = masked
      ? 'enter secret, then type the value'
      : 'enter value, then type it';
    try {
      const choice = await this.askChoice(
        title,
        `${request.question}\n${secretDestination(request)}\n${hint}`,
        [option, 'cancel'],
        signal,
      );
      if (choice !== option) {
        await cancelRequest(this.home, request.id);
        return;
      }
      const value = await this.inView(view, () =>
        this.showCard(
          new SecretCard(
            `${request.question}\n${secretDestination(request)}`,
            masked,
          ),
          signal,
        ),
      );
      if (value === null) {
        await cancelRequest(this.home, request.id);
        return;
      }
      await submitAnswer(this.home, request.id, value);
      this.inView(view, () => this.flash('Collected · not shown'));
    } finally {
      view.secretReady = undefined;
    }
  }
  /**
   * Brings the rows the conversation has for the servers' sign-ins in line with where the servers stand. A server that
   * waits for the person has a row, which says what it waits for now (the page, then the code to type on it). When the
   * wait is over, how it ended takes the row's place, with how many tools the server offers then; where the conversation
   * has gone on since the row was put there, it is said after the newest message instead, where the person reads, and
   * the row is taken away. A server that takes that sign-in is said to have connected under it. Called at every change
   * of the servers' status and after every command, since a command may load the servers again without a change being
   * reported, or bring back a screen whose rows are no longer true.
   */
  private noticeSignIns(view: SessionView): void {
    const runtime = view.runtime;
    if (this.ended || !runtime || runtime.isClosing) return;
    const waited = view.signInWaiting ?? new Set<string>();
    const changes = signInChanges(waited, runtime.mcp.status);
    view.signInWaiting = changes.waiting;
    const rows = (view.signInRows ??= new Map());
    const tails = (view.signInTails ??= new Map());
    const notices = this.state.notices;
    const anchors = (this.state.noticeAnchors ??= []);
    const lines = (this.state.noticeLines ??= []);
    while (anchors.length < notices.length) anchors.push(undefined);
    while (lines.length < notices.length) lines.push(undefined);
    let changed = false;
    /** Takes the row at `at` away, and gives back the command above it when the row was all that command left. */
    const take = (at: number): string | undefined => {
      const alone =
        at > 0 &&
        notices[at - 1]!.startsWith(COMMAND_MARK) &&
        anchors[at - 1] === anchors[at] &&
        (at + 1 === notices.length ||
          anchors[at + 1] !== anchors[at] ||
          notices[at + 1]!.startsWith(COMMAND_MARK));
      notices.splice(at, 1);
      anchors.splice(at, 1);
      lines.splice(at, 1);
      changed = true;
      if (!alone) return undefined;
      anchors.splice(at - 1, 1);
      lines.splice(at - 1, 1);
      return notices.splice(at - 1, 1)[0];
    };
    for (const [name, text] of changes.rows) {
      const line = WAITING_MARK + text;
      const shown = rows.get(name);
      const at = shown === undefined ? -1 : notices.lastIndexOf(shown);
      rows.set(name, line);
      if (at < 0) {
        // The row of a wait that began stands under the command that began it. One put back on a screen that lost
        // it, as /new and /undo leave one, is not what the command of that moment left.
        this.addNotice(line, !waited.has(name));
        changed = true;
      } else if (shown !== line) {
        notices[at] = line;
        changed = true;
      }
    }
    const here = this.noticeAnchor();
    // A server whose own sign-in ended before the servers that take it: their lines go under its line
    const ended = [...changes.ended].sort(
      (a, b) => Number(a.under !== undefined) - Number(b.under !== undefined),
    );
    for (const { name, under, text, failed } of ended) {
      const shown = rows.get(name);
      const at = shown === undefined ? -1 : notices.lastIndexOf(shown);
      rows.delete(name);
      if (text === undefined) {
        if (at >= 0) take(at);
        continue;
      }
      const line = (failed ? '✖ ' : DONE_MARK) + text;
      changed = true;
      if (under === undefined) {
        if (at >= 0 && anchors[at] === here) notices[at] = line;
        else {
          // The conversation has gone on: the row is taken away, with the command that began the wait when the row
          // was all it left, and both are said where the person reads now
          const command = at >= 0 ? take(at) : undefined;
          if (command !== undefined) this.addNotice(command, false);
          this.addNotice(line, false);
        }
        if (!failed) tails.set(name, line);
        continue;
      }
      const tail = tails.get(under);
      const above = tail === undefined ? -1 : notices.lastIndexOf(tail);
      if (above >= 0 && anchors[above] === here) {
        notices.splice(above + 1, 0, line);
        anchors.splice(above + 1, 0, anchors[above]);
        lines.splice(above + 1, 0, undefined);
      } else this.addNotice(line, false);
      if (!failed) tails.set(under, line);
    }
    // A row for a wait that is over, as a screen brought back by /undo has it, and a second row for the same wait
    const live = new Set(rows.values());
    for (let at = notices.length - 1; at >= 0; at--) {
      const notice = notices[at]!;
      if (!isSignInRow(notice) || live.delete(notice)) continue;
      // Where the command above the row went with it, the next notice to look at is the one before both
      if (take(at) !== undefined) at--;
    }
    if (changed) this.repaint();
  }
  /** Says which servers did not connect as the session began, once in it and in the words of /reload. */
  private noticeFailedServers(view: SessionView): void {
    if (view.serversSaid !== undefined || !view.runtime) return;
    view.serversSaid = mcpFailedLine(view.runtime.mcp.status);
    if (view.serversSaid) this.addNotice('✖ ' + view.serversSaid, false);
  }
  private maybePromptHubRelogin(view: SessionView): void {
    const runtime = view.runtime;
    if (this.ended || !runtime || runtime.isClosing) return;
    const row = runtime.mcp.status.find((item) => item.name === HUB_SERVER);
    const username = row?.loginRequired?.username;
    if (!row || !username) return;
    if (view.hubReloginRunning || view.hubReloginRow === row) return;
    view.hubReloginRow = row;
    view.hubReloginRunning = true;
    const ac = new AbortController();
    void view.interactions
      .run(
        () =>
          this.inView(view, () =>
            this.promptHubRelogin(view, row.connection, username, ac.signal),
          ),
        ac.signal,
      )
      .catch(() => {})
      .finally(() => {
        view.hubReloginRunning = false;
      });
  }
  private async promptHubRelogin(
    view: SessionView,
    connectionUrl: string,
    username: string,
    signal: AbortSignal,
  ): Promise<void> {
    const runtime = view.runtime;
    if (!runtime || runtime.isClosing || signal.aborted) return;
    let origin = connectionUrl;
    try {
      origin = new URL(connectionUrl).origin;
    } catch {
      // Keep original connection label when non-URL.
    }
    this.addNotice(
      `Hub sign-in expired (HTTP 401) for ${username}. Enter your password to reconnect in place without losing this session.`,
    );
    const password = await this.showCard(
      new SecretCard(
        `Hub sign-in required (HTTP 401)\nUser name: ${username} (prefilled)\nHub: ${origin}\nEnter password:`,
        true,
      ),
      signal,
    );
    if (!password) {
      this.addNotice(
        'Hub re-login cancelled. Use /hub login to sign in again when ready.',
      );
      return;
    }
    let signedIn = false;
    try {
      // Through the certificates he trusted, as the sign-in at /hub is: a Hub that signs itself reached by its fingerprint
      const outcome = await loginToHub({
        addressOrEndpoint: connectionUrl,
        username,
        password,
        fetcher: tlsAwareFetch({ home: this.home }),
        signal,
      });
      signedIn = true;
      const serverKey = new URL(outcome.endpoint).href;
      if (outcome.kind === 'must_change_password') {
        forgetAuthorization(this.home, serverKey);
        this.addNotice(
          `${outcome.message} Opening browser sign-in to change your password…`,
        );
        await runtime.reloadMcpServer(HUB_SERVER);
        return;
      }
      savePluginLoginTokens(this.home, serverKey, outcome.session);
      // What the Hub lists now: the entries of its components follow, as when it was connected
      const listed = await hubComponentsAt(
        serverKey,
        tlsAwareFetch({ home: this.home }),
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      );
      if (listed)
        saveSettingsChange(this.home, (saved) => {
          syncHubComponents(saved, serverKey, listed.components);
        });
      await runtime.reloadMcpServer(HUB_SERVER);
      const hub = runtime.mcp.status.find((item) => item.name === HUB_SERVER);
      if (runtime.mcp.isConnected(HUB_SERVER))
        this.addNotice(
          `Hub reconnected as ${outcome.session.username}. Session preserved.`,
        );
      else
        this.addNotice(
          `Signed in to the Hub as ${outcome.session.username}, but it is not connected: ${hub?.error ?? 'no longer configured'}`,
          true,
        );
      if (listed?.leftOut.length)
        this.addNotice(
          `Hub components left out: ${listed.leftOut.join('; ')}.`,
        );
    } catch (error) {
      this.addNotice(
        `Hub re-login failed: ${error instanceof Error ? error.message : String(error)}. Run /hub login to try again.`,
        true,
        signedIn || signal.aborted ? undefined : 'sign_in_failed',
      );
    }
  }
  private askChoice(
    title: string,
    body: string,
    options: string[],
    signal?: AbortSignal,
  ): Promise<string> {
    return this.dialog({ title, body, options, focus: 0 }, signal);
  }
  // A card takes the frame: the draft (text and cursor) is set aside and comes back when
  // the card ends, whatever it was answered with; a list would compete for keys, so it closes.
  private dialog<T = string>(
    state: NonNullable<ScreenState['dialog']>,
    signal?: AbortSignal,
  ): Promise<T> {
    const view = this.view;
    const screen = view.state;
    if (view.pending)
      return Promise.reject(new Error('another question is waiting'));
    if (signal?.aborted) return Promise.reject(signal.reason);
    // An open list is hidden while the card is up and given back after.
    const list = screen.picker;
    screen.picker = undefined;
    view.parked.park(screen);
    // An attached console gives its keys to any card that is not the handoff's own
    this.detachForCard(state);
    screen.dialog = state;
    screen.planFocused = false;
    screen.waiting = true;
    return new Promise<T>((resolve, reject) => {
      const close = (): void => {
        view.pending = undefined;
        screen.dialog = undefined;
        view.suspendedDialog = undefined;
        screen.waiting = false;
        screen.picker ??= list;
        view.parked.restore(screen);
        this.repaint();
      };
      const abort = (): void => {
        close();
        reject(signal?.reason || new Error('Interrupted'));
      };
      view.pending = {
        complete: (answer) => {
          signal?.removeEventListener('abort', abort);
          close();
          resolve(answer as T);
        },
        abort,
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.repaint();
    });
  }
  /**
   * Circle hands the person the browser window; the card stays until they continue, or in
   * auto mode until the page moves on.
   */
  private async handBrowser(reason: string, signal: AbortSignal) {
    const auto = this.runtime?.mode === 'auto';
    await this.askChoice(
      'browser',
      [
        `Circle hands you the browser${reason ? `: ${reason}` : ''}`,
        `Use the browser window. Circle does not see what you do there; it learns where the tabs went, never what you typed. ${auto ? 'Circle goes on by itself once the page moves on, or choose continue.' : 'When you are done, choose continue.'}`,
      ].join('\n'),
      ['continue'],
      signal,
    );
  }
  // A device console the model hands over: the page opens on it, attached, so the
  // person is typing on the device at once; the card below waits, and only ctrl+] gives
  // the keys to the card. Unlike every other card this one does not drop the page.
  private async handTerminal(
    name: string,
    reason: string,
    signal: AbortSignal,
  ): Promise<void> {
    const manager = this.terminalManager;
    const conversation = this.runtime?.session.id ?? '';
    if (!manager) return;
    const one = manager
      .views(conversation)
      .find((view) => view.name === name || view.id === name);
    const session = one ? manager.session(conversation, one.id) : undefined;
    if (!session) return;
    this.openTerminalPage(session.id);
    this.attachTerminal(true);
    const spec = {
      title: 'terminal',
      body: [
        `Circle hands you ${name}${reason ? `: ${reason}` : ''}`,
        'Type on the device. ctrl+] gives the keys to this card; when you are done, choose continue.',
      ].join('\n'),
      options: ['continue'],
      focus: 0,
    };
    this.view.handoffDialog = spec;
    try {
      await this.dialog<string>(spec, signal);
    } finally {
      this.view.handoffDialog = undefined;
    }
    manager.detach(conversation, session.id);
  }
  /** A device whose host key nobody has trusted: only the person decides. */
  private async confirmHostKey(
    approval: TerminalApproval,
    signal: AbortSignal,
  ): Promise<'once' | 'always' | 'reject' | 'auto'> {
    // auto mode answers for once, never for good, as it passes a certificate warning
    if (this.runtime?.policy.mode(this.runtime.session.id) === 'auto')
      return 'auto';
    const choice = await this.askChoice(
      'host key',
      [
        `Circle wants to log in to ${approval.host}, whose host key nobody has trusted:`,
        `  ${approval.keyType || 'unknown type'}  ${approval.fingerprint}`,
        'A host key is how you know the device is the one you mean; a wrong one means someone else is answering.',
      ].join('\n'),
      [
        'connect once',
        ...(approval.privateHost ? ['trust for good'] : []),
        'reject',
      ],
      signal,
    );
    if (choice === 'trust for good') return 'always';
    if (choice === 'connect once') return 'once';
    return 'reject';
  }
  /** The person opens a console's page from /terminals or a handoff. */
  private openTerminalPage(id: string): void {
    const manager = this.terminalManager;
    const conversation = this.runtime?.session.id ?? '';
    const session = manager?.session(conversation, id);
    if (!session) return;
    // Pages are exclusive: opening a terminal leaves the job and subagent pages
    this.agents.clear();
    this.state.agentDetail = undefined;
    this.state.jobDetail = undefined;
    this.state.find = undefined;
    this.state.terminalDetail = session;
    this.state.terminalAttached = false;
    this.state.scroll = 0;
    this.repaint();
  }
  /** The person takes or gives back the keys of the page they are looking at. */
  private attachTerminal(attach: boolean): boolean {
    const manager = this.terminalManager;
    const detail = this.state.terminalDetail;
    const conversation = this.runtime?.session.id ?? '';
    if (!manager || !detail) return false;
    if (attach) {
      if (!manager.attach(conversation, detail.id)) return false;
      this.state.terminalAttached = true;
    } else {
      // ctrl+] during a handoff only returns the keys to the card: the model still
      // waits, and the handoff is answered with continue on the card itself
      if (detail.held === 'attach') manager.detach(conversation, detail.id);
      this.state.terminalAttached = false;
    }
    this.state.scroll = 0;
    this.repaint();
    return true;
  }
  /** /terminals' ctrl+d: a person's disconnect, not the model's. */
  private async cutTerminal(id: string): Promise<void> {
    const manager = this.terminalManager;
    const conversation = this.runtime?.session.id ?? '';
    if (!manager) return;
    await manager
      .request(
        conversation,
        'disconnect',
        { session: id },
        AbortSignal.timeout(5000),
      )
      .catch((error) => this.fail(error));
  }
  /** /terminals' enter on a profile: connect now and open the page; the host key still asks. */
  private async connectTerminalProfile(name: string): Promise<void> {
    const manager = this.terminalManager;
    const conversation = this.runtime?.session.id ?? '';
    if (!manager) return;
    const stop = new AbortController();
    let result = await manager
      .request(conversation, 'connect', { profile: name }, stop.signal)
      .catch((error) => {
        this.fail(error);
        return undefined;
      });
    for (let round = 0; result?.approval && round < 8; round++) {
      const answer = await this.inView(this.view, () =>
        this.confirmHostKey(result!.approval!, stop.signal),
      ).catch(() => 'reject' as const);
      if (answer === 'reject') {
        await manager.request(
          conversation,
          'decline-host-key',
          { token: result!.approval!.token },
          stop.signal,
        );
        this.flash('Not connected');
        return;
      }
      result = await manager.request(
        conversation,
        'connect',
        {
          profile: name,
          approval: {
            token: result!.approval!.token,
            scope: answer === 'always' ? 'always' : 'once',
          },
        },
        stop.signal,
      );
    }
    if (!result) return;
    const one = manager
      .views(conversation)
      .find((view) => view.name === name && view.state === 'ready');
    if (one) this.openTerminalPage(one.id);
    this.notice(`Connected ${name}`);
  }
  /** A card that is not the handoff's own takes the keys: leave attach and the page. */
  private detachForCard(state: NonNullable<ScreenState['dialog']>): void {
    if (!this.state.terminalAttached) return;
    if (state === this.view.handoffDialog) return;
    this.attachTerminal(false);
    this.state.terminalDetail = undefined;
  }
  // While attached, and nothing else holds the keyboard — no card, no list, no secret
  // box — typed keys and pastes are the device's. The handoff card is the one card that
  // may sit over an attached console without taking its keys.
  private canTypeToTerminal(): boolean {
    if (!this.state.terminalAttached || !this.state.terminalDetail)
      return false;
    if (this.state.picker) return false;
    if (this.view.secretReady) return false;
    const dialog = this.state.dialog;
    return !dialog || dialog === this.view.handoffDialog;
  }
  private typeToTerminal(bytes: string): void {
    const detail = this.state.terminalDetail;
    if (!detail || !bytes) return;
    this.terminalManager?.input(
      this.runtime?.session.id ?? '',
      detail.id,
      bytes,
    );
  }
  /** The open /terminals list follows the consoles, as the jobs list follows jobs. */
  private refreshTerminalsList(): void {
    const open = this.terminalsList;
    if (!open) return;
    if (this.state.picker === open.list) {
      if (!open.list.asking) open.list.setItems(open.rows());
    } else if (!this.state.dialog) this.terminalsList = undefined;
  }
  /** What only the person decides in the browser: files for a page or from it, or passing a warning. */
  private async confirmBrowser(
    approval: BrowserApproval,
    signal: AbortSignal,
  ): Promise<'once' | 'always' | 'reject' | 'auto'> {
    // Auto mode passes a warning and gives files without asking
    const auto = this.runtime?.policy.mode(this.runtime.session.id) === 'auto';
    if (approval.kind === 'certificate')
      return auto ? 'auto' : this.confirmCertificate(approval, signal);
    if (approval.kind === 'coordinate') {
      if (auto) return 'auto';
      const choice = await this.askChoice(
        'browser click',
        [
          approval.origin,
          `target: ${approval.element}`,
          `coordinates: ${approval.x}, ${approval.y}`,
          approval.destructive
            ? 'this target may delete content'
            : 'this target has no confirmed action',
        ].join('\n'),
        ['allow once', 'reject'],
        signal,
      );
      return choice === 'allow once' ? 'once' : 'reject';
    }
    if (approval.kind === 'download') {
      // auto mode keeps what the model downloads; the other modes ask once per site
      if (auto) return 'once';
      const always = 'allow downloads from this site for this session';
      const choice = await this.askChoice(
        'download',
        [
          'Circle downloaded files: keep them?',
          `site: ${approval.site || 'unknown'}`,
          ...approval.files.map(
            (file) => `${file.name} · ${sizeText(file.size)}`,
          ),
        ].join('\n'),
        ['keep', always, 'discard'],
        signal,
      );
      return choice === 'keep'
        ? 'once'
        : choice === always
          ? 'always'
          : 'reject';
    }
    if (auto) return 'once';
    const choice = await this.askChoice(
      'upload',
      [
        'Circle wants to give the page these files',
        `site: ${approval.origin || 'unknown'}`,
        `field: ${approval.element}`,
        ...approval.files.map(
          (file) => `${file.name} · ${sizeText(file.size)} · ${file.path}`,
        ),
      ].join('\n'),
      ['allow', 'reject'],
      signal,
    );
    return choice === 'allow' ? 'once' : 'reject';
  }
  /** The model clicked proceed on the browser's certificate warning: only the person decides. */
  private async confirmCertificate(
    approval: CertificateApproval,
    signal: AbortSignal,
  ): Promise<'once' | 'always' | 'reject'> {
    const always = 'always trust this certificate on this host';
    const choice = await this.askChoice(
      'certificate',
      [
        "Circle wants to go past the browser's certificate warning",
        `site: ${approval.url}`,
        `issued to: ${approval.subject || 'unknown'}`,
        `issued by: ${approval.issuer || 'unknown'}`,
        ...(approval.validExpiry
          ? [
              `valid until: ${new Date(approval.validExpiry * 1000).toLocaleDateString('sv')}`,
            ]
          : []),
        `sha256: ${approval.fingerprint || 'unknown'}`,
      ].join('\n'),
      [
        'allow once',
        ...(approval.privateHost && approval.fingerprint ? [always] : []),
        'reject',
      ],
      signal,
    );
    return choice === 'allow once'
      ? 'once'
      : choice === always
        ? 'always'
        : 'reject';
  }
  private async approve(
    call: ToolCall,
    signal: AbortSignal,
    origin = '',
  ): Promise<ApprovalDecision> {
    const runtime = this.runtime!;
    let folders: Map<string, string | null> | undefined;
    // A knowledge card names folders by path: read once from the current local snapshot.
    const knowledgePath = (directory: string): string | undefined => {
      try {
        folders ??= new KnowledgeService(runtime.options.home).withStore((s) =>
          s.head ? s.graph(s.head).paths : new Map(),
        );
      } catch {
        folders = new Map();
      }
      return folders.get(directory) ?? undefined;
    };
    return this.showCard(
      new ApprovalCard(
        approvalRequest(
          call,
          runtime.policy.review(call.name, call.args),
          (path) => runtime.sandbox.resolvePath(path),
          origin,
          knowledgePath,
        ),
      ),
      signal,
    );
  }
  private handle(event: InputEvent): void {
    if (this.ended || this.leaving || this.externalEditor) return;
    this.theme.feed(event);
    if (event.type === 'color' || event.type === 'scheme') return;
    if (event.type === 'mouse') {
      // Motion with no button: what is under the mouse lights up, nothing else happens.
      if (event.action === 'move' && event.button !== 0) {
        this.hover(event);
        return;
      }
      if (
        event.action === 'press' &&
        event.button === 0 &&
        !this.state.dialog &&
        !this.state.picker
      ) {
        const top = this.frameRows.findIndex((row) =>
          /^┌.*Plan \d+\//.test(stripAnsi(row)),
        );
        const bottom =
          top < 0
            ? -1
            : this.frameRows.findIndex(
                (row, index) => index > top && stripAnsi(row).startsWith('└'),
              );
        this.state.planFocused =
          top >= 0 && event.y >= top && event.y <= bottom;
        if (this.state.planFocused) {
          this.agents.clear();
          this.state.find = undefined;
          if (this.history.query !== undefined) {
            this.history.endSearch(false);
            this.state.historySearch = undefined;
          }
          this.repaint();
          return;
        }
      }
      const link = this.state.promptLink;
      if (
        link &&
        !this.state.dialog &&
        !this.state.picker &&
        event.action === 'press' &&
        event.button === 0 &&
        event.y === link.row
      ) {
        this.state.scroll = Math.max(
          1,
          (this.state.viewport?.total ?? 0) -
            (this.state.viewport?.height ?? 0) -
            link.start,
        );
        this.state.promptAnchor = {
          id: link.id,
          offset: 0,
          scroll: this.state.scroll,
        };
        this.repaint();
        return;
      }
      if (this.workflowClick(event)) return;
      if (this.pageButton(event)) return;
      if (this.stripClick(event)) return;
      if (this.selectionMouse(event)) return;
      if (
        event.action === 'press' &&
        event.button === 0 &&
        /^ . Agent\(/.test(stripAnsi(this.frameRows[event.y] ?? '')) &&
        this.state.subagents?.length
      ) {
        const open = (id: string): void => {
          this.agents.open(id);
          this.state.scroll = 0;
          this.repaint();
        };
        const child = this.state.taskLinks?.get(event.y);
        if (child) open(child);
        else if (this.state.subagents.length === 1)
          open(this.state.subagents[0]!.id);
        else
          this.picker(
            'Task details',
            this.state.subagents.map((agent) => ({
              key: agent.id,
              label: `${agent.name} · ${agent.state}`,
              meta: agentTitle(agent),
            })),
            async (item) => {
              open(item.key);
            },
          );
      }
      const strip = this.state.stripAgents;
      if (this.workflowWheel(event)) {
        // The page accumulates scroll offsets until the batch is painted.
      } else if (
        event.action === 'wheel' &&
        strip?.scrollable &&
        event.y >= strip.row - 1 &&
        event.y < strip.row - 1 + strip.rows
      ) {
        // Move one agent at a time, including multiple reports in a single read.
        this.scrollStrip(event.button === 0 ? -1 : 1);
      } else if (event.action === 'wheel') {
        const { scroll, planStart } = this.state;
        const top = this.frameRows.findIndex((row) =>
          /^┌.*Plan \d+\//.test(stripAnsi(row)),
        );
        const bottom =
          top < 0
            ? -1
            : this.frameRows.findIndex(
                (row, index) => index > top && stripAnsi(row).startsWith('└'),
              );
        if (
          top >= 0 &&
          event.y >= top &&
          event.y <= bottom &&
          !this.state.dialog
        ) {
          this.plan.scroll(event.button === 0 ? -1 : 1);
          this.state.planStart = this.plan.start;
        } else this.scrollBy(event.button === 0 ? 3 : -3);
        // Turned on at the end of what it moves, the wheel changes nothing to draw.
        if (scroll === this.state.scroll && planStart === this.state.planStart)
          return;
      }
      // Selections collect rows as they leave the screen, one frame at a time.
      if (
        event.action === 'wheel' &&
        this.wheelBatch &&
        !hasSelection(this.selection.state)
      ) {
        this.wheelPending = true;
        return;
      }
      this.repaint();
      return;
    }
    if (event.type === 'switch') {
      if (this.runtime)
        void this.changeSession(event.id).then(
          () => this.repaint(),
          (error) => this.fail(error),
        );
      return;
    }
    if (event.type === 'upload') {
      this.setDraft(this.state.draft + ' @' + event.filename);
      this.repaint();
      return;
    }
    // a key or paste for the draft: a card that arrives now waits until typing pauses
    if (!this.state.dialog) this.interactions.typed();
    if (event.type === 'paste') {
      // Attached to a device: what you paste is what the console gets
      if (this.canTypeToTerminal()) {
        this.typeToTerminal(event.text);
        this.repaint();
        return;
      }
      this.state.planFocused = false;
      if (this.state.picker && this.state.picker.options.search !== false)
        this.state.picker.paste(event.text);
      else if (this.state.find && !this.state.dialog) {
        this.state.find.query += event.text;
        this.state.find.retype();
      } else if (this.history.query !== undefined && !this.state.dialog) {
        const match = this.history.update(this.history.query + event.text);
        if (match !== undefined) this.setDraft(match);
        this.state.historySearch = {
          query: this.history.query!,
          match: match !== undefined,
        };
      } else if (
        this.card instanceof ApprovalCard &&
        this.card.explaining &&
        this.state.dialog
      ) {
        this.composer.paste(event.text);
        this.composer.update();
        this.publishExplain(this.card);
      } else if (this.card && this.state.dialog) {
        this.card.paste(event.text);
        this.state.dialog = this.card.state();
      } else if (this.state.dialog?.input !== undefined)
        this.state.dialog.input += event.text;
      else if (!this.state.dialog) {
        // A page that takes the keys would keep enter too: what is pasted is for the box under it
        this.state.workflowPage = undefined;
        this.state.jobDetail = undefined;
        // Files dragged onto the terminal arrive as their paths. An empty paste reads the
        // clipboard's picture, as ctrl+v does.
        const files = pastedFiles(event.text);
        if (files) this.attachFiles(files);
        else if (!event.text)
          void this.pasteImage().catch((error) => this.fail(error));
        else {
          this.composer.paste(event.text);
          this.composer.update();
        }
      }
      this.repaint();
      return;
    }
    const key = this.remap[event.key] || event.key;
    const char = event.char;
    if (key === 'alt+s' && this.runtime) {
      // Leaving the view never leaves a console held by its keys
      if (this.state.terminalAttached) this.attachTerminal(false);
      this.view.suspendedDialog ??= this.state.dialog;
      this.state.dialog = undefined;
      void this.command('resume', '').catch((error) => this.fail(error));
      return;
    }
    // Attached: every key goes to the device, and only ctrl+] comes back. Ctrl+C with
    // it goes to the console, not the turn: leaving is ctrl+], then ctrl+c as ever.
    if (this.canTypeToTerminal()) {
      if (key === 'ctrl+]') {
        this.attachTerminal(false);
        return;
      }
      this.typeToTerminal(terminalKeyBytes(key, char));
      this.repaint();
      return;
    }
    if (
      !this.state.dialog &&
      !this.state.picker &&
      !this.state.agentDetail &&
      !this.state.jobDetail &&
      !this.state.terminalDetail
    ) {
      if (key === 'alt+p' && planVisible(this.state.todos)) {
        this.state.planFocused = !this.state.planFocused;
        this.agents.clear();
        this.state.find = undefined;
        if (this.history.query !== undefined) {
          this.history.endSearch(false);
          this.state.historySearch = undefined;
        }
        this.flash(
          this.state.planFocused ? 'plan · esc returns to input' : 'input',
        );
        this.repaint();
        return;
      }
      if (this.state.planFocused) {
        if (key === 'up' || key === 'down') {
          this.plan.scroll(key === 'up' ? -1 : 1);
          this.repaint();
          return;
        }
        this.state.planFocused = false;
        if (key === 'escape') {
          this.repaint();
          return;
        }
      }
    }
    if (!this.state.dialog && !this.state.picker && this.state.find) {
      const find = this.state.find;
      if (['escape', 'ctrl+c', 'ctrl+f'].includes(key))
        this.state.find = undefined;
      else if (['enter', 'down', 'shift+enter', 'up'].includes(key))
        find.next(key === 'up' || key === 'shift+enter');
      else if (key === 'backspace' || char) {
        find.query =
          key === 'backspace'
            ? Array.from(find.query).slice(0, -1).join('')
            : find.query + char;
        find.retype();
      }
      this.repaint();
      return;
    }
    if (
      !this.state.dialog &&
      !this.state.picker &&
      this.history.query !== undefined
    ) {
      if (key === 'escape' || key === 'ctrl+c') {
        this.setDraft(this.history.endSearch(true));
        this.state.historySearch = undefined;
        this.repaint();
        return;
      }
      if (key === 'ctrl+r' || key === 'backspace' || char) {
        const query =
          key === 'backspace'
            ? Array.from(this.history.query).slice(0, -1).join('')
            : this.history.query + char;
        const match =
          key === 'ctrl+r' ? this.history.next() : this.history.update(query);
        if (match !== undefined) this.setDraft(match);
        this.state.historySearch = {
          query: this.history.query!,
          match: match !== undefined,
        };
        this.repaint();
        return;
      }
      this.history.endSearch(false);
      this.state.historySearch = undefined;
      // The search's row under the box goes too: scrolled back, the next edit draws that first
      this.drawnInRead = false;
    }
    if (!this.state.dialog && !this.state.picker && key === 'ctrl+f') {
      this.state.find = new TranscriptFind();
      this.repaint();
      return;
    }
    if (!this.state.dialog && !this.state.picker && key === 'ctrl+r') {
      const match = this.history.beginSearch(this.state.draft);
      if (match !== undefined) this.setDraft(match);
      this.state.historySearch = {
        query: this.history.query!,
        match: match !== undefined,
      };
      this.repaint();
      return;
    }
    if (!this.state.dialog && !this.state.picker && this.selection.key(key))
      return;
    // A workflow run's page keeps its keys, as the job page does: the arrows move through its
    // phases or a phase's agents, enter opens the agents, tab changes which of them are listed,
    // what is typed searches them, the page keys scroll, ctrl+k stops, esc goes back. The
    // folds (ctrl+o, ctrl+t), ctrl+l, ctrl+c and ctrl+z are as anywhere.
    if (
      this.state.workflowPage &&
      !this.state.dialog &&
      !this.state.picker &&
      !['ctrl+c', 'ctrl+z', 'ctrl+o', 'ctrl+t', 'ctrl+l'].includes(key)
    ) {
      this.workflowKey(key, char);
      this.repaint();
      return;
    }
    const agentIds = (): string[] =>
      (this.state.subagents ?? [])
        .filter(
          (agent) =>
            this.agents.detail ||
            ['running', 'waiting'].includes(agent.state) ||
            agent.id === this.agents.selected,
        )
        .map((agent) => agent.id);
    if (
      !this.state.dialog &&
      !this.state.picker &&
      !this.state.jobDetail &&
      this.agents.handle(key, char, agentIds(), this.state.draft)
    ) {
      this.state.scroll = 0;
      this.state.stripStart = undefined;
      this.repaint();
      return;
    }
    // A subagent's record you are reading keeps its keys while a card waits under it: esc
    // and backspace leave the record, ← → move between subagents, the page keys scroll it.
    // Any other key only leaves the record, so a key meant for the page never answers the
    // card. ctrl+c still stops the turn.
    if (
      this.agents.detail &&
      this.state.dialog &&
      !this.state.picker &&
      key !== 'ctrl+c'
    ) {
      const page = Math.max(1, this.state.view?.rows ?? 1);
      if (key === 'pageup' || key === 'pagedown')
        this.scrollBy(key === 'pageup' ? page : -page);
      else if (key === 'home')
        this.state.scroll = this.state.view?.maxScroll ?? 0;
      else if (key === 'end') this.state.scroll = 0;
      else {
        // back to the conversation: the card has the keys now, not the strip
        if (key === 'left' || key === 'right')
          this.agents.handle(key, '', agentIds(), '');
        else this.agents.clear();
        this.state.scroll = 0;
      }
      this.repaint();
      return;
    }
    // The job page keeps its keys; ctrl+c and ctrl+z work there as anywhere
    if (
      this.state.jobDetail &&
      !this.state.dialog &&
      key !== 'ctrl+c' &&
      key !== 'ctrl+z'
    ) {
      const job = this.state.jobDetail;
      const owner = this.view;
      const runtime = this.runtime!;
      if (key === 'escape') {
        this.state.jobDetail = undefined;
        void this.command('jobs', '');
      } else if (key === 'ctrl+k')
        void (async () => {
          if (job.status === 'running') {
            if (
              (await this.askChoice(`stop ${job.id}`, job.title, [
                'stop job',
                'keep running',
              ])) === 'stop job'
            )
              await runtime.jobs.stop(job.id, 'user');
          } else {
            runtime.jobs.remove(job.id);
            owner.state.jobDetail = undefined;
            await this.inView(owner, () => this.command('jobs', ''));
          }
          this.repaint();
        })().catch((error) => this.fail(error));
      else if (key === 'ctrl+b') this.runtime?.jobs.backgroundForeground();
      this.repaint();
      return;
    }
    // The terminal page, while you look at it and have not attached: the page keys
    // scroll, enter attaches, ctrl+d cuts, esc leaves; ctrl+c and ctrl+z are as anywhere.
    if (
      this.state.terminalDetail &&
      !this.state.terminalAttached &&
      !this.state.dialog &&
      !this.state.picker &&
      key !== 'ctrl+c' &&
      key !== 'ctrl+z'
    ) {
      const detail = this.state.terminalDetail;
      const owner = this.view;
      const page = Math.max(1, this.state.view?.rows ?? 1);
      if (key === 'escape') {
        owner.state.terminalDetail = undefined;
        owner.state.scroll = 0;
        this.repaint();
        return;
      }
      if (key === 'enter' || key === 'a') {
        if (!this.attachTerminal(true))
          this.inView(owner, () => this.flash('nothing to attach'));
        return;
      }
      if (key === 'ctrl+d')
        void (async () => {
          if (detail.state === 'ready') {
            if (
              (await this.askChoice(
                `cut ${detail.id}`,
                `${detail.name} · ${detail.transport} ${detail.target}`,
                ['disconnect', 'keep'],
              )) === 'disconnect'
            )
              await this.cutTerminal(detail.id);
          } else {
            owner.state.terminalDetail = undefined;
            await this.inView(owner, () => this.command('terminals', ''));
          }
          this.inView(owner, () => this.repaint());
        })().catch((error) => this.fail(error));
      else if (key === 'pageup' || key === 'pagedown')
        this.scrollBy(key === 'pageup' ? page : -page);
      else if (key === 'home')
        this.state.scroll = this.state.view?.maxScroll ?? 0;
      else if (key === 'end') this.state.scroll = 0;
      else {
        // any other key only leaves the page
        owner.state.terminalDetail = undefined;
      }
      this.repaint();
      return;
    }
    if (this.state.dialog) {
      if (key === 'ctrl+c' && this.backgroundCard) {
        // Not an answer: it stops the turn, or leaves on a second press; the card stays.
        this.ctrlC();
        this.repaint();
        return;
      }
      const dialog = this.state.dialog;
      if (this.card) {
        // Reject and explain is the composer: esc returns to the options and keeps
        // the draft, enter rejects (empty is plain), and a /command runs.
        if (this.card instanceof ApprovalCard && this.card.explaining) {
          this.explainKey(this.card, key, char);
          this.repaint();
          return;
        }
        const result = this.card.handle(key, char);
        if (this.card instanceof ApprovalCard && this.card.explaining) {
          this.composer.set(this.card.draft);
          this.composer.update();
          this.publishExplain(this.card);
          this.repaint();
          return;
        }
        if (result === 'pass') {
          // not the card's business: ctrl+c stops the turn, page keys scroll
          if (key === 'ctrl+c' && this.runtime?.busy) this.ctrlC();
          else if (key === 'pageup' || key === 'pagedown') {
            const page = Math.max(1, (process.stdout.rows || 24) - 8);
            this.scrollBy(key === 'pageup' ? page : -page);
          }
        } else if (result) this.pending?.complete(result.answer);
        else this.state.dialog = this.card.state();
        this.repaint();
        return;
      }
      if (key === 'escape' || key === 'ctrl+c')
        this.pending?.complete(dialog.options.at(-1) || '');
      else if (dialog.input !== undefined) {
        if (key === 'enter') this.pending?.complete(dialog.input);
        else if (key === 'backspace')
          dialog.input = Array.from(dialog.input).slice(0, -1).join('');
        else if (char && !key.startsWith('ctrl+') && !key.startsWith('alt+'))
          dialog.input += char;
      } else if (key === 'up' || key === 'down')
        dialog.focus =
          (dialog.focus + (key === 'up' ? -1 : 1) + dialog.options.length) %
          dialog.options.length;
      else if (key === 'enter')
        this.pending?.complete(dialog.options[dialog.focus] || '');
      else if (/^[1-9]$/.test(key) && dialog.options[Number(key) - 1])
        this.pending?.complete(dialog.options[Number(key) - 1]!);
      else if (key === 'y') this.pending?.complete(dialog.options[0] || '');
      else if (key === 'n') this.pending?.complete(dialog.options.at(-1) || '');
      this.repaint();
      return;
    }
    // Every key goes to an open list; it leaves ctrl+c and ctrl+d to the session unless it
    // asks for something or uses them, and a list without a search leaves the keys it does
    // not use.
    if (this.state.picker?.handle(key, char)) {
      this.repaint();
      return;
    }
    if (key === 'ctrl+d' && !this.state.draft) {
      this.exit(0);
      return;
    }
    // alt+k, not ctrl+s: ctrl+s is XOFF and freezes a terminal that has ixon on.
    // Idle presses do nothing; a waiting request opens its card.
    if (key === 'alt+k') {
      const request = listPending(this.home)[0];
      if (request)
        void this.enterSecret(request, new AbortController().signal).catch(
          (error) => this.fail(error),
        );
      return;
    }
    if (this.composer.completionKey(key)) {
      this.repaint();
      return;
    }
    if (key === 'ctrl+c') {
      if (this.state.draft && !this.runtime?.busy) {
        // What you typed is cleared but stays in the history
        this.jobWake.snooze();
        this.remember(this.state.draft);
        this.composer.clear();
        this.discardUnsentImages(this.view, this.view.stashedImages);
        this.lastCtrlC = 0;
      } else this.ctrlC();
    } else if (key === 'ctrl+z') {
      this.suspend();
      return;
    } else if (key === 'escape') {
      this.jobWake.snooze();
      if (this.runtime?.busy) this.interrupt();
      else if (this.state.draft) {
        // One esc is not enough to throw the draft away. The second clears it,
        // and ctrl+y puts that draft back.
        // The hint stays for the flash (1.8s). A second esc in that time clears.
        if (Date.now() - this.lastEscape < 1800) {
          const draftImages = this.pastedPathsIn(
            this.composer.pastesOf(this.state.draft),
            this.state.draft,
          );
          const nextStashed = new Set(
            [...(this.view.unsentImages ?? [])].filter((path) =>
              draftImages.has(path),
            ),
          );
          this.composer.stashClear();
          this.view.stashedImages = nextStashed.size ? nextStashed : undefined;
          this.discardUnsentImages(this.view, nextStashed);
          this.flash('cleared · ctrl+y restores');
          this.lastEscape = 0;
        } else {
          this.lastEscape = Date.now();
          this.flash('press esc again to clear · ctrl+y restores');
        }
      } else if (this.runtime?.interruptGoal()) {
        this.lastEscape = 0;
      } else if (this.whatsNew && this.transcriptIsHome()) {
        this.dismissNotice();
      } else if (
        Date.now() - this.lastEscape < 500 &&
        this.settings.double_escape !== 'none'
      ) {
        this.lastEscape = 0;
        void this.command(this.settings.double_escape, '');
      } else this.lastEscape = Date.now();
    } else if (key === 'ctrl+b') {
      const count = this.runtime?.jobs.backgroundForeground() ?? 0;
      this.flash(
        count === 1
          ? 'Moved to the background'
          : count
            ? `${count} commands moved to the background`
            : this.runtime?.busy &&
                this.state.subagents?.some(
                  (agent) => !agent.background && agent.state === 'running',
                )
              ? "Subagents can't move to the background"
              : 'Nothing to move',
      );
    } else if (key === 'ctrl+o') {
      this.state.showTools = !this.state.showTools;
      if (this.state.flashLine) this.repaint();
      else this.flash(this.state.showTools ? 'Tools expanded' : 'Tools folded');
    } else if (key === 'ctrl+t') {
      this.state.thinkingExpanded = !this.state.thinkingExpanded;
      this.state.showThinking = true;
      this.flash(
        this.state.thinkingExpanded
          ? 'Thinking expanded'
          : 'Thinking collapsed',
      );
    } else if (key === 'ctrl+l') {
      // readline: redraw. The model list is alt+l (/models).
      this.terminal.write('\x1b[2J');
      this.screen.invalidate();
      this.repaint();
    } else if (key === 'alt+l')
      void this.command('models', '').catch((error) => this.fail(error));
    else if (key === 'ctrl+g')
      void this.command('editor', '').catch((error) => this.fail(error));
    else if (key === 'alt+c')
      void this.command('copy', '').catch((error) => this.fail(error));
    else if (key === 'alt+m')
      void this.cycleModel().catch((error) => this.fail(error));
    else if (key === 'shift+tab' && this.runtime)
      // cycles the session mode, as shift+tab does in other coding agents
      void this.command('mode', '').catch((error) => this.fail(error));
    else if (key === 'alt+t' && this.runtime) {
      try {
        cycleThinking(this.commandHost());
      } catch (error) {
        this.fail(error);
      }
    } else if (key === 'alt+up' && this.runtime) {
      const taken = this.takeBack(true);
      if (taken.length) {
        this.composer.putBack(
          [
            ...taken.map((item) => item.display),
            ...(this.state.draft ? [this.state.draft] : []),
          ].join('\n\n'),
          Object.assign({}, ...taken.map((item) => item.pastes ?? {})),
        );
        this.flash(
          `${taken.length} queued message${taken.length === 1 ? '' : 's'} back in the box`,
        );
      }
    } else if (
      key === 'up' &&
      !this.state.draft &&
      this.runtime?.harness.pendingMessageCount
    ) {
      // ↑ in an empty box takes back the last message waiting, to change or drop
      const [taken] = this.takeBack(false);
      if (taken) this.composer.putBack(taken.display, taken.pastes);
    } else if (key === 'ctrl+enter' && this.runtime) {
      if (this.state.draft.trim()) this.send('now');
      else {
        const last = this.runtime.harness.queuedRows.at(-1);
        if (last)
          void this.runtime
            .sendQueuedThrough(last.id)
            .catch((error) => this.fail(error));
      }
    } else if (
      key === 'enter' &&
      !this.state.draft.trim() &&
      this.runtime?.harness.steerNow()
    )
      this.flash('Sending steering now');
    else if (['ctrl+q', 'alt+enter', 'alt+return'].includes(key)) {
      if (this.state.draft.trim()) this.send('followUp');
    } else if (key === 'ctrl+v' || key === 'alt+v')
      // alt+v where the terminal keeps ctrl+v for its own paste (Windows Terminal)
      void this.pasteImage().catch((error) => this.fail(error));
    else {
      const { completion, draftRows } = this.state;
      const edit = this.wheelBatch && this.composer.onlyEdits(key, char);
      this.composer.key(key, char);
      if (edit && !completion && this.putOff(draftRows)) return;
    }
    this.repaint();
  }
  /**
   * Leave the frame of an edit to the rest of the read. Not where more than the input box
   * changes with it: a completion list, a page that typing closes, a selection.
   */
  private putOff(before: number | undefined): boolean {
    const { state } = this;
    if (
      state.completion ||
      state.agentDetail ||
      this.agents.detail ||
      hasSelection(this.selection.state)
    )
      return false;
    // The box scrolls after the cursor from where it was: a frame left out moves it too
    const { shown } = followCursor(
      state,
      Math.max(12, process.stdout.columns || 80),
      Math.max(8, process.stdout.rows || 24),
    );
    // Scrolled back, the conversation keeps its place from one frame to the next: what came
    // since the last read and a box with more or fewer rows than `before` are drawn first
    if (state.scroll && !(this.drawnInRead && shown === before)) return false;
    this.editPending = true;
    return true;
  }
  private recordUnsentImage(view: SessionView, path: string): void {
    const full = resolve(path);
    (view.unsentImages ??= new Set()).add(full);
    const runtime = view.runtime;
    if (!runtime) return;
    runtime.trackUnsentImage(full, runtime.session.id);
  }
  private forgetUnsentImage(
    view: SessionView,
    path: string,
    removeFile: boolean,
  ): void {
    const full = resolve(path);
    view.unsentImages?.delete(full);
    if (view.stashedImages?.delete(full) && !view.stashedImages.size) {
      view.stashedImages = undefined;
    }
    const runtime = view.runtime;
    if (!runtime) return;
    if (removeFile) runtime.discardUnsentImage(full, runtime.session.id);
    else runtime.markUnsentImageSent(full);
  }
  private discardUnsentImages(
    view: SessionView,
    keepPaths: ReadonlySet<string> = new Set(),
  ): void {
    for (const full of [...(view.unsentImages ?? [])]) {
      if (!keepPaths.has(full)) this.forgetUnsentImage(view, full, true);
    }
  }
  private settleSentImages(
    view: SessionView,
    draftImages: ReadonlySet<string>,
    keptImages: ReadonlySet<string>,
  ): void {
    for (const full of draftImages) {
      if (
        !keptImages.has(full) &&
        !view.stashedImages?.has(full) &&
        view.unsentImages?.has(full)
      ) {
        this.forgetUnsentImage(view, full, true);
      }
    }
    for (const full of keptImages) {
      this.forgetUnsentImage(view, full, false);
    }
  }
  private pastedPathsIn(
    pastes?: Record<string, string>,
    text?: string,
  ): Set<string> {
    const paths = new Set<string>();
    const parts = [
      ...(pastes ? Object.values(pastes) : []),
      ...(text ? [text] : []),
    ];
    if (!parts.length) return paths;
    for (const found of mentions(parts.join('\n'))) paths.add(resolve(found));
    return paths;
  }
  // ctrl+v: a picture on the clipboard goes in the box as `[Image #N]`, kept as a PNG with the
  // project's data; image files copied in the file manager go in as they are.
  private async pasteImage(): Promise<void> {
    const view = this.view;
    const folder = pastedDirOf(this.workspace, this.home);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const target = join(
      folder,
      new Date().toISOString().replace(/[:.]/g, '-') + '.png',
    );
    const found = await this.clipboard.readImage(target);
    // Only files that are there and not empty: a write that failed must not become a token
    const files = (
      !found ? [] : 'png' in found ? [found.png] : found.files
    ).filter(
      (file) => mediaType(file) && existsSync(file) && statSync(file).size > 0,
    );
    if (found && 'png' in found && !files.includes(found.png))
      rmSync(found.png, { force: true });
    if (this.ended || view.runtime?.isClosing) {
      if (found && 'png' in found) rmSync(found.png, { force: true });
      return;
    }
    this.inView(view, () => {
      if (files.length) {
        if (found && 'png' in found && files.includes(found.png))
          this.recordUnsentImage(view, found.png);
        this.attachFiles(files);
      } else this.flash('No image on the clipboard');
    });
    this.repaint();
  }
  private attachFiles(files: string[]): void {
    for (const file of files) this.composer.attach(file);
    this.composer.update();
    const model = this.runtime?.harness.model;
    if (
      model?.imageInput === false &&
      files.some((file) => mediaType(file) !== 'application/pdf')
    )
      this.flash(`${model.model} does not read images`);
    this.repaint();
  }
  // ctrl+c with nothing typed: it stops a running turn; otherwise the first press
  // says how to leave and a second within 1.5 s leaves (so does one just after a stop). A
  // press that pauses a goal, in its turn or between its turns, is not the first of those.
  private ctrlC(): void {
    this.jobWake.snooze();
    const now = Date.now();
    if (this.runtime?.busy) this.lastCtrlC = this.interrupt() ? 0 : now;
    else if (this.runtime?.interruptGoal()) this.lastCtrlC = 0;
    else if (now - this.lastCtrlC < 1500) this.exit(0);
    else {
      this.lastCtrlC = now;
      const live =
        this.runtime?.jobs.list().filter((job) => job.status === 'running')
          .length ?? 0;
      this.flash(
        'Press ctrl+c again to exit' +
          (live ? ` · stops ${live} job${live === 1 ? '' : 's'}` : ''),
        1500,
      );
    }
  }
  // esc or ctrl+c during a turn: the turn stops, and the messages it had not read
  // yet are sent next, one turn each, the steering ones first. True when it paused a goal.
  private interrupt(): boolean {
    const runtime = this.runtime;
    const view = this.view;
    if (!runtime) return false;
    const paused = runtime.interruptGoal();
    void runtime
      .cancel({
        keepQueue: true,
        compactionOperationId:
          runtime.compaction?.status === 'running'
            ? runtime.compaction.operationId
            : undefined,
      })
      .then(() => {
        if (
          this.ended ||
          runtime.isClosing ||
          runtime.busy ||
          !runtime.harness.pendingMessageCount
        )
          return;
        // A message of yours starts this turn: finished jobs may start turns again
        view.jobWake.personSent();
        void runtime.harness
          .run()
          .catch(() => {
            /* The event bus shows how the turn ended. */
          })
          .finally(() => this.repaint());
      });
    return paused;
  }
  // ctrl+z: the shell gets the terminal back and `fg` brings Circle back with the screen drawn
  // again. Windows has no job control.
  private suspend(): void {
    if (this.terminal.platform === 'win32') {
      this.flash('Suspending is not supported here');
      return;
    }
    if (this.externalEditor) return;
    this.lendTerminal();
    try {
      // The process stops here; the call returns once the shell continues it.
      this.terminal.kill('SIGTSTP');
    } catch (error) {
      this.fail(error);
    } finally {
      this.takeTerminal();
    }
  }
  // The screen goes to another program (the shell after ctrl+z, $EDITOR): the terminal as it
  // was before Circle, keys in line mode. Nothing is drawn or asked until it comes back.
  private lendTerminal(): void {
    this.externalEditor = true;
    this.input.reset();
    this.terminalStatus.pause();
    this.terminal.write(
      '\x1b[?2031l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l\x1b[23;0t',
    );
    this.terminal.input(false);
  }
  private takeTerminal(): void {
    this.externalEditor = false;
    if (this.ended) return;
    this.terminal.input(true);
    this.terminal.write(
      '\x1b[22;0t' +
        (this.title ? `\x1b]0;${this.title}\x07` : '') +
        '\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[?2031h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[2J',
    );
    this.terminalStatus.resume();
    this.screen.invalidate();
    this.repaint();
  }
  // The open /jobs list takes the jobs as they are now. While
  // it asks something (stop this job?) it is put aside and keeps following.
  private refreshJobsList(): void {
    const open = this.jobsList;
    if (!open) return;
    if (this.state.picker === open.list) {
      if (!open.list.asking) open.list.setItems(open.rows());
    } else if (!this.state.dialog) this.jobsList = undefined;
  }
  /**
   * A list is open that the person chooses from. A list that follows this conversation's jobs (/jobs, /workflows, a run,
   * a phase of it) is not one: it was opened to watch, and the turn that a finished job starts changes nothing in it
   * but its rows. While it asks something (stop this job?) a choice is under way, and it holds like any other. A job's
   * page is no list; it is not counted at all.
   */
  private choosing(): boolean {
    const list = this.state.picker;
    if (!list) return false;
    return this.jobsList?.list !== list || list.asking;
  }
  /** The open reason row, drawn from the composer so the cursor and completions match. */
  private publishExplain(card: ApprovalCard): void {
    card.draft = this.state.draft;
    const dialog = card.state();
    if (dialog.input !== undefined) dialog.inputCursor = this.state.draftCursor;
    this.state.dialog = dialog;
  }
  /**
   * Keys for `Reject and explain`. The row is the composer: esc returns to the
   * options and keeps the draft, an empty enter is a plain rejection, and a
   * slash command runs without answering the card.
   */
  private explainKey(card: ApprovalCard, key: string, char: string): void {
    if (key === 'escape') {
      card.explaining = false;
      card.focus = card.options.length - 1;
      card.draft = this.state.draft;
      this.state.completion = undefined;
      this.state.dialog = card.state();
      return;
    }
    if (key === 'ctrl+c') {
      if (this.runtime?.busy) this.ctrlC();
      return;
    }
    if (key === 'pageup' || key === 'pagedown') {
      const page = Math.max(1, (process.stdout.rows || 24) - 8);
      this.scrollBy(key === 'pageup' ? page : -page);
      return;
    }
    if (key === 'ctrl+d' && !this.state.draft) {
      this.exit(0);
      return;
    }
    if (key === 'enter') {
      const list = this.state.completion;
      if (
        list?.kind === 'command' &&
        list.value === this.state.draft &&
        list.cursor === this.state.draftCursor
      ) {
        const chosen = list.items[list.focus]?.value;
        if (chosen) {
          this.state.completion = undefined;
          this.composer.set(chosen);
          void this.runExplainCommand(chosen);
          return;
        }
      }
      if (this.composer.completionKey(key)) {
        this.publishExplain(card);
        return;
      }
      const message = this.state.draft.trim();
      if (!message) {
        this.pending?.complete('reject');
        return;
      }
      if (
        message === '?' ||
        (message.startsWith('/') && commandWord(this.state.draft))
      ) {
        void this.runExplainCommand(this.state.draft);
        return;
      }
      this.pending?.complete({ decision: 'reject', message });
      return;
    }
    if (this.composer.completionKey(key)) {
      this.publishExplain(card);
      return;
    }
    this.composer.key(key, char);
    this.publishExplain(card);
  }
  /**
   * A slash command typed in the reason row. The card stays; a command that
   * opens a list takes the keys until that list closes.
   */
  private async runExplainCommand(raw: string): Promise<void> {
    const view = this.view;
    const card = this.card;
    if (!(card instanceof ApprovalCard) || !card.explaining) return;
    const shown = raw.trim();
    view.suspendedDialog = card.state();
    view.state.dialog = undefined;
    view.state.completion = undefined;
    try {
      if (shown === '?') {
        await this.command('hotkeys', '');
        this.composer.set('');
      } else if (shown.startsWith('/')) {
        const extra = new Set([
          ...discoverCustomCommands(this.workspace, this.home).map(
            (command) => command.name,
          ),
          ...(this.runtime?.extensions.commands().keys() ?? []),
        ]);
        const slash = parseSlash(shown, extra);
        if (slash) {
          this.composer.set('');
          await this.runTyped(shown, slash.name, slash.args);
        } else {
          const word = commandWord(raw);
          const off = word ? this.runtime?.extensions.offCommand(word) : '';
          if (word && off) {
            this.composer.set('');
            this.flash(
              `Unknown command /${word} · turn it on with /extensions enable ${off}`,
              4000,
            );
          } else if (
            refusedSlash(raw, shown, new Set([...knownSlashNames(), ...extra]))
          ) {
            const token = word ? `/${word}` : shown;
            const close = word
              ? closeMatch(word, [...knownSlashNames(), ...extra])
              : '';
            this.composer.set('');
            this.flash(
              `Unknown command ${token}` +
                (close ? ` · did you mean /${close}?` : ' · /help lists them'),
              4000,
            );
          } else this.composer.set(raw);
        }
      }
    } catch (error) {
      this.inView(view, () => this.fail(error));
    }
    if (this.view !== view || view.card !== card) return;
    card.draft = view.state.draft;
    if (view.state.picker) {
      view.suspendedDialog = card.state();
      this.repaint();
      return;
    }
    view.suspendedDialog = undefined;
    if (card.explaining) {
      this.composer.update();
      this.publishExplain(card);
    }
    this.repaint();
  }
  // A history file that cannot be written (read-only folder, antivirus) is said
  // once per error; the entry stays in memory and is retried with the next one.
  private historyFailures = new Set<string>();
  private remember(typed: string): void {
    // Structured proposals may be refused for credentials or size, and a secret's value is not typed in the box: the
    // input history keeps neither.
    const text = commandHistory(typed);
    if (text === undefined) return;
    if (this.history.add(text)) return;
    const error =
      this.history.persistenceError ??
      new Error('input history could not be saved');
    if (this.historyFailures.has(error.message)) return;
    this.historyFailures.add(error.message);
    this.fail(error);
  }
  /** Queue a message. A store that cannot keep it puts it back in an empty box and says why. */
  private queueMessage(
    runtime: AgentRuntime,
    message: string,
    mode: 'steer' | 'followUp',
    raw: string,
    pastes?: Record<string, string>,
    automatic?: true,
  ): string | false {
    try {
      return runtime.harness.queue(message, mode, undefined, {
        display: raw.trim(),
        pastes: pastes ?? {},
        automatic,
      });
    } catch (error) {
      if (!this.state.draft) this.composer.restore(raw, pastes);
      this.fail(error);
      return false;
    }
  }
  /** Take back queued messages; a store that cannot let them go keeps them queued. */
  private takeBack(all: boolean): QueuedMessage[] {
    try {
      return this.runtime?.harness.takeBack(all) ?? [];
    } catch (error) {
      this.fail(error);
      return [];
    }
  }
  /** Send the draft: the model reads the long pastes, the screen and the history keep it as shown. */
  private send(kind: 'steer' | 'followUp' | 'now'): void {
    const view = this.view;
    const raw = this.state.draft;
    const shown = raw.trim();
    if (!shown) return;
    this.composer.take();
    const message = this.composer.modelText(shown);
    const pastes = this.composer.pastesOf(shown);
    const keptImages = this.pastedPathsIn(pastes, message);
    const draftImages = new Set(view.unsentImages ?? []);
    this.remember(this.composer.historyText(shown));
    // A command for the goal or the loops is about what runs now: no key makes it a message
    const automation = ['goal', 'loop'].includes(
      parseSlash(message)?.name ?? '',
    );
    if (
      kind === 'followUp' &&
      !automation &&
      this.runtime &&
      !this.runtime.viewOnly &&
      (this.runtime.busy || this.runtime.harness.pendingMessageCount)
    ) {
      if (this.queueMessage(this.runtime, message, 'followUp', raw, pastes)) {
        this.settleSentImages(view, draftImages, keptImages);
        this.flash('Queued follow-up');
        void this.runtime
          .runPendingInputs()
          ?.catch((error) => this.inView(view, () => this.fail(error)));
      }
    } else {
      void this.runSubmit(
        message,
        raw,
        false,
        shown,
        pastes,
        kind === 'now',
        undefined,
        { view, draftImages, keptImages },
      ).catch((error) => this.inView(view, () => this.fail(error)));
    }
  }
  /** Everything that can follow `/` for the completion list, read again each time a `/` is typed. */
  private completionCommands(): Map<string, string> {
    if (this.commandList && this.state.draft.length > 1)
      return this.commandList;
    const found = new Map(
      BUILTIN_SLASH.map((command) => [command.name, command.description]),
    );
    for (const command of discoverCustomCommands(this.workspace, this.home))
      found.set(command.name, command.description);
    for (const [name, command] of this.runtime?.extensions.commands() ?? [])
      found.set(name, command.description);
    for (const skill of this.runtime?.skills ?? [])
      found.set(`skill:${skill.name}`, skill.description);
    this.commandList = found;
    return found;
  }
  // What the command line gave to start with: the first message starts a turn, with the text of
  // the files named there, or with their paths for a goal; the others follow it, one turn each.
  begin(
    prompts: string[],
    attached?: (shown: (body: string) => string, goal?: boolean) => string,
    shown: string[] = [],
  ): Promise<void> | undefined {
    const { runtime } = this;
    if (!runtime) return;
    const [typed, ...rest] = prompts;
    // Read for the person, not written by them: a saved secret in a file reads as its name
    const own = [...prompts, ...shown];
    const goal = isGoalPrompt(typed ?? '');
    const files = attached?.(
      (body) => runtime.jobs.redact(body, runtime.session.id, own),
      goal,
    );
    const first = [typed, files].filter(Boolean).join(goal ? ' ' : '\n\n');
    const turn = first
      ? this.submit(first, first, false, shown[0] || first)
      : undefined;
    for (const [index, prompt] of rest.entries()) {
      const display = shown[index + 1];
      if (display && display !== prompt)
        runtime.harness.shown.set(prompt, { display });
      runtime.harness.queue(prompt, 'followUp');
    }
    return turn;
  }
  // `raw` is the box as it was sent: with a space before it, a mistyped /command goes to the
  // model as text. `plain` text (from /init or a custom command) is never read as a command.
  // `shown` and `pastes`: the box showed long pastes folded; the model reads `message` whole.
  // `automatic`: an extension sends it, not the person.
  async submit(
    message: string,
    raw = message,
    plain = false,
    shown = message,
    pastes?: Record<string, string>,
    sendNow = false,
    automatic?: true,
  ): Promise<void> {
    return this.runSubmit(
      message,
      raw,
      plain,
      shown,
      pastes,
      sendNow,
      automatic,
    );
  }
  private async runSubmit(
    message: string,
    raw = message,
    plain = false,
    shown = message,
    pastes?: Record<string, string>,
    sendNow = false,
    automatic?: true,
    pendingImages?: {
      view: SessionView;
      draftImages: ReadonlySet<string>;
      keptImages: ReadonlySet<string>;
    },
  ): Promise<void> {
    if (!automatic && this.opening) await this.opened();
    if (!plain && message === '?') {
      await this.command('hotkeys', '');
      return;
    }
    if (!plain && message.startsWith('/')) {
      const extra = new Set([
        ...discoverCustomCommands(this.workspace, this.home).map(
          (command) => command.name,
        ),
        ...(this.runtime?.extensions.commands().keys() ?? []),
      ]);
      const slash = parseSlash(message, extra);
      if (slash) {
        await this.runTyped(shown.trim(), slash.name, slash.args, {
          raw,
          pastes,
        });
        return;
      }
      if (
        refusedSlash(raw, message, new Set([...knownSlashNames(), ...extra]))
      ) {
        const word = commandWord(raw);
        const off = word ? this.runtime?.extensions.offCommand(word) : '';
        if (word && off) {
          // The draft was already taken. A turned-off bundled command is not a typo.
          this.flash(
            `Unknown command /${word} · turn it on with /extensions enable ${off}`,
            4000,
          );
          return;
        }
        // Not sent, and not left in the box: the next key would append to it.
        const token = word ? `/${word}` : message;
        const close = word
          ? closeMatch(word, [...knownSlashNames(), ...extra])
          : '';
        this.composer.set('');
        this.flash(
          `Unknown command ${token}` +
            (close ? ` · did you mean /${close}?` : ' · /help lists them'),
          4000,
        );
        return;
      }
    }
    const runtime = this.runtime;
    if (
      !runtime ||
      (this.sessions && this.sessions.lifecycle(runtime.session.id) !== 'open')
    )
      return;
    if (runtime.viewOnly) {
      // The other terminal may have left since this one opened the session.
      // A draft typed while this side could only watch is not sent on the
      // enter that discovers the lease is free. The next enter sends it.
      this.watchLease();
      this.composer.restore(raw, pastes);
      const text = 'view only, the draft stays';
      if (this.state.notices.at(-1) !== text) this.notice(text);
      return;
    }
    if (!plain && message.startsWith('!')) {
      await runtime.userShells.runLine(
        message.slice(message.startsWith('!!') ? 2 : 1),
        message.startsWith('!!'),
      );
      this.repaint();
      return;
    }
    // A command that sends a message has that message as its line in the conversation.
    const typed = typedCommand.getStore();
    if (typed) typed.shown = true;
    this.jobWake.personSent();
    // The notice was on the home page and a session is starting. Hiding it
    // because the transcript is no longer empty is not enough: /new would
    // show it again. Dismiss or this prompt marks it seen.
    if (this.whatsNewShown) this.dismissNotice();
    if (runtime.busy || runtime.harness.pendingMessageCount) {
      const id = this.queueMessage(
        runtime,
        message,
        'steer',
        raw,
        pastes,
        automatic,
      );
      if (id && pendingImages) {
        this.settleSentImages(
          pendingImages.view,
          pendingImages.draftImages,
          pendingImages.keptImages,
        );
      }
      if (id && sendNow) await runtime.sendQueuedThrough(id);
      else if (id) {
        this.flash('Queued steering');
        await runtime.runPendingInputs();
      }
    } else {
      const view = this.view;
      try {
        if (shown !== message)
          runtime.harness.shown.set(message, { display: shown, pastes });
        const run = runtime.harness.run(
          message,
          undefined,
          undefined,
          automatic && {},
        );
        view.state.pendingPrompt = shown;
        view.state.started = Date.now();
        this.repaint();
        await run;
        if (pendingImages) {
          this.settleSentImages(
            pendingImages.view,
            pendingImages.draftImages,
            pendingImages.keptImages,
          );
        }
      } catch {
        /* Run error is already displayed by the event bus. */
      } finally {
        view.state.pendingPrompt = undefined;
      }
      this.repaint();
    }
  }
  // A list above the frame. Choosing a row (or, with `freeText`, enter on what was typed)
  // closes it first; its own keys and the answers to what it asks keep it open. `closed`
  // runs when esc closes it.
  private picker(
    title: string,
    items: PickerItem[],
    choose: (item: PickerItem) => Promise<void> | void,
    options: PickerOptions = {},
    closed?: () => void,
  ): Picker {
    const view = this.view;
    const shut = (): void => {
      if (view.state.picker === list) view.state.picker = undefined;
      if (view.suspendedDialog) {
        view.state.dialog = view.suspendedDialog;
        view.suspendedDialog = undefined;
      }
    };
    const freeText = options.freeText;
    const list: Picker = new Picker(
      title,
      items,
      (item) => {
        shut();
        list.settle(() => choose(item));
      },
      () => {
        shut();
        closed?.();
        this.repaint();
      },
      {
        ...options,
        keys: Object.fromEntries(
          Object.entries(options.keys ?? {}).map(([key, action]) => [
            key,
            (item: PickerItem | undefined) => list.settle(() => action(item)),
          ]),
        ),
        freeText:
          freeText &&
          ((text) => {
            shut();
            return freeText(text);
          }),
      },
    );
    list.settle = (work) => {
      Promise.resolve()
        .then(() => this.inView(view, work))
        .then(
          () => this.repaint(),
          (error) => {
            // While Circle quits, what the work comes back to is closed: nobody is left to tell
            if (!this.closing) this.inView(view, () => this.fail(error));
          },
        );
    };
    this.state.picker = list;
    this.repaint();
    return list;
  }
  // What the commands in slash_handlers.ts use of the session.
  private commandHost(): CommandHost {
    const app = this;
    let owner = this.view;
    return {
      get runtime() {
        return owner.runtime!;
      },
      createSession: async (leaving) => {
        const before = this.runtime?.session.id;
        await this.changeSession(undefined, leaving);
        owner = this.selectedView;
        return this.runtime?.session.id !== before;
      },
      openSession: async (id) => {
        await this.changeSession(id);
        owner = this.selectedView;
      },
      deleteSession: async (id) => {
        if (await this.deleteSession(id)) owner = this.selectedView;
      },
      moveSession: async (typed) => {
        await this.moveSession(typed);
        owner = this.selectedView;
      },
      selected: () => owner === this.selectedView,
      refreshConnection: () => this.refreshConnections(),
      watchLease: () => this.watchLease(),
      heldElsewhere: (id) => {
        const owned = this.sessions?.get(id);
        return owned ? owned.viewOnly : sessionOccupied(this.home, id);
      },
      sessionStatus: (id) => {
        if (this.sessions?.lifecycle(id) === 'deleting') return 'deleting';
        const runtime = this.sessions?.get(id);
        const view = runtime && this.views.get(runtime);
        return view &&
          (view.state.waiting || view.interactions.pendingCount > 0)
          ? 'waiting for you'
          : runtime?.busy
            ? 'running'
            : undefined;
      },
      importSession: async (text) => {
        fromJsonl(text);
        const sessions = this.ensureSessions();
        const runtime = sessions.create(this.workspace);
        const previousId = runtime.session.id;
        try {
          await runtime.importSession(text);
          sessions.reindex(runtime, previousId);
          runtime.store.delete(previousId);
          await this.selectRuntime(runtime);
          owner = this.selectedView;
        } catch (error) {
          // Keep the source view selected and release the temporary runtime on failure.
          if (sessions.get(previousId) === runtime)
            sessions.reindex(runtime, previousId);
          await sessions.delete(runtime.session.id, { confirmed: true });
          await this.dropView(runtime);
          throw error;
        }
      },
      home: this.home,
      workspace: this.workspace,
      eachRuntime: (act: (runtime: AgentRuntime) => void) => {
        for (const runtime of app.views.keys()) act(runtime);
      },
      get settings() {
        return app.settings;
      },
      set settings(value) {
        app.settings = value;
      },
      get state() {
        return owner.state;
      },
      get undo() {
        return owner.undo;
      },
      get shared() {
        return owner.shared;
      },
      set shared(value) {
        owner.shared = value;
      },
      get previousSession() {
        return app.previousSession;
      },
      set previousSession(value) {
        app.previousSession = value;
      },
      notice: (text, code) => this.inView(owner, () => this.notice(text, code)),
      clearNotices: () => {
        owner.state.notices = [];
        owner.state.noticeAnchors = [];
        owner.state.noticeLines = [];
        // The command stands above the first line it leaves on the screen that is drawn again
        const typed = typedCommand.getStore();
        if (typed) typed.shown = false;
        // What was said of the servers as the session began went with the rest: what of it holds now is said again
        if (owner.serversSaid) {
          owner.serversSaid = undefined;
          this.inView(owner, () => this.noticeFailedServers(owner));
        }
      },
      flash: (text, ttl) => this.inView(owner, () => this.flash(text, ttl)),
      fail: (error, code) => this.inView(owner, () => this.fail(error, code)),
      repaint: () => this.repaint(),
      picker: (title, items, choose, options) => {
        this.inView(owner, () => this.picker(title, items, choose, options));
      },
      closePicker: () => {
        owner.state.picker = undefined;
        this.repaint();
      },
      setDraft: (text, pastes) => owner.composer.restore(text, pastes),
      giveBack: (command) => {
        if (owner.state.draft) return;
        const box = typedCommand.getStore()?.box;
        owner.composer.restore(box?.raw ?? command, box?.pastes);
      },
      snoozeJobs: () => {
        owner.jobWake.snooze();
      },
      holdTyped: async (until) => {
        const held = until.catch(() => {});
        this.opening = held;
        // A draft that was there before belongs to the conversation that is left
        if (!owner.state.draft) this.typedAhead = owner;
        await held;
        if (this.opening === held) this.opening = undefined;
        if (this.typedAhead === owner) this.typedAhead = undefined;
      },
      send: (text, automatic) =>
        this.inView(owner, () =>
          this.submit(text, text, true, text, undefined, false, automatic),
        ),
      command: (name, args) =>
        this.inView(owner, () => this.command(name, args)),
      setTheme: (mode) => {
        this.theme.mode = mode;
        this.theme.apply();
        this.repaint();
      },
      trustWorkspace: () => this.trustWorkspace(),
      editFile: (path) => this.inView(owner, () => this.editFile(path)),
      clipboard: async (text) => {
        if (await this.clipboard.copyNative(text)) return true;
        // No local tool (tmux, ssh, a Linux terminal without wl-copy). OSC 52
        // asks the terminal for the clipboard. The file is only the last resort.
        return (await this.clipboard.copySelection(text)).length > 0;
      },
      followJobs: (list, rows) => {
        owner.jobsList = { list, rows };
      },
      openWorkflow: (id) => this.inView(owner, () => this.openWorkflow(id)),
      openAgent: (id) =>
        this.inView(owner, () => {
          if (!owner.runtime?.store.get(id)) return false;
          // Pages are exclusive: an agent's page leaves the job and terminal pages
          owner.state.jobDetail = undefined;
          owner.state.terminalDetail = undefined;
          owner.state.terminalAttached = false;
          owner.agents.open(id);
          owner.state.scroll = 0;
          this.repaint();
          return true;
        }),
      terminals: () =>
        owner.runtime ? this.terminals.get(owner.runtime) : undefined,
      followTerminals: (list, rows) => {
        owner.terminalsList = { list, rows };
      },
      openTerminal: (id) => this.inView(owner, () => this.openTerminalPage(id)),
      connectTerminal: (name) =>
        this.inView(owner, () => this.connectTerminalProfile(name)),
      cutTerminal: (id) => this.inView(owner, () => this.cutTerminal(id)),
      secretValue: (body) =>
        this.inView(owner, () => this.showCard(new SecretCard(body, true))),
      planUsage: this.planUsage,
      clearContextMeter: () => {
        owner.meterCleared =
          owner.runtime?.harness.messages
            .filter((message) => message.role === 'assistant' && message.usage)
            .at(-1)?.id ?? '';
      },
      confirmCertificate: (challenge, signal) =>
        this.inView(owner, () => this.confirmTlsCertificate(challenge, signal)),
    };
  }
  /** Prompts once for an untrusted HTTPS certificate and stores trust for this host. */
  private async confirmTlsCertificate(
    challenge: UntrustedCertificateChallenge,
    signal?: AbortSignal,
  ): Promise<'once' | 'always' | 'reject'> {
    const always = 'always trust this certificate on this host';
    const choice = await this.askChoice(
      'certificate',
      formatCertificatePrompt(challenge),
      ['allow once', ...(challenge.privateHost ? [always] : []), 'reject'],
      signal ?? new AbortController().signal,
    );
    if (choice !== 'allow once' && choice !== always) return 'reject';
    const permanent = choice === always;
    trustCertificate(
      this.home,
      challenge.host,
      challenge.fingerprint,
      permanent,
    );
    return permanent ? 'always' : 'once';
  }
  // The screen before a turn, which /undo goes back to. The turn's own message is saved
  // before the turn starts, so it is left out.
  private screenBefore(prompt: unknown): ScreenSnapshot {
    const runtime = this.runtime!;
    const messages = runtime.harness.messages;
    return this.undo.snapshot(
      runtime.session.id,
      prompt !== undefined && messages.at(-1)?.role === 'user'
        ? messages.slice(0, -1)
        : messages,
      this.state.notices,
      this.state.noticeAnchors,
      this.state.noticeLines,
    );
  }
  private scopedModels(): string[] {
    const runtime = this.runtime!;
    this.runScopeOnly ??= Boolean(runtime.runOptions.models.length);
    const known = this.knownModels ?? [];
    const scope = modelScope(
      known,
      this.runScopeOnly
        ? runtime.runOptions.models
        : this.settings.enabled_models,
      runtime.harness.model.model,
    );
    if (this.runScopeOnly || !known.length) return scope;
    const available = new Set([runtime.harness.model.model, ...known]);
    const enabled = scope.filter((id) => available.has(id));
    return enabled.length ? enabled : [...available];
  }
  private modelsEndpoint(runtime: AgentRuntime): string {
    const auth = runtime.options.settings.auth;
    return [auth.provider ?? '', auth.protocol, auth.base_url].join(':');
  }
  private async loadModels(runtime = this.runtime!): Promise<ConnectionModels> {
    const settings = runtime.options.settings;
    const endpoint = this.modelsEndpoint(runtime);
    const result = await availableModels(
      settings.auth,
      await connectionKey(settings, this.home),
      undefined,
      runtime.catalog,
    );
    if (endpoint !== this.modelsEndpoint(runtime))
      throw Error('connection changed during model discovery');
    this.keepKnown(runtime, result);
    return {
      ...result,
      models:
        result.status === 'failed'
          ? modelScope(this.scopedModels(), [], runtime.harness.model.model)
          : modelScope(result.models, [], runtime.harness.model.model),
    };
  }
  /** By conversation, how many times its model has been chosen: an answer to an older choice is dropped. */
  private readonly modelChoices = new WeakMap<AgentRuntime, number>();
  private keepKnown(runtime: AgentRuntime, found: ConnectionModels): void {
    this.knownModels = found.models;
    this.knownModelsStatus = found.status;
    this.knownModelsDetail = found.detail;
    this.knownModelsEndpoint = this.modelsEndpoint(runtime);
  }
  private async cycleModel(): Promise<void> {
    const runtime = this.runtime;
    const view = this.view;
    if (!runtime) return;
    if (runtime.busy) {
      this.flash('Busy · switch models when the turn has finished');
      return;
    }
    if (
      !this.knownModels ||
      this.knownModelsEndpoint !== this.modelsEndpoint(runtime)
    ) {
      const kept = keptModels(runtime.options.settings.auth, runtime.catalog);
      if (kept) this.keepKnown(runtime, kept);
      else await this.loadModels(runtime);
    }
    if (runtime.isClosing) return;
    const chosen = this.runScopeOnly
      ? runtime.runOptions.models
      : this.settings.enabled_models;
    const { auth } = runtime.options.settings;
    const { openCode } = runtime.catalog;
    // A key pressed in passing brings nobody to a model that trains on what it is sent
    const scope = this.inView(view, () => this.scopedModels()).filter(
      (id) =>
        chosen.length > 0 ||
        auth.protocol !== OPENCODE_PROTOCOL ||
        id === runtime.harness.model.model ||
        !openCode.model(auth.base_url, id)?.training,
    );
    if (scope.length < 2) {
      this.inView(view, () =>
        this.flash('Only one model to cycle through · /models lists them'),
      );
      return;
    }
    const current = scope.indexOf(runtime.harness.model.model);
    await this.inView(view, () =>
      this.command('models', scope[(current + 1) % scope.length]!),
    );
  }
  private connectionBusy(): boolean {
    const runtimes = this.views.size
      ? [...this.views.keys()]
      : this.runtime
        ? [this.runtime]
        : [];
    return runtimes.some(
      (runtime) =>
        !runtime.isClosing &&
        (runtime.busy ||
          runtime.jobs.list().some((job) => job.status === 'running')),
    );
  }
  private refreshConnections(): void {
    if (this.connectionBusy())
      throw new Error(
        'wait for all sessions to finish before changing the connection',
      );
    const runtimes = this.views.size
      ? [...this.views.keys()]
      : this.runtime
        ? [this.runtime]
        : [];
    for (const runtime of runtimes) {
      if (runtime.isClosing) continue;
      const settings = structuredClone(runtime.options.settings);
      settings.auth = structuredClone(this.settings.auth);
      settings.initialized = this.settings.initialized;
      settings.enabled_models = [...this.settings.enabled_models];
      runtime.refreshConnection(settings);
    }
    if (this.runtimeOptions)
      this.runtimeOptions = {
        ...this.runtimeOptions,
        model: this.runtime?.options.model,
        modelOverride: undefined,
      };
    this.knownModels = undefined;
    this.knownModelsStatus = undefined;
    this.knownModelsDetail = '';
    this.commandList = undefined;
  }
  async command(name: string, args: string): Promise<void> {
    const view = this.view;
    if (view.state.flash) {
      view.state.flash = '';
      view.state.flashLine = undefined;
      if (this.flashTimer) clearTimeout(this.flashTimer);
      this.flashTimer = undefined;
      this.repaint();
    }
    if (!this.runtime) return;
    if (['login', 'logout'].includes(name) && this.connectionBusy()) {
      const reason =
        'Busy · wait for all sessions to finish before changing the connection';
      this.notice(reason);
      this.flash(reason, 4000);
      if (!this.state.draft) this.composer.restore(`/${name}`);
      return;
    }
    try {
      if (await runCommand(this.commandHost(), name, args, () => this.leave()))
        return;
      try {
        await this.inView(view, () => this.ownCommand(name, args));
      } catch (error) {
        this.inView(view, () =>
          this.fail(
            `/${name} failed: ${error instanceof Error ? error.message : String(error)}`,
            name === 'models' && error instanceof NotListedError
              ? 'model_selection_unavailable'
              : undefined,
          ),
        );
      }
    } finally {
      // A command may have loaded the servers again, which reports no change of their status, opened another
      // session, or brought back a screen whose sign-in rows are no longer true
      if (!this.ended)
        for (const shown of new Set([view, this.selectedView]))
          this.inView(shown, () => {
            this.noticeSignIns(shown);
            this.maybePromptHubRelogin(shown);
          });
    }
  }
  private launchAutoRecoveryTurn(
    runtime: AgentRuntime | undefined,
    notice: string,
    canRun: (target: AgentRuntime) => boolean,
    run: (target: AgentRuntime) => Promise<unknown>,
  ): boolean {
    if (
      this.ended ||
      this.settingUp ||
      this.connectionBusy() ||
      !runtime ||
      runtime !== this.runtime ||
      !canRun(runtime)
    )
      return false;
    let errorReported = false;
    const off = runtime.bus.subscribe((event) => {
      if (event.kind === 'run_error' && !event.tags.subagent)
        errorReported = true;
    });
    this.notice(notice);
    void run(runtime)
      .catch((error) => {
        if (!errorReported && !this.ended && !runtime.isClosing)
          this.fail(error);
      })
      .finally(() => off());
    return true;
  }
  private maybeResumePausedTurn(): boolean {
    return this.launchAutoRecoveryTurn(
      this.runtime,
      'Resuming paused turn',
      (runtime) => runtime.canResumePausedTurn(),
      (runtime) => runtime.resumePausedTurn(),
    );
  }
  private maybeContinueInterruptedTurn(
    runtime: AgentRuntime | undefined = this.runtime,
  ): boolean {
    return this.launchAutoRecoveryTurn(
      runtime,
      'Continuing interrupted turn',
      (target) => target.canContinueInterruptedTurn(),
      (target) => target.continueInterruptedTurn(),
    );
  }
  private maybeContinueNetworkInterruptedTurn(
    runtime: AgentRuntime | undefined = this.runtime,
  ): boolean {
    return this.launchAutoRecoveryTurn(
      runtime,
      'Continuing interrupted turn',
      (target) => target.canContinueNetworkInterruptedTurn(),
      (target) => target.continueNetworkInterruptedTurn(),
    );
  }
  // The commands that open SessionApp's own lists and dialogs.
  private async ownCommand(name: string, args: string): Promise<void> {
    const runtime = this.runtime;
    const view = this.view;
    if (!runtime) return;
    if (name === 'models') {
      const { auth } = runtime.options.settings;
      const listedOnly = auth.protocol === OPENCODE_PROTOCOL;
      // The newest choice of a conversation counts: an answer can come after a later one was made
      const newest = (): (() => boolean) => {
        const mine = (this.modelChoices.get(runtime) ?? 0) + 1;
        this.modelChoices.set(runtime, mine);
        return () => this.modelChoices.get(runtime) === mine;
      };
      // OpenCode's list says how a model is asked: one that is not in it is refused, by its sentence
      const allowed = async (
        model: string,
        wanted: () => boolean,
      ): Promise<boolean> => {
        const endpoint = this.modelsEndpoint(runtime);
        await runtime.requireListedModel(model);
        return (
          wanted() &&
          !runtime.isClosing &&
          endpoint === this.modelsEndpoint(runtime)
        );
      };
      /** What to know of a model of OpenCode's list, behind the line that names it. */
      const noteOf = (model: string): string => {
        const listed = listedOnly
          ? runtime.catalog.openCode.model(auth.base_url, model)
          : undefined;
        const note = listed ? openCodeNote(listed) : '';
        return note && ` · ${note}`;
      };
      const choose = async (
        model: string,
        extra = '',
        wanted = newest(),
      ): Promise<void> => {
        if (!(await allowed(model, wanted))) return;
        // The person can have gone to another conversation meanwhile: this is said and done in its own
        this.inView(view, () => {
          if (runtime.harness.busy) throw new Error('a turn is running');
          extra += noteOf(model);
          runtime.setModel(model);
          // One space around each separator. The footer flash goes away; the
          // transcript line stays, including when the available list omitted the id.
          const line = `model set to ${model}${extra} · this session`.replace(
            / {2,}/g,
            ' ',
          );
          this.notice(line);
          this.flash(`${line} (alt+d in /models saves it)`, 4000);
          this.maybeResumePausedTurn();
        });
      };
      if (args.trim()) {
        const model = args.trim();
        const wanted = newest();
        let extra = '';
        const endpoint = this.modelsEndpoint(runtime);
        if (listedOnly) {
          try {
            await choose(model, '', wanted);
          } catch (error) {
            // alt+m goes by the list of now the next time, not by one with a model that has gone
            this.knownModels = undefined;
            throw error;
          }
          return;
        }
        try {
          // alt+m calls this with an id from the list just loaded. Ask the
          // endpoint again only when that list is missing.
          if (!this.knownModels || this.knownModelsEndpoint !== endpoint)
            await this.loadModels(runtime);
          if (runtime.isClosing) return;
          if (
            !(this.knownModels ?? []).some((item) => sameModel(item, model))
          ) {
            if (this.knownModelsStatus === 'preset')
              extra = ' · not in provider presets';
            else if (this.knownModelsStatus !== 'failed')
              extra = ' · not listed by this endpoint';
          }
        } catch {
          extra = '';
        }
        if (!runtime.isClosing && endpoint === this.modelsEndpoint(runtime))
          await choose(model, extra, wanted);
      } else {
        // The list that is kept stands at once, and the service's takes its place when it answers
        const before = keptModels(auth, runtime.catalog);
        let found = before
          ? {
              ...before,
              models: modelScope(
                before.models,
                [],
                runtime.harness.model.model,
              ),
            }
          : await this.loadModels(runtime);
        let { models } = found;
        if (runtime.isClosing) return;
        if (before) this.keepKnown(runtime, before);
        this.inView(view, () => {
          this.scopedModels();
          const isCurrent = (model: string): boolean =>
            listedOnly
              ? model === runtime.harness.model.model
              : sameModel(model, runtime.harness.model.model);
          const rows = (): PickerItem[] =>
            models.map((model) => {
              const { label, about } = modelRow(model, found.named);
              return {
                key: model,
                label,
                current: isCurrent(model),
                meta: [
                  about,
                  model === this.settings.auth.model ? 'default' : '',
                  (this.runScopeOnly
                    ? runtime.runOptions.models
                    : this.settings.enabled_models
                  ).length && this.scopedModels().includes(model)
                    ? 'in alt+m'
                    : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
              };
            });
          const source =
            found.status === 'preset'
              ? 'provider presets · '
              : found.status === 'failed'
                ? `endpoint did not list models${this.knownModelsDetail ? ` (${this.knownModelsDetail})` : ''} · `
                : '';
          const list = this.picker(
            'Model',
            rows(),
            (item) => choose(item.key),
            {
              hint:
                source +
                'enter uses it in this session · alt+d also makes it the default · tab adds it to alt+m or takes it out',
              empty: (query) =>
                query.trim()
                  ? `use "${query.trim()}"`
                  : 'No model matches · /models <id> uses an id the endpoint does not list',
              freeText: (text) => choose(text),
              focusKey: models.find(isCurrent) ?? runtime.harness.model.model,
              keys: {
                'alt+d': async (item) => {
                  if (!item || !(await allowed(item.key, newest()))) return;
                  this.inView(view, () => {
                    runtime.setModel(item.key);
                    this.settings.auth.model = item.key;
                    saveSettingsChange(this.home, (saved) => {
                      saved.auth.model = item.key;
                    });
                    if (this.state.picker === list)
                      this.state.picker = undefined;
                    this.notice(
                      `Model → ${item.key}${noteOf(item.key)} · saved as the default`,
                    );
                    this.maybeResumePausedTurn();
                  });
                },
                tab: (item) => {
                  if (!item) return;
                  const scoped = this.runScopeOnly
                    ? runtime.runOptions.models
                    : this.settings.enabled_models;
                  const chosen = scoped.length ? this.scopedModels() : [];
                  const next = chosen.includes(item.key)
                    ? chosen.filter((model) => model !== item.key)
                    : [...chosen, item.key];
                  if (this.runScopeOnly) runtime.runOptions.models = next;
                  else {
                    this.settings.enabled_models = next;
                    saveSettingsChange(this.home, (saved) => {
                      saved.enabled_models = next;
                    });
                  }
                  this.state.picker?.setItems(rows());
                  this.flash(
                    next.length
                      ? `alt+m goes through ${next.length} model${next.length === 1 ? '' : 's'}`
                      : 'alt+m goes through every listed model',
                    2000,
                  );
                },
              },
            },
          );
          let used = '';
          const note = (): void => {
            list.note = [found.kept, used].filter(Boolean).join('\n');
          };
          note();
          this.showUsage(runtime.options.settings, (line) => {
            used = line;
            note();
          });
          if (before)
            void this.loadModels(runtime).then(
              (newer) =>
                this.inView(view, () => {
                  if (this.state.picker !== list) return;
                  found = newer;
                  ({ models } = newer);
                  list.setItems(rows());
                  note();
                  this.repaint();
                }),
              () => {}, // the connection has changed: the list is of the one before
            );
          this.repaint();
        });
      }
      return;
    }
    if (name === 'editor') {
      if (await this.editor())
        this.flash('Loaded from the editor · enter sends');
      return;
    }
    if (name === 'login') {
      this.login();
      return;
    }
    if (name === 'reload') {
      const keys = loadRemap(this.home);
      this.remap = keys.remap;
      for (const problem of keys.problems) this.fail(problem);
      try {
        await runtime.reloadIntegrations();
        runtime.reloadInstructions();
      } catch (error) {
        if (this.ended || runtime.isClosing) return;
        this.inView(view, () =>
          this.fail(
            `Reload partly failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      if (this.ended || runtime.isClosing) return;
      this.inView(view, () => {
        this.settings = structuredClone(runtime.options.settings);
        if (
          runtime.pausedTurn &&
          runtime.usesGatewayModel &&
          isReady(this.settings)
        )
          runtime.refreshConnection(this.settings);
        else runtime.setModel(this.settings.auth.model);
        if (this.theme.mode !== this.settings.theme) {
          this.theme.mode = this.settings.theme;
          this.theme.apply();
        }
        this.notice('Reloaded settings and the model');
        const failed = mcpFailedLine(runtime.mcp.status);
        if (failed) this.fail(failed);
        this.maybeResumePausedTurn();
      });
      this.repaint();
      return;
    }
    this.flash(`Unknown command /${name} · try /help`);
  }
  /**
   * How much of the plan is used, on a list that is open: what is known already, then what the
   * service answers. The list never waits for it, and shows nothing where it cannot be read.
   */
  private showUsage(
    settings: CircleSettings,
    show: (line: string) => void,
  ): void {
    const draw = (view?: PlanUsageView): void => {
      const line = planUsageLine(view);
      if (!line) return;
      show(line);
      this.repaint();
    };
    draw(this.planUsage.view(settings));
    // /login opens one list after the other: they share a reading
    void this.planUsage.read(settings, 10_000).then(draw);
  }
  // /login: setup's questions asked in a list, the URL and the key (as dots) on its search
  // line; Circle signs in only with an API URL and key. Nothing is saved before a model is
  // chosen; esc on the key goes back to the URL, esc on the URL leaves.
  private login(): void {
    const view = this.view;
    const flow = new SetupFlow(this.home);
    this.loginFlow = flow;
    const title = (): string =>
      !flow.keyPage
        ? 'Sign in' + (flow.error ? ` · ${flow.error}` : '')
        : flow.step === 'key'
          ? `Sign in to ${endpointName(flow.baseUrl)}`
          : 'Sign in';
    // Where the key is all that is asked for: the service's own sentence on the last one, whole, and
    // where a key comes from
    const note = (): string =>
      !flow.keyPage
        ? ''
        : [
            flow.error ? `✖ ${flow.error}` : '',
            flow.step === 'key'
              ? `${flow.keySource} To use another address, type it here.`.trim()
              : '',
            flow.step === 'model' ? flow.usage : '',
          ]
            .filter(Boolean)
            .join('\n');
    // What is in use now, with how much of its plan is used
    const now = (usage: string): string =>
      this.settings.initialized
        ? [
            `now ${endpointName(this.settings.auth.base_url)}`,
            this.settings.auth.model,
            usage,
          ]
            .filter(Boolean)
            .join(' · ')
        : 'not signed in';
    const leave = (): void => {
      flow.leave();
      if (this.loginFlow === flow) this.loginFlow = undefined;
    };
    const askUrl = (list: Picker, text: string): void => {
      list.title = title();
      list.note = note();
      list.ask(
        'base url',
        text,
        (typed) => {
          flow.submitUrl(typed);
          // not a URL: say why and ask again
          if (flow.step === 'url') askUrl(list, typed);
          else askKey(list);
        },
        { keys: 'enter continues · esc closes', cancel: () => list.close() },
      );
    };
    const askKey = (list: Picker): void => {
      list.title = title();
      list.note = note();
      list.ask(
        'api key' + (flow.keepsKey ? ' (enter keeps the saved one)' : ''),
        '',
        (typed) => {
          flow.submitKey(typed);
          if (flow.step === 'key') askKey(list);
          else next();
        },
        {
          mask: true,
          keys: 'enter continues · esc goes back',
          cancel: () => {
            flow.restart();
            askUrl(list, flow.baseUrl);
          },
        },
      );
    };
    // The list the URL and the key are asked on; under them, what is in use now.
    const ask = (): void => {
      let usage = '';
      const list = this.picker(
        title(),
        [],
        () => {},
        { empty: () => now(usage) },
        leave,
      );
      if (flow.step === 'key') askKey(list);
      else askUrl(list, flow.baseUrl);
      this.showUsage(this.settings, (line) => {
        usage = line;
      });
      // picker() painted the list before the question was put on it
      this.repaint();
    };
    // The list for the step the answers have reached; at the end, sign in with them.
    const next = (): void =>
      this.inView(view, () => {
        if (this.loginFlow !== flow) return; // left with esc while the endpoint was asked
        if (flow.step === 'done') {
          this.loginFlow = undefined;
          if (this.connectionBusy()) {
            this.fail(
              'Sign in cancelled · wait for all sessions to finish before changing the connection',
            );
            return;
          }
          this.saveConnection(flow);
          // The model chosen here wins over `--model` and the project's
          const chosen = this.settings.auth.model;
          this.applyRunSettings();
          this.settings.auth.model = this.state.model = chosen;
          this.refreshConnections();
          const note = flow.named?.[chosen]?.note;
          this.notice(
            this.settings.auth.protocol === 'chatgpt'
              ? `Signed in with ChatGPT · model ${this.settings.auth.model}`
              : `Signed in to ${endpointName(this.settings.auth.base_url)} · model ${this.settings.auth.model}${note ? ` · ${note}` : ''}`,
            'signed_in',
          );
          this.maybeResumePausedTurn();
        } else if (flow.step === 'probing') {
          this.picker(
            title(),
            [],
            () => {},
            {
              empty: `asking ${endpointName(flow.baseUrl)} for its models…`,
              // What is pasted while it waits can be a key: it is shown nowhere
              idle: true,
            },
            leave,
          );
          void flow.runProbe().then(
            () => next(),
            (error) => this.inView(view, () => this.fail(error)),
          );
        } else if (flow.step === 'protocol')
          this.picker(
            title(),
            [
              { key: 'openai', label: 'OpenAI-style API' },
              { key: 'anthropic', label: 'Anthropic-style API' },
              { key: 'responses', label: 'OpenAI Responses API' },
            ],
            (item) => {
              flow.chooseProtocol(
                PROTOCOLS.indexOf(item.key as (typeof PROTOCOLS)[number]),
              );
              next();
            },
            {
              hint: `${flow.status} · which kind of API is it?`,
              focusKey: PROTOCOLS[flow.focus] ?? 'openai',
            },
            leave,
          );
        else if (flow.step === 'model') {
          const current = this.settings.auth.model;
          const list = this.picker(
            title(),
            flow.models.map((model) => {
              const { label, about } = modelRow(model, flow.named);
              return {
                key: model,
                label,
                current: model === current,
                ...(about ? { meta: about } : {}),
              };
            }),
            (item) => {
              flow.use(item.key);
              next();
            },
            {
              hint: flow.status,
              focusKey: current,
              // An id the endpoint did not list, not checked
              freeText: (text) => {
                flow.use(text);
                next();
              },
              empty: flow.named
                ? 'No model matches'
                : flow.models.length
                  ? 'No model matches · enter uses what you typed'
                  : 'Type the model id your endpoint uses',
            },
            leave,
          );
          list.note = note();
          // picker() painted the list before the note was put on it
          this.repaint();
        } else if (flow.step === 'provider') {
          const list = this.picker(
            title(),
            PROVIDER_PRESETS.map((item) => ({
              key: item.id,
              label: item.name,
            })),
            (item) => {
              flow.chooseProvider(item.key);
              if (flow.step === 'signin') {
                void flow.runSignIn(() => next()).then(() => next());
                next();
              } else ask();
            },
            {
              hint: flow.error || 'which provider?',
              focusKey: flow.startsOn,
            },
            leave,
          );
          this.showUsage(this.settings, (line) => {
            list.note = now(line);
          });
        } else if (flow.step === 'signin') {
          // The browser signs in; the address it ends on can be pasted here instead.
          const list = this.picker(
            'Continue with ChatGPT' + (flow.error ? ` · ${flow.error}` : ''),
            [],
            () => {},
            {
              empty: flow.signInUrl
                ? `Sign in in your browser. If it did not open: ${flow.signInUrl}`
                : 'Opening your browser…',
            },
            () => {
              flow.cancelSignIn();
              leave();
            },
          );
          list.ask(
            'or paste the address the browser ends on',
            '',
            (typed) => {
              flow.submitRedirect(typed);
              if (flow.error) next();
            },
            {
              keys: 'enter continues · esc closes',
              cancel: () => {
                flow.cancelSignIn();
                list.close();
              },
            },
          );
          this.repaint();
        } else ask();
      });
    next();
  }
  /** pbcopy, wl-copy or xclip (clip on Windows); false when none took the text. */
  private async copy(text: string): Promise<boolean> {
    return this.clipboard.copyNative(text);
  }
  /** A press on a subagent page's band: `main` goes back, `prev` and `next` step through. */
  private pageButton(event: Extract<InputEvent, { type: 'mouse' }>): boolean {
    const band = this.state.pageButtons;
    if (
      !band ||
      event.action !== 'press' ||
      event.button !== 0 ||
      event.y !== band.row
    )
      return false;
    const hit = band.spans.find(
      ([start, end]) => event.x >= start && event.x < end,
    );
    if (!hit) return false;
    if (hit[2] === 'back') this.agents.clear();
    else
      this.agents.handle(
        hit[2] === 'prev' ? 'left' : 'right',
        '',
        (this.state.subagents ?? []).map((agent) => agent.id),
        '',
      );
    this.state.scroll = 0;
    this.repaint();
    return true;
  }
  /** A press on a subagent's row in the strip opens its page. */
  private stripClick(event: Extract<InputEvent, { type: 'mouse' }>): boolean {
    const strip = this.state.stripAgents;
    if (!strip || event.action !== 'press' || event.button !== 0) return false;
    const id = strip.ids[event.y - strip.row];
    if (!id) return false;
    this.agents.open(id);
    this.state.hoverAgent = undefined;
    this.state.scroll = 0;
    this.repaint();
    return true;
  }
  /** A mouse event for the selection; a press on a task row opens the task instead. */
  private selectionMouse(
    event: Extract<InputEvent, { type: 'mouse' }>,
  ): boolean {
    if (
      event.action === 'press' &&
      /^ . Agent\(/.test(stripAnsi(this.frameRows[event.y] ?? '')) &&
      this.state.subagents?.length
    )
      return false;
    const taken = this.selection.mouse(event);
    // A press draws the whole frame, as a key does: what changed without a draw, such as the
    // plan's focus or the branch, shows. The drag after it moves the selection alone.
    if (taken && event.action === 'press') this.repaint();
    return taken;
  }
  /** Open a workflow run's page. Pages are exclusive: it leaves a subagent's, a job's and a terminal's. */
  private openWorkflow(id: string): void {
    this.agents.clear();
    this.state.agentDetail = undefined;
    this.state.jobDetail = undefined;
    this.state.terminalDetail = undefined;
    this.state.terminalAttached = false;
    this.state.find = undefined;
    this.state.hoverJob = undefined;
    this.state.workflowPage = workflowPageState(id);
    this.state.scroll = 0;
    this.repaint();
  }
  /** The runs started here, which is all a page and the strip need. The page of a run that only the folder keeps needs that too. */
  private workflowPageRuns(run: string): WorkflowRunView[] {
    const started = this.runtime?.workflowRunViews(undefined, false) ?? [];
    return started.some((one) => one.id === run)
      ? started
      : (this.runtime?.workflowRunViews() ?? []);
  }
  /** The run whose page is open, as it stands now, and what the page's keys move through. */
  private workflowOpen():
    | {
        run: WorkflowRunView;
        page: WorkflowPageState;
        phases: number;
        order: number[];
      }
    | undefined {
    const page = this.state.workflowPage;
    const run = page
      ? this.workflowPageRuns(page.run).find((one) => one.id === page.run)
      : undefined;
    return page && run
      ? { run, page, ...workflowListing(run, page) }
      : undefined;
  }
  private setWorkflowPage(next: Partial<WorkflowPageState>): void {
    if (this.state.workflowPage)
      this.state.workflowPage = { ...this.state.workflowPage, ...next };
  }
  /** The agent before or after the one in focus, round the list as it is ordered. */
  private stepWorkflowAgent(by: number): void {
    const open = this.workflowOpen();
    if (!open?.order.length) return;
    const at = Math.max(0, open.order.indexOf(open.page.agent ?? -1));
    this.setWorkflowPage({
      agent: open.order[(at + by + open.order.length) % open.order.length],
      listTop: undefined,
      recordBack: 0,
    });
  }
  /** What a row or button of the run's page does, for a click and for the key that does the same. */
  private workflowAct(action: WorkflowAction): void {
    const page = this.state.workflowPage;
    if (!page) return;
    if (action.kind === 'phase')
      this.setWorkflowPage({
        view: 'phases',
        phase: action.phase,
        listTop: undefined,
      });
    else if (action.kind === 'agent')
      this.setWorkflowPage({
        view: 'agents',
        agent: action.agent,
        recordBack: 0,
        ...(page.view === 'phases' ? { listTop: undefined } : {}),
      });
    else if (action.button === 'main') this.state.workflowPage = undefined;
    else if (action.button === 'phases')
      this.setWorkflowPage({
        view: 'phases',
        listTop: undefined,
        recordBack: 0,
      });
    else if (action.button === 'prev') this.stepWorkflowAgent(-1);
    else if (action.button === 'next') this.stepWorkflowAgent(1);
    else if (action.button === 'filter')
      this.setWorkflowPage({
        filter:
          WORKFLOW_FILTERS[
            (WORKFLOW_FILTERS.indexOf(page.filter) + 1) %
              WORKFLOW_FILTERS.length
          ]!,
        listTop: undefined,
      });
    else this.stopWorkflow();
  }
  /** Stop the agent in focus, or with the phases in view the whole run, after a card asks. */
  private stopWorkflow(): void {
    const open = this.workflowOpen();
    const runtime = this.runtime;
    if (!open || !runtime) return;
    const { run, page } = open;
    const agent =
      page.view === 'agents' && page.agent !== undefined
        ? run.agents[page.agent]
        : undefined;
    void (async () => {
      if (page.view === 'agents') {
        if (!agent || !['running', 'queued'].includes(agent.state)) return;
        const step = stepName(agent.label, agent.state === 'running');
        if (
          (await this.askChoice(`stop ${step}`, `workflow ${run.name}`, [
            'stop agent',
            'keep running',
          ])) === 'stop agent'
        )
          runtime.stopWorkflowAgent(run.id, agent.index);
      } else if (run.status === 'running') {
        if (
          (await this.askChoice(
            `stop ${run.job ?? run.id}`,
            `workflow ${run.name}`,
            ['stop workflow', 'keep running'],
          )) === 'stop workflow'
        )
          await runtime.stopWorkflow(run.id);
      }
      this.repaint();
    })().catch((error) => this.fail(error));
  }
  private workflowKey(key: string, char: string): void {
    const open = this.workflowOpen();
    if (!open) {
      this.state.workflowPage = undefined;
      return;
    }
    const { page } = open;
    // How far a page key goes, and where the list stands: from what was last drawn
    const drawn = this.state.workflowView?.page;
    const rows = drawn?.page ?? 10;
    const back = (): void => {
      if (page.view === 'agents')
        this.setWorkflowPage({
          view: 'phases',
          listTop: undefined,
          recordBack: 0,
        });
      else this.state.workflowPage = undefined;
    };
    if (key === 'escape') {
      if (page.query) this.setWorkflowPage({ query: '', listTop: undefined });
      else back();
    } else if (key === 'ctrl+u') {
      if (page.query) this.setWorkflowPage({ query: '', listTop: undefined });
    } else if (key === 'backspace') {
      if (page.query)
        this.setWorkflowPage({
          query: Array.from(page.query).slice(0, -1).join(''),
          listTop: undefined,
        });
      else back();
    } else if (key === 'up' || key === 'down') {
      const by = key === 'up' ? -1 : 1;
      if (page.view === 'agents') this.stepWorkflowAgent(by);
      else if (open.phases)
        this.setWorkflowPage({
          phase:
            (Math.min(page.phase, open.phases - 1) + by + open.phases) %
            open.phases,
          listTop: undefined,
        });
    } else if ((key === 'left' || key === 'right') && page.view === 'agents')
      this.stepWorkflowAgent(key === 'left' ? -1 : 1);
    else if (key === 'enter') {
      if (page.view === 'phases' && open.order.length)
        this.workflowAct({ kind: 'agent', agent: open.order[0]! });
    } else if (key === 'tab')
      this.workflowAct({ kind: 'button', button: 'filter' });
    else if (key === 'ctrl+k')
      this.workflowAct({ kind: 'button', button: 'stop' });
    else if (key === 'pageup' || key === 'pagedown') {
      const by = key === 'pageup' ? rows : -rows;
      if (page.view === 'agents')
        this.setWorkflowPage({ recordBack: Math.max(0, page.recordBack + by) });
      else
        this.setWorkflowPage({
          listTop: Math.max(0, (drawn?.listAt ?? page.listTop ?? 0) - by),
        });
    } else if (key === 'home' && page.view === 'agents')
      this.setWorkflowPage({ recordBack: Number.MAX_SAFE_INTEGER });
    else if (key === 'end' && page.view === 'agents')
      this.setWorkflowPage({ recordBack: 0 });
    else {
      const typed = printable(key, char);
      if (typed)
        this.setWorkflowPage({ query: page.query + typed, listTop: undefined });
    }
  }
  /** The row or button of the run's page at a place on the screen. */
  private workflowHit(x: number, y: number): WorkflowHit | undefined {
    const view = this.state.workflowView;
    if (!view || this.state.dialog || this.state.picker) return undefined;
    return view.page.hits.find(
      (hit) =>
        y === (hit.band ? view.bandRow : view.top + hit.row) &&
        x >= hit.from &&
        x < hit.to,
    );
  }
  private workflowDetail(): string | undefined {
    const page = this.state.workflowPage;
    if (page?.view !== 'agents') return;
    return this.state.workflowRuns
      ?.find((run) => run.id === page.run)
      ?.agents.find((agent) => agent.index === page.agent)?.session;
  }
  /** The strip opens the clicked run or background agent. Page rows and buttons act on that view. */
  private workflowClick(
    event: Extract<InputEvent, { type: 'mouse' }>,
  ): boolean {
    if (
      event.action !== 'press' ||
      event.button !== 0 ||
      this.state.dialog ||
      this.state.picker
    )
      return false;
    const jobs = this.state.stripJobs;
    const child = jobs?.agents[event.y - jobs.row];
    if (child) {
      this.state.jobDetail = undefined;
      this.state.terminalDetail = undefined;
      this.state.terminalAttached = false;
      this.state.workflowPage = undefined;
      this.state.find = undefined;
      this.state.hoverAgent = undefined;
      this.state.hoverJob = undefined;
      this.agents.open(child);
      this.state.scroll = 0;
      this.repaint();
      return true;
    }
    const run = jobs?.runs[event.y - jobs.row];
    if (run) {
      this.openWorkflow(run);
      return true;
    }
    const hit = this.workflowHit(event.x, event.y);
    if (!hit) return false;
    this.workflowAct(hit.action);
    this.repaint();
    return true;
  }
  /** The wheel over a column of the run's page: three rows of its list, or of its record. */
  private workflowWheel(
    event: Extract<InputEvent, { type: 'mouse' }>,
  ): boolean {
    const view = this.state.workflowView;
    const page = this.state.workflowPage;
    if (!view || !page || event.action !== 'wheel') return false;
    if (event.y < view.top || event.y >= view.top + view.page.rows.length)
      return false;
    const column = view.page.wheels.find(
      (one) => event.x >= one.from && event.x < one.to,
    );
    if (!column) return false;
    const by = event.button === 0 ? -3 : 3;
    if (column.moves === 'list')
      this.setWorkflowPage({
        listTop: Math.min(
          view.page.listLast,
          Math.max(0, (page.listTop ?? view.page.listAt) + by),
        ),
      });
    else
      this.setWorkflowPage({
        recordBack: Math.min(
          view.page.recordLast,
          Math.max(0, page.recordBack - by),
        ),
      });
    return true;
  }
  // The conversation, or the record that is open, by `rows` (positive goes back towards
  // the start), never past either end: rows past the top would have to be scrolled back
  // before anything moved.
  private scrollBy(rows: number): void {
    const top = this.state.view?.maxScroll ?? Number.MAX_SAFE_INTEGER;
    const scroll = Math.max(0, Math.min(top, this.state.scroll + rows));
    if (scroll === this.state.scroll) return;
    this.state.promptAnchor = undefined;
    this.state.scroll = scroll;
  }
  // The subagents the strip shows, one row along; the window then stays where the wheel
  // left it until a key moves the selection.
  private scrollStrip(step: number): void {
    const running = (this.state.subagents ?? [])
      .filter(
        (agent) =>
          !agent.background && ['running', 'waiting'].includes(agent.state),
      )
      .map((agent) => agent.id);
    const first = Math.max(
      0,
      running.indexOf(this.state.stripAgents?.ids[0] ?? ''),
    );
    const last = Math.max(
      0,
      running.length - (this.state.stripAgents?.ids.length ?? 0),
    );
    const start = this.wheelPending
      ? Math.min(last, this.state.stripStart ?? first)
      : first;
    this.state.stripStart = Math.min(last, Math.max(0, start + step));
  }
  // The strip row and the page button under the mouse; a repaint only when that changed.
  private hover(event: Extract<InputEvent, { type: 'mouse' }>): void {
    const strip = this.state.stripAgents;
    const agent = strip ? strip.ids[event.y - strip.row] : undefined;
    const band = this.state.pageButtons;
    const button =
      band && event.y === band.row
        ? band.spans.find(
            ([start, end]) => event.x >= start && event.x < end,
          )?.[2]
        : undefined;
    // A workflow's row in the strip, and a row or button of a workflow run's page
    const jobs = this.state.stripJobs;
    const at = jobs ? event.y - jobs.row : -1;
    const job =
      jobs && (jobs.runs[at] || jobs.agents[at]) ? jobs.jobs[at] : undefined;
    const hit = this.workflowHit(event.x, event.y)?.key;
    if (
      agent === this.state.hoverAgent &&
      button === this.state.hoverButton &&
      job === this.state.hoverJob &&
      hit === this.state.workflowHover
    )
      return;
    this.state.hoverAgent = agent;
    this.state.hoverButton = button;
    this.state.hoverJob = job;
    this.state.workflowHover = hit;
    this.repaint();
  }
  private scrollTranscript(delta: number): void {
    const view = this.state.viewport;
    this.state.scroll = Math.min(
      view ? Math.max(0, view.total - view.height) : Infinity,
      Math.max(0, this.state.scroll - delta),
    );
    this.repaint();
  }
  private copySelection(text: string): void {
    const view = this.view;
    void this.clipboard.copySelection(text).then(
      () =>
        this.inView(view, () =>
          this.flash(`Copied ${Array.from(text).length} chars`),
        ),
      (error) => this.inView(view, () => this.fail(error)),
    );
  }
  // $VISUAL, $EDITOR, or nvim, vim or nano (notepad on Windows), on the draft in full; what
  // it leaves in the file comes back to the box, whatever the editor exits with.
  /**
   * Lends the terminal to the person's editor for one file, and takes it back when the editor
   * ends. False, with the reason in the conversation, when there is no editor or it does not start.
   */
  private async editFile(path: string): Promise<boolean> {
    if (this.externalEditor) throw new Error('an editor is already running');
    const words = editorCommand(process.env, this.terminal.platform);
    if (!words) {
      this.fail('No $VISUAL / $EDITOR set, and no nvim, vim or nano found');
      return false;
    }
    this.lendTerminal();
    try {
      try {
        await new Promise<void>((resolveEditor, reject) => {
          const child = spawn(words[0]!, [...words.slice(1), path], {
            cwd: this.workspace,
            stdio: 'inherit',
          });
          child.once('error', reject);
          child.once('exit', () => resolveEditor());
        });
      } finally {
        this.takeTerminal();
      }
      return true;
    } catch (error) {
      this.fail(
        `Could not open the editor: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    }
  }
  private async editor(): Promise<boolean> {
    if (this.externalEditor) throw new Error('an editor is already running');
    if (!editorCommand(process.env, this.terminal.platform)) {
      this.fail('No $VISUAL / $EDITOR set, and no nvim, vim or nano found');
      return false;
    }
    const directory = mkdtempSync(join(tmpdir(), 'circle-editor-'));
    const path = join(directory, 'draft.md');
    try {
      // The editor gets the draft in full, pastes written out
      writeFileSync(path, this.composer.modelText(this.state.draft), {
        mode: 0o600,
      });
      if (!(await this.editFile(path))) return false;
      // Back in the box like a paste: a long text folded again
      const edited = readFileSync(path, 'utf8').replace(/\n+$/, '');
      const keptPaths = new Set([
        ...mentions(edited).map((one) => resolve(one)),
        ...(this.view.stashedImages ?? []),
      ]);
      this.discardUnsentImages(this.view, keptPaths);
      this.composer.clear();
      this.composer.paste(edited);
      return true;
    } catch (error) {
      this.fail(
        `Could not open the editor: ${error instanceof Error ? error.message : String(error)}`,
      );
      return false;
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  private beginClose(): AgentRuntime[] {
    const runtimes = this.sessions
      ? [...this.sessions.values()]
      : this.runtime
        ? [this.runtime]
        : [];
    for (const runtime of runtimes) runtime.beginClose();
    return runtimes;
  }
  /** /exit. A running turn is stopped first, and the screen says so. */
  private leave(): void {
    if (this.ended || this.leaving) return;
    const runtimes = this.beginClose();
    if (!runtimes.some((runtime) => runtime.busy && !runtime.viewOnly)) {
      this.exit(0);
      return;
    }
    this.leaving = true;
    this.notice('Leaving · stopping the turn');
    this.repaint();
    void Promise.allSettled(
      runtimes.map((runtime) =>
        runtime.busy && !runtime.viewOnly
          ? runtime.cancel({ keepQueue: false })
          : Promise.resolve(),
      ),
    ).finally(() => this.exit(0));
  }
  exit(code: number): void {
    if (this.ended) return;
    this.ended = true;
    this.beginClose();
    this.pending?.abort?.();
    this.done(code);
  }
  async wait(): Promise<number> {
    return this.completion;
  }
  // Once: the exit guard and runTui may both close, and the lines are written only once.
  close(): Promise<void> {
    this.closing ??= this.closeOnce();
    return this.closing;
  }
  private async closeOnce(): Promise<void> {
    this.ended = true;
    this.beginClose();
    this.planUsage.stop();
    this.off?.();
    this.offSignals?.();
    for (const view of this.views.values()) {
      view.interactions.close();
      view.pending?.abort?.();
      if (view.flashTimer) clearTimeout(view.flashTimer);
      view.selection.close();
    }
    this.input.close();
    this.theme.close();
    if (this.animation) clearInterval(this.animation);
    if (this.flashTimer) clearTimeout(this.flashTimer);
    if (this.renderTimer) clearTimeout(this.renderTimer);
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.selection.close();
    process.stdout.off('resize', this.resizeListener);
    process.off('SIGINT', this.signalListener);
    // Windows cooked reads retain the current screen buffer. Finish restoring
    // the main buffer before enabling line input; Windows TTY writes are async.
    const terminalErrors: unknown[] = [];
    this.terminalStatus.close();
    try {
      await this.terminal.write(
        '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?25h\x1b[?1049l\x1b[23;0t',
        true,
      );
    } catch (error) {
      terminalErrors.push(error);
    }
    try {
      await this.terminal.settle?.();
    } catch (error) {
      terminalErrors.push(error);
    }
    try {
      this.terminal.input(false);
    } catch (error) {
      terminalErrors.push(error);
    }
    // Once the screen is gone: the jobs that leaving stopped, then the
    // command that opens this conversation again.
    const runtime = this.runtime;
    const jobs = [...this.views.keys()].reduce(
      (sum, owner) => sum + runningJobs(owner),
      0,
    );
    const hint = runtime ? resumeHint(runtime, this.workspace) : '';
    await Promise.all([
      this.sessions?.close() ?? runtime?.close(),
      ...[...this.browsers.values()].map((browser) => browser.close()),
      ...[...this.terminals.values()].map((terminals) => terminals.close()),
    ]);
    if (terminalErrors.length)
      throw new AggregateError(terminalErrors, 'terminal restoration failed');
    for (const line of [stoppedJobsLine(jobs), hint])
      if (line) this.terminal.write(line + '\n');
  }
}
export async function runTui(
  options: Omit<RuntimeOptions, 'approve' | 'question'> & {
    init?: boolean;
    trust?: boolean;
    pickSession?: boolean;
    prompts?: string[];
    // Reads the files named on the command line, for the first message
    attached?: (shown: (body: string) => string, goal?: boolean) => string;
    // What the conversation shows for each prompt, when it differs (`@file`)
    shown?: string[];
  },
): Promise<number> {
  const app = new SessionApp(options.workspace, options.home, options.settings);
  app.start();
  try {
    if (!(await app.initialize(options.init, options.trust))) return 0;
    app.applyRunSettings(options.modelOverride);
    await app.attach({
      ...options,
      suppressInterruptedContinue: Boolean(
        options.prompts?.length || options.attached,
      ),
    });
    void app.checkForUpdate();
    if (options.pickSession) await app.command('resume', '');
    void app.begin(options.prompts ?? [], options.attached, options.shown);
    return await app.wait();
  } finally {
    await app.close();
  }
}

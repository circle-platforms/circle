import { RestoreConflict } from '../file_rewind.js';
import { fileNotice } from '../file_notice.js';
import { signOutOfChatGPT } from '../chatgpt_plan.js';
import {
  knowledgeCommand,
  structuredMemoryCommand,
} from './knowledge_commands.js';
import { botCommand } from './bot_commands.js';
// The slash commands of the full-screen interface. SessionApp keeps /models, /login, /reload
// and /editor, which use its own state, and routes every command through runCommand.
import { randomUUID } from 'node:crypto';
import { autoMemoryPinned } from '../auto_memory.js';
import { mcpFailedLine, mcpNotConnected } from '../mcp_loader.js';
import { networkSummary } from '../net.js';
import { isClaude } from '../model_catalog.js';
import { modelProfile, THINKING_BUDGET } from '../model_profiles.js';
import { cacheRateLabel, formatCosts } from '../pricing.js';
import { openCodeName } from '../opencode.js';
import {
  clock,
  LIMIT_WORDS,
  usedPercent,
  type PlanLimit,
  type PlanUsageReader,
  type PlanUsageView,
} from '../plan_usage.js';
import { OPENCODE_PROTOCOL, pricedPerCall } from '../protocols.js';
import { hookFileShown } from '../hooks.js';
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import type { AgentRuntime } from '../runtime.js';
import { sessionSearchText } from '../session_search.js';
import {
  clearCredentials,
  defaultAuth,
  isFolderTrusted,
  loadSettings,
  saveSettingsChange,
  VARIABLE_NAME,
  settingsForRun,
  withConnectionLock,
  type CircleSettings,
} from '../settings.js';
import {
  removeSecret,
  saveSecret,
  secretNames,
  loadSecrets,
} from '../secrets.js';
import { loadProfiles, profileTarget } from '../terminal/profiles.js';
import {
  consoleForEndpoint,
  listOnboardingCheckpoints,
  runOnboardingForeignScan,
  runOnboardingPrecheck,
} from '../onboarding_tools.js';
import {
  describeCheckpoint,
  loadOnboardingCheckpoint,
  pendingOnboardingDevices,
  summarizeCheckpoint,
} from '../onboarding_checkpoint.js';
import type {
  Picker,
  PickerItem,
  PickerOptions,
} from '../ink/components/picker.js';
import { palette } from '../ink/theme.js';
import {
  hangingWrap,
  noticeColumns,
  pad,
  stringWidth,
  stripAnsi,
  truncate,
  wrap,
  wrapHang,
} from '../ink/string_width.js';
import { plainPreview, sessionRowLabels } from './session_label.js';
import { DONE_MARK } from './notice_marks.js';
import {
  isSessionMode,
  SESSION_MODES,
  type SessionMode,
} from '../approvals.js';
import {
  addFileRule,
  dropFileRule,
  ruleFileFor,
  ruleSources,
  type RuleEffect,
} from '../approval_rules.js';
import { transcriptRows, type ScreenState } from './render.js';
import { workflowBar } from './strip_rows.js';
import { elapsed, type Job } from '../jobs.js';
import { workflowSummary, type WorkflowRunView } from '../workflows.js';
import { emptyUsage } from '../types.js';
import { EFFORT_LEVELS } from '../model.js';
import { exportKind, toHtml } from '../session_export.js';
import { discoverCustomCommands, expandCommandTemplate } from '../commands.js';
import {
  discoverSkills,
  findSkill,
  loadSkillBody,
  type SkillInfo,
} from '../skills.js';
import {
  instructionBytes,
  type LoadedInstruction,
} from '../instruction_files.js';
import { shownPath } from '../plan_file.js';
import {
  addMemory,
  allMemoryEntries,
  memoryEntries,
  memoryState,
  memoryTargetFor,
  memoryTargets,
  removeMemory,
} from '../memory_write.js';
import { readPrompt } from '../system_prompt.js';
import type { UntrustedCertificateChallenge } from '../tls_trust.js';
import {
  automationText,
  goalWent,
  loopDue,
} from '../session_automation_text.js';
import { AutomationRefused } from '../session_goal.js';
import { goalClock } from './automation_line.js';
import { formatHotkeys } from './hotkeys_text.js';
import { BUILTIN_SLASH, variableCopy } from './slash_commands.js';
import type { ScreenSnapshot, UndoHistory } from './undo_history.js';
import {
  conversationTree,
  pathTo,
  rowText,
  treeRow,
  walk,
} from './conversation_tree.js';

export interface CommandHost {
  readonly runtime: AgentRuntime;
  /**
   * False when the current session is still empty, so /new does not open another. `new`: the
   * goal and the loops of the session that is left go; otherwise its goal pauses.
   */
  createSession?(leaving?: 'new' | 'switch'): Promise<boolean | void>;
  openSession?(id: string): Promise<void>;
  deleteSession?(id: string): Promise<void>;
  /** Opens this conversation again in the folder typed, asking for trust when it has none. */
  moveSession?(typed: string): Promise<void>;
  selected?(): boolean;
  refreshConnection?(): void;
  sessionStatus?(id: string): string | undefined;
  /** Another terminal runs this session: nothing here may change it. */
  heldElsewhere?(id: string): boolean;
  importSession?(text: string): Promise<void>;
  readonly home: string;
  readonly workspace: string;
  settings: CircleSettings;
  readonly state: ScreenState;
  readonly undo: UndoHistory;
  // The local share copy /share wrote, which /unshare deletes.
  shared?: string;
  previousSession: string;
  notice(text: string, code?: string): void;
  /** Takes every notice off the screen, for a command that draws the screen again. */
  clearNotices(): void;
  flash(text: string, ttl?: number): void;
  fail(error: unknown, code?: string): void;
  repaint(): void;
  /** Look again at a view-only session's lock and take it when it is free. */
  watchLease?(): void;
  picker(
    title: string,
    items: PickerItem[],
    choose: (item: PickerItem) => Promise<void> | void,
    options?: PickerOptions,
  ): void;
  closePicker(): void;
  // The box's text, with the long pastes its placeholders stand for.
  setDraft(text: string, pastes?: Record<string, string>): void;
  /** A refused command goes back to an empty input box, as it was typed there. */
  giveBack?(command: string): void;
  // A finished job does not start a turn of its own until you send something.
  snoozeJobs(): void;
  /** What is typed from now on waits for that. */
  holdTyped?(until: Promise<void>): void;
  // A message for the model, never read as a command.
  // `automatic`: the words are an extension's, not the person's.
  send(text: string, automatic?: true): Promise<void>;
  command(name: string, args: string): Promise<void>;
  setTheme(mode: CircleSettings['theme']): void;
  /** Every conversation open in this window, the current one with them. */
  eachRuntime?(act: (runtime: AgentRuntime) => void): void;
  trustWorkspace(): void;
  /** Open a file in the person's editor and wait until it is closed: false when there is none or it did not start. */
  editFile?(path: string): Promise<boolean>;
  clipboard(text: string): Promise<boolean>;
  // While `list` is open it takes `rows()` again whenever a job starts, changes or ends. Following also says that the list
  // only shows the jobs: a job that ends while it is open still starts its turn. Never follow a list the person chooses from.
  followJobs(list: Picker, rows: () => PickerItem[]): void;
  // Open the page of a subagent of this conversation, by its session: false when there is none.
  openAgent?(id: string): boolean;
  // Open the page of a workflow run of this conversation.
  openWorkflow?(id: string): void;

  // This conversation's device terminals, when the app drives them.
  terminals?(): import('../terminal/sessions.js').TerminalSessions | undefined;
  // While `list` is open it takes `rows()` again whenever a console opens, changes or closes.
  followTerminals?(list: Picker, rows: () => PickerItem[]): void;
  // Open a console's page, connect a saved profile, or cut a console: the person's acts.
  openTerminal?(id: string): void;
  connectTerminal?(name: string): Promise<void>;
  cutTerminal?(id: string): Promise<void>;
  /** How much of the connection's plan is used. */
  readonly planUsage: PlanUsageReader;
  // The footer's ctx is unknown until the next answer (after /undo and /redo, as in 0.5.0).
  // The footer's ctx is unknown until the next answer (after /undo and /redo).
  clearContextMeter(): void;
  // A value typed on a masked card, never in the input box; null when cancelled.
  secretValue(body: string): Promise<string | null>;
  confirmCertificate?(
    challenge: UntrustedCertificateChallenge,
    signal?: AbortSignal,
  ): Promise<'once' | 'always' | 'reject'>;
}
type Handler = (host: CommandHost, args: string) => Promise<void> | void;

// What may run while a turn is running; the rest wait for it to end. Read-only views,
// credentials and busy-aware toggles are in: they touch neither the session nor the model.
const BUSY_OK = new Set([
  'queue',
  'goal',
  'loop',
  'yolo',
  'mode',
  'approvals',
  'settings',
  'session',
  'usage',
  'themes',
  'agents',
  'mcp',
  'bot',
  'hooks',
  'copy',
  'export',
  'share',
  'unshare',
  'thinking',
  'details',
  'name',
  'tree',
  'jobs',
  'workflows',
  'terminals',
  'logout',
  'new',
  'resume',
  'continue',
  'fork',
  'clone',
]);
// These only show a list when they have no argument. With one they change what the turn
// works with: `/skill <name>` writes into the conversation the turn is writing, and
// `/extensions reload` replaces the tools it may be calling. That form waits.
const BUSY_OK_BARE = new Set([
  'skill',
  'extensions',
  'bridge',
  'memory',
  'knowledge',
]);
const BUSY_WORDS: Record<string, string> = {
  models: 'Busy · switch models when the turn has finished',
  skill: 'Busy · load the skill when the turn has finished',
  extensions: 'Busy · reload extensions when the turn has finished',
  effort: 'Busy · change the thinking depth when the turn has finished',
  resume: 'Busy · switch sessions when the turn has finished',
  bridge: 'Busy · open the bridge when the turn has finished',
  memory: 'Busy · write the memory line when the turn has finished',
};
// The view-only screen shows a session another terminal runs, and cannot change it.
// These would: they write its name, its messages, its approvals or its branch. A list
// or a copy (/fork, /clone, /export) is still fine.
const VIEW_ONLY_REFUSED = new Set([
  'compact',
  'import',
  'approvals',
  'rewind',
  'goal',
  'loop',
]);
const VIEW_ONLY_REFUSED_WITH_ARGS = new Set([
  'name',
  'skill',
  'bridge',
  'memory',
  'knowledge',
]);
const VIEW_ONLY_WORDS = 'view only · another terminal runs this session';
const THEMES = ['auto', 'dark', 'light'] as const;
const DOUBLE_ESCAPE = ['tree', 'fork', 'none'] as const;
const DEPTH_NOTES: Record<string, string> = {
  minimal: '~1k tokens',
  low: '~2k',
  medium: '~8k',
  high: '~16k',
  xhigh: '~32k',
  max: 'as much as the model allows',
};

/** What stands beside the depths: the tokens that an older Claude model is sent, for any other a rough idea of the word. */
function depthNotes(runtime: AgentRuntime): Record<string, string> {
  const { auth } = runtime.options.settings;
  const { model } = runtime.harness.model;
  const api =
    auth.protocol === OPENCODE_PROTOCOL
      ? runtime.catalog.openCode.model(auth.base_url, model)?.protocol
      : auth.protocol;
  const profile =
    api === 'anthropic' && isClaude(model)
      ? modelProfile(api, model)
      : undefined;
  if (!profile || profile.reasoning_effort_levels?.length) return DEPTH_NOTES;
  return Object.fromEntries(
    Object.entries(THINKING_BUDGET).map(([level, tokens], index) => [
      level,
      `~${Math.round(tokens / 1000)}k${index ? '' : ' tokens'}`,
    ]),
  );
}

const reason = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
export function shortPath(path: string): string {
  const home = homedir();
  return path === home ||
    path.startsWith(home + '/') ||
    path.startsWith(home + '\\')
    ? '~' + path.slice(home.length)
    : path;
}
// The folder name. The session row is already dim, so the full path is not repeated.
// `https://gateway.example/v1` as `gateway.example/v1`: short enough for a list.
export function endpointName(url: string): string {
  return url
    .trim()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, '')
    .replace(/\/+$/, '');
}
export function pathTail(path: string): string {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.at(-1) || path;
}
// `3m`, `5h`, `2d`: how long ago, for lists.
export function sessionAge(updated: number, now = Date.now()): string {
  const gone = Math.max(0, (now - updated) / 1000);
  for (const [unit, size] of [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
  ] as const)
    if (gone >= size) return `${Math.floor(gone / size)}${unit}`;
  return 'now';
}
function expandHome(path: string): string {
  return path === '~' || path.startsWith('~/') || path.startsWith('~\\')
    ? join(homedir(), path.slice(1))
    : path;
}
function isFile(path: string, detail?: { error?: unknown }): boolean {
  try {
    return statSync(path).isFile();
  } catch (error) {
    if (detail) detail.error = error;
    return false;
  }
}
// The time in UTC as export names carry it: 20261009-142501.
function stamp(now = new Date()): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  return (
    `${now.getUTCFullYear()}${two(now.getUTCMonth() + 1)}${two(now.getUTCDate())}-` +
    `${two(now.getUTCHours())}${two(now.getUTCMinutes())}${two(now.getUTCSeconds())}`
  );
}
function sessionTitle(host: CommandHost): string {
  return host.runtime.store.get(host.runtime.session.id)?.title || 'new';
}

// Help, hotkeys and exit first; then custom commands, which may replace a built-in one and
// are queued like any message; then the turn check, then extension commands. Returns false
// for a built-in command that is not handled here.
export async function runCommand(
  host: CommandHost,
  name: string,
  args: string,
  exit: () => void,
): Promise<boolean> {
  if (name === 'exit') {
    exit();
    return true;
  }
  if (name === 'help' || name === 'hotkeys') {
    HANDLERS[name]!(host, args);
    return true;
  }
  const runtime = host.runtime;
  const custom = discoverCustomCommands(host.workspace, host.home).find(
    (command) => command.name === name,
  );
  if (custom) {
    const prompt = await expandCommandTemplate(
      custom.template,
      args,
      runtime.sandbox,
      new AbortController().signal,
      (text) => runtime.jobs.redact(text, runtime.session.id, [args]),
    );
    await host.send(prompt);
    return true;
  }
  if (
    runtime.busy &&
    !BUSY_OK.has(name) &&
    !(BUSY_OK_BARE.has(name) && !args.trim())
  ) {
    host.flash(
      BUSY_WORDS[name] ?? 'Busy · wait for the current turn to finish',
      4000,
    );
    if (!host.state.draft) host.setDraft(`/${name}${args ? ' ' + args : ''}`);
    return true;
  }
  if (
    runtime.viewOnly &&
    (VIEW_ONLY_REFUSED.has(name) ||
      (VIEW_ONLY_REFUSED_WITH_ARGS.has(name) && args.trim()))
  ) {
    host.flash(VIEW_ONLY_WORDS, 4000);
    if (args.trim()) host.giveBack?.(`/${name} ${args}`);
    return true;
  }
  const extension = runtime.extensions.commands().get(name);
  if (extension) {
    try {
      await extension.handler(args, {
        workspace: host.workspace,
        toast: (message) => host.notice(message),
        // A line on screen; the model does not see it.
        append: (message) => host.notice(message),
        // An extension's words, but for the arguments the person typed
        sendUserMessage: (message) => {
          void host
            .send(
              runtime.jobs.redact(message, runtime.session.id, [args]),
              true,
            )
            .catch((error) => host.fail(error));
        },
        // The conversation has a row for a server that waits for its sign-in
        showsSignIns: true,
        ...(host.confirmCertificate
          ? { confirmCertificate: host.confirmCertificate }
          : {}),
      });
    } catch (error) {
      host.fail(`/${name} failed: ${reason(error)}`);
    }
    return true;
  }
  const handler = HANDLERS[name];
  if (!handler) return false;
  try {
    await handler(host, args);
  } catch (error) {
    host.fail(`/${name} failed: ${reason(error)}`);
  }
  return true;
}

function aligned(prefix: string, body: string): string {
  return hangingWrap(prefix, body, noticeColumns()).join('\n');
}
/**
 * A row of /extensions: its columns and, beside them, what the extension adds and says of itself, which goes on under
 * its own column. Where the columns leave that text less than a third of the line, it goes under the row instead, set
 * in, so that a narrow terminal still shows where each row begins.
 */
export function extensionRow(
  head: string,
  body: string,
  columns = noticeColumns(),
): string {
  if (columns - stringWidth(head) >= Math.floor(columns / 3))
    return hangingWrap(head, body, columns).join('\n');
  return [
    ...(head.trim() ? wrap(head.trimEnd(), columns) : []),
    ...hangingWrap('  ', body, columns),
  ].join('\n');
}
function help(host: CommandHost): void {
  const custom: [string, string][] = discoverCustomCommands(
    host.workspace,
    host.home,
  ).map((command) => [
    `${command.name} ${command.argument_hint}`.trim(),
    command.description,
  ]);
  for (const command of host.runtime.extensions.commands().values())
    custom.push([command.name, command.description]);
  const lines = ['Available commands:', ''];
  for (const command of BUILTIN_SLASH) {
    const alias = command.aliases?.length
      ? ` (${command.aliases.map((name) => '/' + name).join(', ')})`
      : '';
    lines.push(
      aligned(`  /${command.name.padEnd(10)} `, command.description + alias),
    );
  }
  if (custom.length) {
    lines.push('', 'Custom commands:');
    for (const [name, description] of custom)
      lines.push(aligned(`  /${name.padEnd(10)} `, description));
  }
  lines.push('', 'Type text without / to chat. Skills also: /skill:name');
  host.notice(lines.join('\n'));
}

function refuseViewOnly(host: CommandHost): boolean {
  if (!host.runtime.viewOnly) return false;
  host.flash('view only, the mode stays');
  return true;
}
function plan(host: CommandHost, args: string): void {
  if (refuseViewOnly(host)) return;
  const runtime = host.runtime;
  const token = args.trim().toLowerCase();
  let want: boolean;
  if (['on', '1', 'true', 'enable'].includes(token)) want = true;
  else if (['off', '0', 'false', 'disable'].includes(token)) want = false;
  else if (!token) want = !runtime.harness.planMode;
  else {
    host.flash('Usage: /plan [on|off]');
    return;
  }
  if (want === runtime.harness.planMode) {
    host.flash(`Read-only is already ${want ? 'on' : 'off'}`);
    return;
  }
  runtime.setPlanMode(want);
  host.notice(
    want
      ? 'Read-only on · writes and shell are blocked, except the plan'
      : 'Read-only off',
  );
}

function yolo(host: CommandHost, args: string): void {
  if (refuseViewOnly(host)) return;
  const enabled = !['off', '0', 'false', 'no'].includes(
    args.trim().toLowerCase(),
  );
  host.runtime.policy.setYolo(host.runtime.session.id, enabled);
  host.notice(
    enabled ? MODE_NOTICES.auto : 'Auto off · asking for each call again',
  );
}

const MODE_NOTICES: Record<SessionMode, string> = {
  manual: 'Manual · asking before each change and command',
  'accept-edits':
    'Accept edits · workspace edits and verified read-only commands run without asking; writes and deletes still ask',
  plan: 'Read-only on · writes and shell are blocked, except the plan',
  // Turning it on says what it lets through
  auto: 'Auto on · nothing asks: commands that delete, certificate warnings and uploads go ahead · use it where that is safe',
};
// The modes as the frame's corner word spells them.
const MODE_WORDS: Record<SessionMode, string> = {
  manual: 'manual',
  'accept-edits': 'accept edits',
  plan: 'read-only',
  auto: 'auto',
};
const MODE_META: Record<SessionMode, string> = {
  manual: 'asking before each change and command',
  'accept-edits':
    'workspace edits and verified read-only commands run without asking',
  plan: 'writes and shell are blocked · except the plan',
  auto: 'nothing asks · deletes, certificate warnings and uploads included',
};

// /mode with no argument moves to the next mode; shift+tab does the same.
function mode(host: CommandHost, args: string): void {
  if (refuseViewOnly(host)) return;
  const runtime = host.runtime;
  const token = args
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  const current = runtime.mode;
  let want: SessionMode;
  if (!token)
    want =
      SESSION_MODES[
        (SESSION_MODES.indexOf(current) + 1) % SESSION_MODES.length
      ]!;
  else if (isSessionMode(token)) want = token;
  else if (token === 'yolo') want = 'auto';
  else {
    host.flash(`Usage: /mode [${SESSION_MODES.join('|')}]`);
    return;
  }
  if (want === current) {
    host.flash(`Mode is already ${want.replace('-', ' ')}`);
    return;
  }
  runtime.setMode(want);
  host.notice(MODE_NOTICES[want]);
}
// The mode list from /settings: enter uses a mode in this session, alt+d
// also writes default_mode, as /effort does for the thinking depth.
function modePicker(host: CommandHost): void {
  if (refuseViewOnly(host)) return;
  const now = host.runtime.mode;
  let saved: SessionMode | '' = '';
  try {
    saved = loadSettings(host.home).default_mode;
  } catch {
    /* An unreadable settings.json marks no default. */
  }
  const apply = (want: SessionMode, asDefault: boolean): void => {
    if (asDefault) {
      saveSettingsChange(host.home, (file) => {
        file.default_mode = want;
      });
      host.settings.default_mode = want;
    }
    if (!asDefault && host.runtime.mode === want) {
      host.flash(`Mode is already ${MODE_WORDS[want]}`);
      return;
    }
    host.runtime.setMode(want);
    host.notice(
      MODE_NOTICES[want] + (asDefault ? ' · saved as the default' : ''),
    );
  };
  host.picker(
    'Session mode',
    SESSION_MODES.map((mode) => ({
      key: mode,
      label: MODE_WORDS[mode],
      current: mode === now,
      meta: [MODE_META[mode], mode === saved ? 'default' : '']
        .filter(Boolean)
        .join(' · '),
    })),
    (item) => apply(item.key as SessionMode, false),
    {
      hint: 'enter uses it in this session · alt+d also makes it the default',
      focusKey: now,
      keys: {
        'alt+d': (item) => {
          if (!item) return;
          host.closePicker();
          apply(item.key as SessionMode, true);
        },
      },
    },
  );
}

function thinking(host: CommandHost, args: string): void {
  if (args.trim()) {
    effort(host, args);
    return;
  }
  host.state.showThinking = !host.state.showThinking;
  host.flash(`Thinking ${host.state.showThinking ? 'shown' : 'hidden'}`, 1200);
}

function details(host: CommandHost): void {
  host.state.showTools = !host.state.showTools;
  host.flash(
    `Tool output ${host.state.showTools ? 'expanded' : 'collapsed'}`,
    1200,
  );
}

function themes(host: CommandHost, args: string): void {
  const name = args.trim().toLowerCase();
  const available = THEMES.join(', ');
  if (!name) {
    host.notice(`Theme: ${host.settings.theme} · available: ${available}`);
    return;
  }
  if (!(THEMES as readonly string[]).includes(name)) {
    host.fail(`Unknown theme '${name}' · available: ${available}`);
    return;
  }
  const theme = name as CircleSettings['theme'];
  host.settings.theme = theme;
  saveSettingsChange(host.home, (saved) => {
    saved.theme = theme;
  });
  host.setTheme(theme);
  host.notice(
    theme === 'auto'
      ? `Theme → auto (${palette().is_dark ? 'dark' : 'light'})`
      : `Theme → ${theme}`,
  );
}

function name(host: CommandHost, args: string): void {
  const runtime = host.runtime;
  const title = args.trim().replace(/\s+/g, ' ');
  if (!title) {
    host.notice(`Session name: ${sessionTitle(host)}`);
    host.flash('/name <title> renames it', 4000);
    return;
  }
  runtime.store.rename(runtime.session.id, title, true);
  host.notice(`Session name → ${title}`);
}

function session(host: CommandHost): void {
  const runtime = host.runtime;
  const messages = runtime.harness.messages;
  const mine = messages.filter(
    (message) => message.role === 'user' && !message.internal,
  ).length;
  const answers = messages.filter((message) => message.role === 'assistant');
  const calls = answers.reduce(
    (sum, message) => sum + (message.tool_calls?.length ?? 0),
    0,
  );
  const results = messages.filter((message) => message.role === 'tool').length;
  const depth = runtime.thinkingLevel;
  const model =
    runtime.harness.model.model +
    ((EFFORT_LEVELS as readonly string[]).includes(depth) ? ` • ${depth}` : '');
  const kept = runtime.runOptions.no_session
    ? 'in memory only (--no-session)'
    : shortPath(join(host.home, 'circle.sqlite'));
  const used = host.state.usage;
  const cached = used.input_tokens ? ` · cache ${cacheRateLabel(used)}` : '';
  const title = runtime.store.get(runtime.session.id)?.title;
  const rows = [
    `session  ${runtime.session.id}${title ? ` · ${title}` : ''}`,
    `folder   ${shortPath(host.workspace)}`,
    `model    ${model}`,
    `kept     ${kept}`,
    `messages ${messages.length} · ${mine} yours · ${answers.length} from the model · ` +
      `${calls} tool calls · ${results} results`,
    `tokens   ↑ ${used.input_tokens.toLocaleString('en-US')}${cached} · ` +
      `↓ ${used.output_tokens.toLocaleString('en-US')} in this run`,
    networkSummary(),
  ];
  if (host.shared) rows.push(`shared   ${host.shared}`);
  host.notice(rows.join('\n'));
}

function limitRow(limit: PlanLimit): string {
  const percent = usedPercent(limit);
  const bar = workflowBar(percent, 100);
  return (
    `  ${LIMIT_WORDS[limit.kind].padEnd(7)}  ${bar.filled}${bar.rest}  ` +
    (limit.reached ? 'used up' : `${percent}%`.padStart(4)) +
    (limit.resetsAt ? ` · resets ${clock(limit.resetsAt)}` : '')
  );
}
/** The plan's part of /usage; none for a connection without a plan. `view` is undefined while it is read. */
function planRows(view: PlanUsageView | undefined, plan: string): string[] {
  if (!view) return [`${plan} · reading…`, ''];
  if (view.state === 'none') return [];
  if (view.state === 'elsewhere')
    return [
      `${view.plan} plan`,
      `  OpenAI offers no way to ask how much is left · ${view.url} shows it`,
      '',
    ];
  if (view.state === 'unavailable')
    return [`${view.plan} · unavailable`, `  ${view.problem}`, ''];
  return [
    view.plan,
    ...view.limits.map(limitRow),
    ...(view.problem ? [`  as of ${clock(view.readAt)}`] : []),
    '',
  ];
}
function sessionUsageRows(runtime: AgentRuntime): string[] {
  const { settings } = runtime.options;
  const { usage, costs } = runtime.stats();
  const { model } = runtime.harness;
  const { rates } =
    model.modelFacts ?? runtime.catalog.facts(model.model, settings);
  return [
    'this session',
    `  requests  ${costs.calls.toLocaleString('en-US')}`,
    `  tokens    ↑ ${usage.input_tokens.toLocaleString('en-US')} · ↓ ${usage.output_tokens.toLocaleString('en-US')}`,
    ...(usage.input_tokens ? [`  cache     ${cacheRateLabel(usage)}`] : []),
    ...(pricedPerCall(settings.auth.protocol)
      ? [
          `  cost      ${formatCosts([costs], rates?.input !== undefined && rates.output !== undefined)}`,
        ]
      : []),
  ];
}
// The session's part is known; the plan's is asked of its service every time. An answer that comes
// within a moment is shown with it, a later one takes the place of what stands there by then.
const USAGE_MOMENT = 400;
async function usage(host: CommandHost): Promise<void> {
  const { settings } = host.runtime.options;
  const session = sessionUsageRows(host.runtime);
  const text = (view: PlanUsageView | undefined): string =>
    [...planRows(view, openCodeName(settings.auth.base_url)), ...session].join(
      '\n',
    );
  const reading = host.planUsage.read(settings);
  let timer: NodeJS.Timeout | undefined;
  const soon = await Promise.race([
    reading,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), USAGE_MOMENT);
    }),
  ]);
  clearTimeout(timer);
  const shown = text(soon);
  host.notice(shown);
  if (soon) return;
  const { state } = host;
  void reading.then((view) => {
    // A screen drawn again since (/new, /undo) has it no more
    const at = state.notices.lastIndexOf(shown);
    if (at < 0) return;
    state.notices[at] = text(view);
    host.repaint();
  });
}

const APPROVAL_WORDS: Record<string, string> = {
  once: 'allowed once',
  always: 'allowed for session',
  reject: 'rejected',
  revoke: 'revoked',
};
// The merged pattern list from disk (the user's file plus a trusted
// project's), live on the policy at once; /reload refreshes it too.
function refreshAllowedPatterns(host: CommandHost): void {
  const merged = settingsForRun(host.home, host.workspace).settings
    .allowed_commands;
  host.settings.allowed_commands = merged;
  host.runtime.policy.setAllowedCommands(merged);
}
// The rule of a file, not of settings: a tool, what it matches, and what to do.
// A bare pattern is a command rule; "tool <name>" names another tool.
function parseRuleArgument(
  rest: string,
): { tool: string; pattern: string } | undefined {
  const words = rest.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return undefined;
  if (words[0] !== 'tool') return { tool: 'execute', pattern: rest.trim() };
  const tool = words[1];
  const pattern = words.slice(2).join(' ');
  return tool && pattern ? { tool, pattern } : undefined;
}

// /approvals allow|deny [tool <name>] <pattern>: a rule in the person's own file.
// /approvals project deny <pattern>: the same rule in the project's file, which
// can only deny. A repository you did not write cannot hand out your approvals.
function approvalsRule(
  host: CommandHost,
  layer: 'user' | 'project',
  effect: RuleEffect,
  rest: string,
): void {
  const where = layer === 'project' ? 'the project' : 'your own';
  if (layer === 'project' && effect === 'allow') {
    host.flash(
      'a project rule can only deny · to allow, write it as your own: /approvals allow <pattern>',
    );
    return;
  }
  const parsed = parseRuleArgument(rest);
  if (!parsed) {
    host.flash('Usage: /approvals ' + effect + ' [tool <name>] <pattern>');
    return;
  }
  const path = ruleFileFor(layer, host.home, host.workspace);
  const wrote = addFileRule(path, {
    tool: parsed.tool,
    pattern: parsed.pattern,
    effect,
    label: parsed.pattern,
  });
  if (!wrote.ok) {
    host.flash(
      parsed.tool +
        ' ' +
        JSON.stringify(parsed.pattern) +
        ' is already ' +
        effect +
        'ed for ' +
        where +
        ' rules',
    );
    return;
  }
  // The list counts your own rules first, so a project rule's number starts
  // after them: say the number that forget wants.
  const number =
    layer === 'project'
      ? ruleSources(host.home, host.workspace).find(
          (source) => source.layer === 'user',
        )!.rules.length + wrote.count
      : wrote.count;
  host.notice(
    [
      effect === 'deny' ? 'Denied' : 'Allowed',
      parsed.tool + ' ' + JSON.stringify(parsed.pattern),
      where + ' rules · ' + path,
      'forget ' + number + ' takes it away',
      effect === 'deny'
        ? "a deny wins over auto and over the settings' patterns"
        : 'an allow answers the card; a call that always asks still shows one',
    ].join(' · '),
  );
}

// /approvals forget <number>: drop a rule of the printed list. The rules a card
// kept in this conversation are revoked with /approvals revoke, and a settings
// pattern is taken away with /approvals remove.
function approvalsForget(host: CommandHost, target: string): void {
  if (!/^\d+$/.test(target)) {
    host.flash('Usage: /approvals forget <number>');
    return;
  }
  const dropped = dropFileRule(
    ruleSources(host.home, host.workspace),
    Number(target),
  );
  if (!dropped) {
    host.flash('No rule number ' + target + ' in the files');
    return;
  }
  host.notice(
    'Forgot · ' +
      dropped.rule.tool +
      ' ' +
      JSON.stringify(dropped.rule.pattern) +
      ' · ' +
      (dropped.layer === 'project'
        ? "the project's file"
        : 'your approvals.json') +
      ' · ' +
      (dropped.rule.effect === 'deny'
        ? 'the call asks again, or runs if another rule allows it'
        : 'the call asks again'),
  );
}

// /approvals add <pattern>: a wildcard rule in the user's settings.json;
// matching commands run without asking, in every session.
function approvalsAdd(host: CommandHost, pattern: string): void {
  if (!pattern) {
    host.flash('Usage: /approvals add <pattern>');
    return;
  }
  if (host.settings.allowed_commands.includes(pattern)) {
    host.flash(`"${pattern}" is already allowed`);
    return;
  }
  saveSettingsChange(host.home, (file) => {
    file.allowed_commands = [...new Set([...file.allowed_commands, pattern])];
  });
  refreshAllowedPatterns(host);
  host.notice(`Allowed · commands matching "${pattern}" run without asking`);
}
// /approvals remove <pattern|number>: drops it from the user's settings; a
// trusted project's copy of the same pattern survives, and says so.
function approvalsRemove(host: CommandHost, target: string): void {
  if (!target) {
    host.flash('Usage: /approvals remove <pattern|number>');
    return;
  }
  const merged = host.settings.allowed_commands;
  let pattern = target;
  if (/^\d+$/.test(target)) {
    const found = merged[Number(target) - 1];
    if (!found) {
      host.flash(`No pattern number ${target}`);
      return;
    }
    pattern = found;
  } else if (!merged.includes(pattern)) {
    host.flash(`No pattern "${pattern}"`);
    return;
  }
  saveSettingsChange(host.home, (file) => {
    file.allowed_commands = file.allowed_commands.filter(
      (entry) => entry !== pattern,
    );
  });
  refreshAllowedPatterns(host);
  host.notice(
    host.settings.allowed_commands.includes(pattern)
      ? `Removed from your settings · the project still allows "${pattern}"`
      : `Removed · commands matching "${pattern}" ask again`,
  );
}
function approvals(host: CommandHost, args: string): void {
  const runtime = host.runtime;
  const store = runtime.policy.store;
  const thread = runtime.session.id;
  const trimmed = args.trim();
  const parts = trimmed.split(/\s+/).filter(Boolean);
  if (!parts.length) {
    approvalsList(host);
    return;
  }
  if (parts[0] === 'add') {
    approvalsAdd(host, trimmed.slice(3).trim());
    return;
  }
  if (parts[0] === 'remove') {
    approvalsRemove(host, trimmed.slice(6).trim());
    return;
  }
  if (parts[0] === 'allow' || parts[0] === 'deny') {
    approvalsRule(
      host,
      'user',
      parts[0] as RuleEffect,
      trimmed.slice(parts[0].length + 1).trim(),
    );
    return;
  }
  if (parts[0] === 'project') {
    const effect = parts[1];
    if (effect !== 'allow' && effect !== 'deny') {
      host.flash('Usage: /approvals project deny [tool <name>] <pattern>');
      return;
    }
    approvalsRule(
      host,
      'project',
      effect as RuleEffect,
      trimmed.slice('project'.length + effect.length + 2).trim(),
    );
    return;
  }
  if (parts[0] === 'forget') {
    approvalsForget(host, trimmed.slice(6).trim());
    return;
  }
  if (parts[0] === 'revoke') {
    if (parts.length !== 2 || !/^\d+$/.test(parts[1]!)) {
      host.flash('Usage: /approvals revoke <number>');
      return;
    }
    const rule = store.revoke(thread, Number(parts[1]) - 1);
    if (!rule) {
      host.flash(`No rule number ${parts[1]}`);
      return;
    }
    host.notice(`Revoked · ${rule.tool} · ${rule.label}`);
  }
  const files = ruleSources(host.home, host.workspace);
  let numbered = 0;
  const lines: string[] = [];
  for (const [layer, title] of [
    ['user', 'Your own rules (approvals.json in the data folder):'],
    ['project', "This project's rules (.circle/approvals.json):"],
  ] as const) {
    const source = files.find((found) => found.layer === layer)!;
    lines.push(source.rules.length ? title : title.replace(':', ': none'));
    for (const rule of source.rules)
      lines.push(
        `  forget ${++numbered}: ${rule.effect} · ${rule.tool} · ${rule.pattern}`,
      );
    if (
      layer === 'project' &&
      source.rules.some((rule) => rule.effect === 'allow')
    )
      lines.push(
        '  an allow of the project does not grant: only your own rules and this session do',
      );
  }
  const rules = store.rules(thread);
  lines.push(
    rules.length
      ? 'Always-allow rules this session:'
      : 'No always-allow rules this session.',
    ...rules.map(
      (rule, index) =>
        `  ${index + 1}. ${rule.tool} · ${rule.label || rule.pattern}`,
    ),
  );
  const patterns = host.settings.allowed_commands;
  if (patterns.length)
    lines.push(
      'Command patterns from settings:',
      ...patterns.map((pattern, index) => `  ${index + 1}. ${pattern}`),
    );
  const recent = store.log(thread);
  if (recent.length)
    lines.push(
      'Recent approvals:',
      ...recent.map(
        (entry) =>
          `  ${APPROVAL_WORDS[entry.kind] ?? entry.kind} · ${entry.tool}`,
      ),
    );
  if (numbered) lines.push('Forget one: /approvals forget <number>');
  if (rules.length) lines.push('Revoke one: /approvals revoke <number>');
  if (patterns.length)
    lines.push('Remove one: /approvals remove <pattern|number>');
  host.notice(lines.join('\n'));
}
// /approvals with nothing after it: the rules as a list; enter on one revokes it.
function approvalsList(host: CommandHost): void {
  const runtime = host.runtime;
  const store = runtime.policy.store;
  const thread = runtime.session.id;
  const rules = store.rules(thread);
  const recent = store.log(thread);
  const patterns = host.settings.allowed_commands;
  const files = ruleSources(host.home, host.workspace);
  const fileCount = files.reduce(
    (each, source) => each + source.rules.length,
    0,
  );
  const items: PickerItem[] = [];
  let position = 0;
  for (const source of files)
    for (const rule of source.rules)
      items.push({
        key: `forget:${++position}`,
        label:
          `${position}. Forget: ${rule.effect} ${rule.tool} ${rule.pattern}`.slice(
            0,
            60,
          ),
        meta:
          source.layer === 'project'
            ? 'project · .circle/approvals.json'
            : 'yours · ~/.circle/approvals.json',
      });
  rules.forEach((rule, index) => {
    const label = rule.label || rule.pattern;
    items.push({
      key: `revoke:${index}`,
      label: `${index + 1 + fileCount}. Revoke: ${label.slice(0, 40)}`,
      meta: `always · ${rule.tool}`,
    });
  });
  patterns.forEach((pattern, index) => {
    items.push({
      key: `pattern:${index}`,
      label: `${fileCount + rules.length + index + 1}. Allow: ${pattern}`,
      meta: 'settings · execute',
    });
  });
  items.push({ key: 'close', label: `${items.length + 1}. Close` });
  const choose = (item: PickerItem): void => {
    if (item.key.startsWith('revoke:')) {
      const rule = store.revoke(thread, Number(item.key.slice(7)));
      if (rule)
        host.notice(
          `Revoked · ${rule.tool} · ${rule.label || rule.pattern} · the next call like it will ask again`,
        );
      return;
    }
    if (item.key.startsWith('pattern:')) {
      const pattern = patterns[Number(item.key.slice(8))];
      if (pattern) approvalsRemove(host, pattern);
      return;
    }
    if (item.key.startsWith('forget:'))
      approvalsForget(host, item.key.slice(7));
  };
  const move = (step: number) => (): void => {
    const picker = host.state.picker;
    const shown = picker?.matches().length ?? 0;
    if (picker && shown) picker.focus = (picker.focus + step + shown) % shown;
  };
  // The approvals page: j k (and tab) move, a digit picks; nothing searches, so the
  // other keys go on to the input box.
  const keys: PickerOptions['keys'] = { j: move(1), k: move(-1), tab: move(1) };
  items.slice(0, 9).forEach((item, index) => {
    keys[String(index + 1)] = () => {
      host.closePicker();
      choose(item);
    };
  });
  host.picker('Approval rules', items, choose, {
    hint: [
      rules.length ? '' : 'No always-allow rules this session.',
      recent.length
        ? 'recent: ' +
          recent
            .map(
              (entry) =>
                `${APPROVAL_WORDS[entry.kind] ?? entry.kind} ${entry.tool}`,
            )
            .join(' · ')
        : '',
      "/approvals deny <pattern> writes your own rule; project deny writes the project's",
    ]
      .filter(Boolean)
      .join(' · '),
    keys,
    search: false,
  });
}

const MCP_USAGE =
  'Usage: /mcp [reload | reconnect <name|all> | disconnect <name>]';
async function mcp(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  const [verb = '', ...rest] = args.trim().split(/\s+/);
  const server = rest.join(' ');
  // Every server that failed or waits for a sign-in, connected again
  if (verb.toLowerCase() === 'reconnect' && server === 'all') {
    if (runtime.busy) {
      host.flash('Busy · reconnect MCP after the current turn');
      return;
    }
    let tried: string[] | undefined;
    try {
      tried = await runtime.reconnectMcpServers();
    } catch (error) {
      host.fail(`MCP reconnect failed: ${reason(error)}`);
      return;
    }
    if (!tried) {
      host.notice('MCP · no server to reconnect');
      return;
    }
    // Every one was overtaken by another command, which says what came of it
    if (!tried.length) return;
    const { status } = runtime.mcp;
    const waits = mcpNotConnected(status).filter((row) => row.waiting);
    /** Why a server that was tried is not back; nothing for one that is. */
    const why = (name: string): string => {
      const row = status.find((item) => item.name === name);
      if (!row) return 'no longer configured';
      if (row.error === 'disabled') return 'turned off';
      if (row.approval) return 'waiting for approval';
      if (waits.some((item) => item.name === name))
        return 'waiting for sign-in';
      return row.error && 'still failing';
    };
    const out = tried.filter(why);
    const reasons = [...new Set(out.map(why))].map(
      (words) =>
        ` · ${words}: ${out.filter((name) => why(name) === words).join(', ')}`,
    );
    host.notice(
      `MCP reconnected ${tried.length - out.length} of ${tried.length}${reasons.join('')}`,
    );
    return;
  }
  if (verb.toLowerCase() === 'disconnect') {
    if (!server) {
      host.fail('Usage: /mcp disconnect <name>');
      return;
    }
    if (runtime.busy) {
      host.flash('Busy · disconnect MCP after the current turn');
      return;
    }
    let gone: string[];
    try {
      gone = await runtime.disconnectMcpServer(server);
    } catch (error) {
      host.fail(`MCP disconnect failed: ${reason(error)}`);
      return;
    }
    const row = runtime.mcp.status.find((item) => item.name === server);
    if (gone.length)
      host.notice(
        `MCP ${gone.join(', ')} disconnected · /mcp reconnect ${server} connects ${gone.length > 1 ? 'them' : 'it'} again`,
      );
    else if (row)
      host.notice(
        `MCP ${server} is not connected · ${row.approval ? `approval ${row.approval}` : row.error}`,
      );
    else host.fail(`no MCP server named ${server}`);
    return;
  }
  // One server again; the others and their programs stay as they are (#559)
  if (
    ['reconnect', 'reload', 'refresh', 'connect'].includes(
      verb.toLowerCase(),
    ) &&
    server
  ) {
    if (runtime.busy) {
      host.flash('Busy · reload MCP after the current turn');
      return;
    }
    const found = () => runtime.mcp.status.find((item) => item.name === server);
    const waited = Boolean(found()?.authorize);
    try {
      // Overtaken by another command of the same server: that one says what came of it
      if (!(await runtime.reloadMcpServer(server))) return;
    } catch (error) {
      host.fail(`MCP reload failed: ${reason(error)}`);
      return;
    }
    const row = found();
    if (!row)
      host.notice(`MCP ${server} is no longer configured; it is disconnected`);
    else if (row.approval)
      host.notice(`MCP ${server} · .mcp.json · answer in the question panel`);
    else if (row.error === 'disabled') host.notice(`MCP ${server} is disabled`);
    else if (
      mcpNotConnected(runtime.mcp.status).some(
        (one) => one.name === server && one.waiting,
      )
    ) {
      // A wait that began now has its own row in the conversation
      if (waited || !row.authorize) host.notice(`MCP ${server} · ${row.error}`);
    } else if (row.error)
      host.fail(`MCP ${server} failed to connect · ${row.error}`);
    else host.notice(`MCP ${server} reloaded · ${row.tools.length} tools`);
    return;
  }
  if (['reload', 'refresh', 'connect'].includes(args.trim().toLowerCase())) {
    if (runtime.busy) {
      host.flash('Busy · reload MCP after the current turn');
      return;
    }
    try {
      await runtime.reloadIntegrations();
    } catch (error) {
      host.fail(`MCP reload failed: ${reason(error)}`);
      return;
    }
    const failed = mcpFailedLine(runtime.mcp.status);
    if (failed) host.fail(failed);
    else host.notice(`MCP reloaded · ${runtime.mcp.tools.length} tools`);
    return;
  }
  if (args.trim()) {
    host.fail(
      verb.toLowerCase() === 'reconnect'
        ? MCP_USAGE
        : `Unknown /mcp command "${args.trim()}". ${MCP_USAGE}`,
    );
    return;
  }
  host.notice(runtime.mcp.describe());
}

async function extensions(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  const [verb = '', name = ''] = args.trim().split(/\s+/);
  if (['enable', 'disable'].includes(verb.toLowerCase())) {
    const enable = verb.toLowerCase() === 'enable';
    if (!name) {
      host.fail(`Usage: /extensions ${enable ? 'enable' : 'disable'} <name>`);
      return;
    }
    // The list is complete once integrations have loaded at start.
    await runtime.initialize().catch(() => {});
    if (!runtime.extensions.extensions.some((ext) => ext.name === name)) {
      host.fail(`No extension named ${name}`);
      return;
    }
    // Saved, so it stays on (or off) in the next session too.
    saveSettingsChange(host.home, (saved) => {
      saved.extensions[name] = { ...saved.extensions[name], enabled: enable };
    });
    host.settings.extensions[name] = {
      ...host.settings.extensions[name],
      enabled: enable,
    };
    try {
      await runtime.reloadIntegrations();
    } catch (error) {
      host.fail(`Extension reload failed: ${reason(error)}`);
      return;
    }
    const failure = runtime.extensions.extensions.find(
      (ext) => ext.name === name,
    )?.error;
    if (enable && failure) host.fail(`${name} failed to load: ${failure}`);
    else
      host.notice(
        (enable ? DONE_MARK : '') +
          runtime.extensions.describe(name, extensionRow, stringWidth),
      );
    return;
  }
  if (['reload', 'refresh'].includes(args.trim().toLowerCase())) {
    try {
      await runtime.reloadIntegrations();
    } catch (error) {
      host.fail(`Extension reload failed: ${reason(error)}`);
      return;
    }
    host.notice(
      `Extensions reloaded · ${runtime.extensions.tools().length} tools`,
    );
  }
  host.notice(
    runtime.extensions.describe(undefined, extensionRow, stringWidth),
  );
}

function trust(host: CommandHost): void {
  if (!isFolderTrusted(host.settings, host.workspace)) host.trustWorkspace();
  host.notice(`Trusted ${host.workspace}`);
}

function current(host: CommandHost): ScreenSnapshot {
  return host.undo.snapshot(
    host.runtime.session.id,
    host.runtime.harness.messages,
    host.state.notices,
    host.state.noticeAnchors,
    host.state.noticeLines,
  );
}
async function showSnapshot(
  host: CommandHost,
  snapshot: ScreenSnapshot,
): Promise<void> {
  const runtime = host.runtime;
  if (snapshot.sessionId !== runtime.session.id) {
    host.previousSession = runtime.session.id;
    await runtime.switchSession(snapshot.sessionId);
  }
  host.undo.restore(snapshot, runtime.harness.messages);
  host.state.notices = [...snapshot.notices];
  host.state.noticeAnchors = [...(snapshot.noticeAnchors ?? [])];
  host.state.noticeLines = [...(snapshot.noticeLines ?? [])];
}
// The screen as it was before the last turn. Only the screen: the model still has the turn.
async function undo(host: CommandHost): Promise<void> {
  const previous = host.undo.undo(current(host));
  if (!previous) {
    host.flash('Nothing to undo');
    return;
  }
  await showSnapshot(host, previous);
  host.clearContextMeter();
  host.notice('Undid the last turn');
}
async function redo(host: CommandHost): Promise<void> {
  const next = host.undo.redo(current(host));
  if (!next) {
    host.flash('Nothing to redo');
    return;
  }
  await showSnapshot(host, next);
  host.clearContextMeter();
  host.notice('Redid the turn');
}

// The files one turn changed, put back. The terminal keeps its journal in the
// conversation's own database, so a turn from before a restart is still here. What a
// shell command changed is not, and both the list and the answer say so.
function rewind(host: CommandHost): void {
  const journal = host.runtime.fileRewind;
  if (!journal) {
    host.fail(
      'this conversation has no file journal · the desktop undoes files from the message',
      'file_undo_unavailable',
    );
    return;
  }
  const tree = host.runtime.store.tree(host.runtime.session.id);
  // The message that opened the turn, as one line.
  const said = (turnId: string): string => {
    const text = (tree.find((row) => row.id === turnId)?.message?.content ?? '')
      .replace(/\s+/gu, ' ')
      .trim();
    return text ? text.slice(0, 48) : `turn ${turnId.slice(-8)}`;
  };
  const rows = (): PickerItem[] =>
    journal
      .availableTurns()
      .reverse()
      .map((turnId) => {
        const paths = journal.recordedPaths(turnId);
        return {
          key: turnId,
          label: said(turnId),
          meta: `${paths.length} ${paths.length === 1 ? 'file' : 'files'}`,
          search: paths.join(' '),
        };
      });
  if (!rows().length) {
    host.flash('Nothing to rewind');
    return;
  }
  const read = (turnId: string) =>
    journal.preview(turnId, new AbortController().signal).catch((error) => {
      host.fail(reason(error));
      return undefined;
    });
  // One action per row: it asks in the list first, as /jobs asks before it stops a job.
  // enter is bound as a list key so the list stays open for the turn after it.
  const change = async (item: PickerItem | undefined): Promise<void> => {
    const list = host.state.picker;
    if (!item || !list) return;
    if (host.runtime.harness.planMode) {
      host.fail('read-only: leave the plan before rewinding files');
      return;
    }
    const preview = await read(item.key);
    if (!preview) return;
    if (preview.conflicts.length) {
      host.fail(
        `${pathTail(preview.conflicts[0]!)} changed since that turn · nothing rewound`,
      );
      return;
    }
    const named = preview.paths
      .slice(0, 2)
      .map((path) => pathTail(path))
      .join(', ');
    const more =
      preview.paths.length > 2 ? ` +${preview.paths.length - 2}` : '';
    list.confirm(
      `Rewind ${preview.paths.length} ${
        preview.paths.length === 1 ? 'file' : 'files'
      }: ${named}${more}?`,
      async () => {
        try {
          const receipt = await journal.restore(
            preview.id,
            new AbortController().signal,
          );
          host.notice(
            `Rewound ${receipt.paths.length} file(s) to before that turn.\n` +
              'Shell commands, external services and unrecorded edits stay as they are.',
          );
        } catch (error) {
          host.fail(
            reason(error),
            error instanceof RestoreConflict ? 'file_undo_failed' : undefined,
          );
          return;
        }
        // The turn leaves the list; the ones before it stay.
        list.setItems(rows());
      },
    );
  };
  host.picker('Rewind files', rows(), (item) => void change(item), {
    hint: 'enter rewinds after asking',
    empty: 'Nothing to rewind',
    keys: { enter: (item) => void change(item) },
  });
}
async function init(host: CommandHost, args: string): Promise<void> {
  let template: string;
  try {
    template = readPrompt('commands', 'initialize.md');
  } catch {
    host.fail('Missing prompts/commands/initialize.md');
    return;
  }
  // By a function: in a text, `$&` and `$'` would stand for parts of the template
  await host.send(
    template.replaceAll('$ARGUMENTS', () => args.trim() || '(none)'),
  );
}

// The subagents `task` may choose: the three that ship with Circle, the ones the folders
// define and the ones extensions register. A definition that cannot be used is named
// with its reason rather than left out in silence, and so is a key Circle does not apply yet.
function agents(host: CommandHost, args: string): void {
  const { agents: list, problems } = host.runtime.inspectSubagents();
  const token = args.trim().split(/\s/, 1)[0] ?? '';
  if (token) {
    const one = list.find((agent) => agent.name === token);
    if (!one) {
      host.fail(`No subagent ${token} · /agents lists them`);
      return;
    }
    host.notice(
      [
        `${one.name} · ${one.description}`,
        `  source: ${one.source}`,
        one.model ? `  model: ${one.model}` : '  model: the conversation’s',
        one.effort ? `  effort: ${one.effort}` : '  effort: the conversation’s',
        one.tools
          ? `  tools: ${one.tools.join(', ')}`
          : '  tools: every tool a subagent may have, except question',
        one.disallowedTools
          ? `  disallowed tools: ${one.disallowedTools.join(', ')}`
          : '',
        one.permissionMode ? `  permission mode: ${one.permissionMode}` : '',
        one.maxTurns ? `  max turns: ${one.maxTurns}` : '',
        one.skills
          ? `  skills: ${one.skills.join(', ')}` +
            (one.missingSkills
              ? ` · not installed: ${one.missingSkills.join(', ')}`
              : '')
          : '',
        one.mcpServers ? `  mcp servers: ${one.mcpServers.join(', ')}` : '',
        one.hooks
          ? `  hooks: ${one.hooks.join(', ')}` +
            (one.hooksHeld ? ` · not run: ${one.hooksHeld}` : '')
          : '',
        one.background ? '  background: always' : '',
        one.omitInstructions ? '  instruction files: left out' : '',
        one.memory
          ? `  memory: ${one.memory.scope} · ${shortPath(one.memory.dir)}`
          : '',
        ...(one.unsupported ?? []).map(
          (item) => `  ${item} · not supported yet`,
        ),
        one.ignored ? `  ignored for a pack: ${one.ignored.join(', ')}` : '',
        ...(one.notApplied ?? []).map((item) => `  not applied: ${item}`),
        one.path ? `  file: ${shortPath(one.path)}` : '',
      ]
        .filter(Boolean)
        .join('\n'),
    );
    return;
  }
  const unsupported = list.filter((agent) => agent.unsupported?.length);
  const held = list.filter((agent) => agent.notApplied?.length);
  host.notice(
    [
      'Subagents:',
      '',
      ...list.map((agent) =>
        aligned(
          `  ${pad(agent.name, 18)} `,
          `${agent.description} (${agent.source})`,
        ),
      ),
      ...(problems.length
        ? ['', 'Not offered:', ...problems.map((line) => `  ${line}`)]
        : []),
      ...(unsupported.length
        ? [
            '',
            'Not supported yet:',
            ...unsupported.map(
              (agent) => `  ${agent.name}: ${agent.unsupported!.join(', ')}`,
            ),
          ]
        : []),
      ...(held.length
        ? [
            '',
            'Not applied:',
            ...held.map(
              (agent) => `  ${agent.name}: ${agent.notApplied!.join('; ')}`,
            ),
          ]
        : []),
      '',
      'Add one as a markdown file in .circle/agents · /agents <name> for one',
    ].join('\n'),
  );
}

// The conversation as Markdown, as it is on screen, under a few lines that say what it is.
// What a `!!` command printed is for the person alone.
function screenMarkdown(host: CommandHost): string {
  const runtime = host.runtime;
  const rows = transcriptRows(
    {
      ...host.state,
      userShells: host.state.userShells?.filter((shell) => !shell.quiet),
      messages: host.undo.visible(runtime.harness.messages),
      welcome: [],
      streaming: '',
      thinking: '',
    },
    process.stdout.columns || 80,
  ).map((row) => stripAnsi(row).trimEnd());
  return (
    [
      `# Circle session \`${runtime.session.id}\``,
      '',
      `- workspace: \`${host.workspace}\``,
      `- model: \`${runtime.harness.model.model}\``,
      `- title: \`${sessionTitle(host)}\``,
      `- exported: \`${stamp()}\``,
      '',
      '---',
      '',
      ...rows,
    ].join('\n') + '\n'
  );
}
function write(host: CommandHost, path: string, text: string): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return true;
  } catch (error) {
    host.fail(`Could not write ${path}: ${reason(error)}`, 'file_write_failed');
    return false;
  }
}
// /export [html|jsonl|md|path]: Markdown of the screen by default, HTML to read in a
// browser, JSONL with every message for /import.
function exportSession(host: CommandHost, args: string): void {
  const runtime = host.runtime;
  const raw = args.trim();
  const kind = raw ? exportKind(raw) : 'md';
  const path =
    raw && raw.toLowerCase() !== kind
      ? resolve(host.workspace, expandHome(raw))
      : join(
          host.home,
          'exports',
          `circle-${runtime.session.id}-${stamp()}.${kind}`,
        );
  let text: string;
  if (kind === 'md') text = screenMarkdown(host);
  else {
    const messages = runtime.harness.messages;
    if (!messages.length) {
      host.flash('Nothing to export yet');
      return;
    }
    text =
      kind === 'html'
        ? toHtml(messages, {
            thread_id: runtime.session.id,
            title: runtime.store.get(runtime.session.id)?.title ?? '',
            workspace: host.workspace,
            model: runtime.harness.model.model,
          })
        : runtime.exportSession();
  }
  if (write(host, path, text)) host.notice(`Exported ${path}`);
}

async function share(host: CommandHost): Promise<void> {
  const path = join(host.home, 'shares', `${host.runtime.session.id}.md`);
  if (!write(host, path, screenMarkdown(host))) return;
  host.shared = path;
  const copied = await host.clipboard(path);
  host.notice(`Local share copy: ${path}${copied ? ' · path copied' : ''}`);
}

function unshare(host: CommandHost): void {
  let path = host.shared;
  if (!path) {
    const candidate = join(
      host.home,
      'shares',
      `${host.runtime.session.id}.md`,
    );
    path = isFile(candidate) ? candidate : undefined;
  }
  if (!path || !isFile(path)) {
    host.flash('No active share file');
    return;
  }
  try {
    unlinkSync(path);
  } catch (error) {
    host.fail(`Delete failed: ${reason(error)}`);
    return;
  }
  host.shared = undefined;
  host.notice(`Unshared ${path}`);
}

async function importSession(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  const raw = args.trim();
  if (!raw) {
    host.flash('Usage: /import <file.jsonl or file.md>');
    return;
  }
  let path = resolve(host.workspace, expandHome(raw));
  if (!isFile(path)) {
    const saved = join(host.home, 'exports', raw);
    if (isFile(saved)) path = saved;
  }
  const detail: { error?: unknown } = {};
  if (!isFile(path, detail)) {
    if (detail.error && fileNotice(detail.error) !== 'invalid_file_input')
      host.fail(reason(detail.error), fileNotice(detail.error));
    else
      host.fail(
        detail.error ? `No such file: ${raw}` : `Not a file: ${raw}`,
        'invalid_file_input',
      );
    return;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
  } catch (error) {
    host.fail(
      error instanceof TypeError
        ? `${basename(path)} is not a text file`
        : `Could not read ${path}: ${reason(error)}`,
      fileNotice(error),
    );
    return;
  }
  const previous = runtime.session.id;
  if (extname(path).toLowerCase() === '.jsonl') {
    try {
      if (host.importSession) await host.importSession(text);
      else await runtime.importSession(text);
    } catch (error) {
      host.fail(
        `${basename(path)} is not a Circle JSONL export: ${reason(error)}`,
      );
      return;
    }
    host.previousSession = previous;
    redrawn(host, `Imported ${path} → ${host.runtime.session.id}`);
    return;
  }
  // Any other file: its text on screen, and the start of it for the model.
  host.undo.push(current(host));
  if (host.createSession) await host.createSession();
  else await runtime.newSession('switch');
  const imported = host.runtime;
  text = imported.jobs.redact(text, imported.session.id);
  host.previousSession = previous;
  imported.store.rename(imported.session.id, basename(path, extname(path)));
  imported.store.append(imported.session.id, [
    {
      id: randomUUID(),
      role: 'user',
      content: 'Imported prior transcript for continuity.\n' + text,
      display: text,
    },
  ]);
  redrawn(host, `Imported ${path}`);
}

async function copy(host: CommandHost): Promise<void> {
  let text = (
    host.undo
      .visible(host.runtime.harness.messages)
      .filter((message) => message.role === 'assistant' && message.content)
      .at(-1)?.content ?? ''
  ).trim();
  // no answer yet: the last line of the transcript that is not yours
  if (!text)
    text =
      transcriptRows(
        { ...host.state, welcome: [] },
        process.stdout.columns || 80,
      )
        .map((row) => stripAnsi(row).trim())
        .findLast(
          (row) => row && !row.startsWith('>') && !row.startsWith('›'),
        ) ?? '';
  if (!text) {
    host.flash('No assistant message to copy');
    return;
  }
  if (await host.clipboard(text)) {
    host.flash(`Copied ${Array.from(text).length} chars`);
    return;
  }
  const path = join(host.home, 'exports', 'last-copy.txt');
  if (write(host, path, text + '\n')) host.flash(`Saved to file · ${path}`);
}

// A list of the settings, as pi's /settings: enter changes the marked one, and the change is
// saved at once, that key alone. Rows that open their own list say so.
function settingsList(host: CommandHost, focusKey?: string): void {
  const runtime = host.runtime;
  const following = <T extends string>(options: readonly T[], value: T): T =>
    options[(options.indexOf(value) + 1) % options.length] ?? options[0]!;
  const auth = host.settings.auth;
  const items: PickerItem[] = [
    { key: 'theme', label: 'theme', meta: host.settings.theme },
    {
      key: 'thinking',
      label: 'show thinking',
      meta: host.state.showThinking ? 'on' : 'off',
    },
    {
      key: 'hook_allow',
      label: 'hook allowed notices',
      meta: host.state.showHookAllow ? 'on' : 'off',
    },
    {
      key: 'double_escape',
      label: 'esc esc opens',
      meta: host.settings.double_escape,
    },
    {
      key: 'model',
      label: 'model',
      meta: `${runtime.harness.model.model} · /models`,
    },
    {
      key: 'depth',
      label: 'thinking depth',
      meta: `${runtime.thinkingLevel || 'default'} · /effort`,
    },
    {
      key: 'default_mode',
      label: 'default mode',
      meta: MODE_WORDS[host.settings.default_mode || 'manual'],
    },
    {
      key: 'endpoint',
      label: 'endpoint',
      meta: `${auth.protocol === OPENCODE_PROTOCOL ? openCodeName(auth.base_url) : auth.protocol} · ${auth.base_url || '—'}`,
    },
    {
      key: 'trusted',
      label: 'trusted folders',
      meta: String(host.settings.trusted_folders.length),
    },
    {
      key: 'mcp',
      label: 'mcp servers',
      meta: `${Object.keys(host.settings.mcpServers).length} · /mcp`,
    },
    { key: 'home', label: 'data folder', meta: shortPath(host.home) },
  ];
  const change = async (item: PickerItem): Promise<void> => {
    const opens: Record<string, [string, string]> = {
      model: ['models', ''],
      depth: ['effort', ''],
      mcp: ['mcp', ''],
      endpoint: ['login', ''],
    };
    if (opens[item.key]) {
      await host.command(...opens[item.key]!);
      return;
    }
    if (item.key === 'default_mode') {
      modePicker(host);
      return;
    }
    if (item.key === 'theme')
      themes(host, following(THEMES, host.settings.theme));
    else if (item.key === 'thinking') {
      const show = !host.state.showThinking;
      host.state.showThinking = show;
      host.settings.hide_thinking = !show;
      saveSettingsChange(host.home, (saved) => {
        saved.hide_thinking = !show;
      });
    } else if (item.key === 'hook_allow') {
      const show = !host.state.showHookAllow;
      host.state.showHookAllow = show;
      host.settings.show_hook_allow = show;
      saveSettingsChange(host.home, (saved) => {
        saved.show_hook_allow = show;
      });
    } else if (item.key === 'double_escape') {
      const next = following(DOUBLE_ESCAPE, host.settings.double_escape);
      host.settings.double_escape = next;
      saveSettingsChange(host.home, (saved) => {
        saved.double_escape = next;
      });
    }
    // The list stays open on the row, showing the new value.
    settingsList(host, item.key);
  };
  host.picker('Settings', items, change, {
    hint: 'enter changes it, saved at once · esc closes',
    focusKey,
  });
}

function setThinking(host: CommandHost, level: string, saved = false): void {
  host.runtime.setThinkingLevel(level);
  const shown = host.runtime.thinkingLevel || level;
  host.flash(
    `Thinking depth → ${shown}` +
      (shown === level
        ? ''
        : ` (the closest this model supports to ${level})`) +
      (saved ? ' · saved as the default' : ''),
    3000,
  );
}
// alt+t: the next depth, for this session.
export function cycleThinking(host: CommandHost): void {
  if (host.runtime.busy) {
    host.flash(BUSY_WORDS.effort!);
    return;
  }
  const levels = host.runtime.thinkingLevels;
  if (!levels.length) {
    host.flash('this model has no selectable thinking depth');
    return;
  }
  const at = levels.indexOf(host.runtime.thinkingLevel);
  setThinking(host, levels[(at + 1) % levels.length]!);
}
function effort(host: CommandHost, args: string): void {
  const runtime = host.runtime;
  const level = args.trim().toLowerCase();
  const levels = runtime.thinkingLevels;
  if (!levels.length) {
    host.flash('this model has no selectable thinking depth');
    return;
  }
  if (level) {
    if (!levels.includes(level)) {
      host.fail(`Unknown depth '${level}' · choose ${levels.join(', ')}`);
      return;
    }
    setThinking(host, level);
    host.notice(`Thinking depth → ${runtime.thinkingLevel || level}`);
    return;
  }
  const now = runtime.thinkingLevel;
  let saved = '';
  try {
    saved = loadSettings(host.home).default_thinking;
  } catch {
    /* An unreadable settings.json marks no default. */
  }
  const notes = depthNotes(runtime);
  host.picker(
    'Thinking depth',
    levels.map((level) => ({
      key: level,
      label: level,
      current: level === now,
      meta: [notes[level] ?? '', level === saved ? 'default' : '']
        .filter(Boolean)
        .join(' · '),
    })),
    (item) => setThinking(host, item.key),
    {
      hint: 'enter uses it in this session · alt+d also makes it the default · alt+t cycles',
      focusKey: now || undefined,
      keys: {
        'alt+d': (item) => {
          if (!item) return;
          host.closePicker();
          saveSettingsChange(host.home, (file) => {
            file.default_thinking = item.key;
          });
          host.settings.default_thinking = item.key;
          setThinking(host, item.key, true);
        },
      },
    },
  );
}

function logout(host: CommandHost): void {
  const plan = host.settings.auth.protocol === 'chatgpt';
  withConnectionLock(host.home, () => {
    clearCredentials(host.home);
    // The kept model lists too: they are what the account was offered
    host.runtime.catalog.openCode.forget();
    host.settings.auth = defaultAuth();
    host.settings.initialized = false;
    saveSettingsChange(host.home, (saved) => {
      saved.auth = defaultAuth();
      saved.initialized = false;
    });
  });
  host.refreshConnection?.();
  if (!plan) {
    host.notice(
      'Signed out · credentials cleared · /login or `circle --init` before the next turn',
      'signed_out',
    );
    return;
  }
  // Revoke the renewable session first, then clear its tokens; the registration stays.
  void signOutOfChatGPT(host.home).then(
    ({ revoked }) =>
      host.notice(
        revoked
          ? 'Signed out of ChatGPT · /login or `circle --init` before the next turn'
          : 'Signed out of ChatGPT here · OpenAI did not confirm the sign-out; disconnect Circle in ChatGPT settings if needed',
        revoked ? 'signed_out' : undefined,
      ),
    (error: unknown) =>
      host.notice(
        `Sign-out failed: ${error instanceof Error ? error.message : String(error)}`,
        'sign_out_failed',
      ),
  );
}

// `done`, `failed · exit 1`, `failed · timeout`, `stopped`.
function outcome(job: Job): string {
  if (job.status === 'done') return 'done';
  if (job.status === 'failed')
    return job.reason && job.reason !== 'exit'
      ? `failed · ${job.reason}`
      : job.exitCode !== undefined
        ? `failed · exit ${job.exitCode}`
        : 'failed';
  return job.status || 'ended';
}
// The goal and the loops as rows of /jobs. Their keys are no job's id.
const GOAL_ROW = 'goal';
const LOOP_ROW = 'loop ';
function automationItems(runtime: AgentRuntime): PickerItem[] {
  const { goal, unreadableGoal, loops } = runtime.automationView();
  return [
    ...(goal
      ? [
          {
            key: GOAL_ROW,
            label: `goal ${(goal.title || goal.objective).replace(/\s+/g, ' ')}`,
            meta: [goal.status, goalClock({ goal, loops })]
              .filter(Boolean)
              .join(' · '),
          },
        ]
      : unreadableGoal
        ? [
            {
              key: GOAL_ROW,
              label: 'goal unreadable',
              meta: unreadableGoal,
            },
          ]
        : []),
    ...loops.map((loop) => ({
      key: LOOP_ROW + loop.id,
      label: `loop ${loop.id} ${loop.prompt.replace(/\s+/g, ' ')}`,
      meta: `${
        loop.phase === 'waiting' ? loopDue(loop.next) : 'running'
      } · ${loop.every ? `every ${loop.every}` : 'adaptive'}`,
    })),
  ];
}
// /jobs: the goal, the loops, then every background job, running ones first; enter opens a
// job's page or says how the goal or the loops stand, ctrl+k pauses the goal, stops a loop or
// a running job (after asking) or removes a job that has ended.
function jobs(host: CommandHost, args: string): void {
  const runtime = host.runtime;
  if (args.trim()) {
    const job = runtime.jobs.get(args.trim());
    if (!job) {
      host.fail(`No job ${args.trim()} · /jobs lists them`);
      return;
    }
    host.state.jobDetail = job;
    host.repaint();
    return;
  }
  const rows = (): PickerItem[] => {
    const all = runtime.jobs.list();
    const running = all.filter((job) => job.status === 'running');
    const ended = all.filter((job) => job.status !== 'running').reverse();
    const jobRows = [...running, ...ended].map((job) => ({
      key: job.id,
      label: `${job.id} ${job.title}`,
      meta:
        (job.status === 'running'
          ? job.detail === 'waiting for you'
            ? 'waiting for you'
            : `running · ${elapsed(job)}`
          : `${outcome(job)} · ${elapsed(job)}`) +
        (job.sessionId !== runtime.session.id ? ' · other session' : ''),
      search: `${job.kind} ${job.source ?? ''}`,
    }));
    const items = [...automationItems(runtime), ...jobRows];
    // A long title leaves room for how its row stands; the search still finds all of it
    const metas = Math.max(
      0,
      ...items.map(({ meta = '' }) => stringWidth(meta)),
    );
    const room = Math.max(16, (process.stdout.columns || 80) - 6 - metas);
    return items.map((item) => ({
      ...item,
      label: truncate(item.label, room),
      search: `${item.label} ${item.search ?? ''}`,
    }));
  };
  const automation = (name: 'goal' | 'loop', args: string): void => {
    host.notice(automationText(runtime.sessionAutomation(name, args)));
    host.state.picker?.setItems(rows());
  };
  // What runs is stopped after a question asked in the list; esc keeps it running.
  const stop = (item: PickerItem | undefined): void => {
    const list = host.state.picker;
    if (!item || !list) return;
    if (item.key === GOAL_ROW) {
      const view = runtime.automationView();
      if (view.unreadableGoal && !view.goal)
        host.flash(`${view.unreadableGoal} · /goal clear removes it`);
      else if (view.goal?.status === 'active')
        list.confirm('Pause the goal?', () => automation('goal', 'pause'));
      else host.flash('the goal is paused · /goal clear removes it');
      return;
    }
    if (item.key.startsWith(LOOP_ROW)) {
      const id = item.key.slice(LOOP_ROW.length);
      list.confirm(`Stop loop ${id}?`, () => automation('loop', `stop ${id}`));
      return;
    }
    const job = runtime.jobs.get(item.key);
    if (!job) return;
    if (job.status !== 'running') {
      runtime.jobs.remove(job.id);
      list.setItems(rows());
      return;
    }
    list.confirm(`Stop ${job.id} ${job.title.slice(0, 40)}?`, async () => {
      await runtime.jobs.stop(job.id, 'user');
      list.setItems(rows());
    });
  };
  host.picker(
    'Background jobs',
    rows(),
    (item) => {
      if (item.key === GOAL_ROW) automation('goal', '');
      else if (item.key.startsWith(LOOP_ROW)) automation('loop', '');
      else host.state.jobDetail = runtime.jobs.get(item.key);
    },
    {
      hint: 'enter opens · ctrl+k stops',
      empty: 'No jobs',
      keys: { 'ctrl+k': stop },
    },
  );
  if (host.state.picker) host.followJobs(host.state.picker, rows);
}

// How long a run or an agent has taken: running, or from start to end.
const took = (started?: number, ended?: number): string =>
  started ? elapsed({ started, ended } as Job) : '';
function runMeta(run: WorkflowRunView): string {
  return run.status === 'running'
    ? `running · ${workflowSummary(run)} · ${took(run.started)}`
    : [
        run.status,
        ((count) => `${count} ${count === 1 ? 'agent' : 'agents'}`)(
          run.agents.filter((agent) => !agent.command).length,
        ),
        took(run.started, run.ended ?? run.started),
      ].join(' · ');
}
// One run of /workflows: its page, with its phases, their agents and each agent's record.
function workflowRun(host: CommandHost, id: string): void {
  const run = host.runtime.workflowRunViews().find((one) => one.id === id);
  if (!run || !host.openWorkflow) {
    host.fail(`No workflow run ${id} · /workflows lists them`);
    return;
  }
  host.openWorkflow(run.id);
}
// /workflows: this conversation's workflow runs, newest first. One run, or a run named, opens at once; enter
// opens one, ctrl+k stops a running one after asking.
function workflows(host: CommandHost, args: string): void {
  const runtime = host.runtime;
  const wanted = args.trim();
  const all = runtime.workflowRunViews();
  if (wanted) {
    const run = all.find((item) => item.id === wanted || item.name === wanted);
    if (run) workflowRun(host, run.id);
    else host.fail(`No workflow run ${wanted} · /workflows lists them`);
    return;
  }
  if (all.length === 1) {
    workflowRun(host, all[0]!.id);
    return;
  }
  const rows = (): PickerItem[] =>
    runtime.workflowRunViews().map((run) => ({
      key: run.id,
      label: `${run.id} ${run.name}`,
      meta: runMeta(run),
      search: run.description,
    }));
  const stop = (item: PickerItem | undefined): void => {
    const list = host.state.picker;
    const run = runtime.workflowRunViews().find((one) => one.id === item?.key);
    if (!list || !run || run.status !== 'running') return;
    list.confirm(`Stop ${run.id} ${run.name}?`, async () => {
      await runtime.stopWorkflow(run.id);
      list.setItems(rows());
    });
  };
  host.picker('Workflows', rows(), (item) => workflowRun(host, item.key), {
    hint: 'enter opens · ctrl+k stops',
    empty: 'No workflow runs in this conversation',
    keys: { 'ctrl+k': stop },
  });
  if (host.state.picker) host.followJobs(host.state.picker, rows);
}

// Device terminals: this conversation's consoles on top (live, then ended), then the
// person's saved profiles that are not open. Enter opens a console's page or connects a
// profile; ctrl+d cuts a console after a question, as /jobs stops a job after one.
async function terminals(host: CommandHost, args: string): Promise<void> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const verb = parts[0]?.toLowerCase() ?? '';
  if (verb === 'precheck') {
    const result = await runOnboardingPrecheck(
      {
        home: () => host.home,
        workspace: () => host.workspace,
        secrets: () => loadSecrets(host.home),
      },
      { bed_id: parts[1] ?? 'default-bed' },
      undefined,
      { record: false },
    );
    host.notice(result.summary);
    return;
  }
  if (verb === 'foreign') {
    const endpoint = parts[1];
    if (!endpoint) {
      host.fail('Usage: /terminals foreign <endpoint>');
      return;
    }
    // It reads through the console of this conversation that is connected to the endpoint. With none, it looks at nothing
    // and says so: that the environment was not read is not the same as nothing running on it.
    const manager = host.terminals?.();
    const conversation = host.runtime.session.id;
    const via = manager
      ? consoleForEndpoint(manager.views(conversation), endpoint)
      : undefined;
    const { report } = await runOnboardingForeignScan(
      {
        home: () => host.home,
        secrets: () => loadSecrets(host.home),
        ...(manager ? { terminal: manager } : {}),
      },
      {
        endpoint,
        save_checkpoint: false,
        ...(via ? { terminal_session: via } : {}),
      },
      { sessionId: conversation, signal: new AbortController().signal },
      manager ? 'no_console_on_endpoint' : 'no_device_terminals',
    );
    host.notice(report.disclosure_zh);
    return;
  }
  if (verb === 'checkpoint') {
    const endpoint = parts[1];
    if (endpoint) {
      const record = loadOnboardingCheckpoint(endpoint, host.home);
      if (!record) {
        host.notice(`No onboarding checkpoint for ${endpoint}`);
        return;
      }
      const pending = pendingOnboardingDevices(
        record,
        Object.keys(record.device_states),
      );
      host.notice(describeCheckpoint(record, pending));
      return;
    }
    const all = listOnboardingCheckpoints(host.home);
    if (!all.length) {
      host.notice('No onboarding checkpoints saved');
      return;
    }
    host.notice(all.map((item) => summarizeCheckpoint(item)).join('\n'));
    return;
  }
  const manager = host.terminals?.();
  if (!manager) {
    host.fail('Device terminals are not part of this build');
    return;
  }
  const thread = host.runtime.session.id;
  if (args.trim()) {
    const open = manager.session(thread, args.trim());
    if (!open) {
      host.fail(`No terminal ${args.trim()} · /terminals lists them`);
      return;
    }
    host.state.jobDetail = undefined;
    host.state.terminalDetail = open;
    host.repaint();
    return;
  }
  const rows = (): PickerItem[] => {
    const saved = loadProfiles(join(host.home, 'terminal-sessions.json'));
    const all = manager.views(thread);
    const live = all.filter(
      (one) => one.state === 'ready' || one.state === 'connecting' || one.held,
    );
    const ended = all.filter((one) => !live.includes(one)).reverse();
    const openTargets = new Set(all.map((one) => one.target));
    return [
      ...[...live, ...ended].map((one) => ({
        key: one.id,
        label: `${one.id} ${one.name}`,
        meta:
          (one.held
            ? 'held by you'
            : one.state === 'connecting'
              ? 'connecting'
              : one.state === 'ready'
                ? `quiet ${Math.round(one.quiet / 1000)}s`
                : one.state + (one.detail ? ` · ${one.detail}` : '')) +
          ` · ${one.transport} ${one.target}`,
        search: one.transport,
      })),
      ...saved
        .filter((profile) => !openTargets.has(profileTarget(profile)))
        .map((profile) => ({
          key: `profile:${profile.name}`,
          label: profile.name,
          meta: `saved · ${profile.transport} ${profileTarget(profile)}`,
          search: 'profile',
        })),
    ];
  };
  const cut = (item: PickerItem | undefined): void => {
    if (!item || !host.cutTerminal) return;
    const list = host.state.picker;
    if (!list || item.key.startsWith('profile:')) return;
    const one = manager.session(thread, item.key);
    if (!one || one.state !== 'ready') {
      list.setItems(rows());
      return;
    }
    list.confirm(`Cut ${item.key} ${one.name}?`, async () => {
      await host.cutTerminal?.(item.key);
      list.setItems(rows());
    });
  };
  host.picker(
    'Device terminals',
    rows(),
    (item) => {
      if (item.key.startsWith('profile:')) {
        const name = item.key.slice('profile:'.length);
        void host.connectTerminal?.(name).catch((error) => host.fail(error));
        return;
      }
      host.openTerminal?.(item.key);
    },
    {
      hint: 'enter opens · ctrl+d cuts',
      empty: 'No terminals',
      keys: { 'ctrl+d': cut },
    },
  );
  if (host.state.picker) host.followTerminals?.(host.state.picker, rows);
}

async function skill(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  // The folders the runtime reads too; userHome is set only by an embedder or a test.
  const skills = discoverSkills(
    host.workspace,
    host.home,
    runtime.options.userHome,
  );
  const token = args.trim();
  if (!token) {
    const fields = (item: SkillInfo): string[] =>
      (
        [
          ['allowed-tools', item.allowed_tools],
          ['disallowed-tools', item.disallowed_tools],
        ] as const
      ).flatMap(([field, entries]) =>
        entries
          ? [aligned(' '.repeat(23), `${field}: ${entries.join(', ')}`)]
          : [],
      );
    const problems = skills
      .filter((item) => item.allowed_tools || item.disallowed_tools)
      .flatMap((item) => runtime.skillTools(item).problems);
    host.notice(
      skills.length
        ? [
            'Skills:',
            '',
            ...skills.map((skill) => {
              const source = skill.source_label
                ? ` (${skill.source_label})`
                : '';
              return [
                aligned(
                  `  ${pad(skill.name, 20)} `,
                  `${skill.description}${source}`,
                ),
                ...fields(skill),
              ].join('\n');
            }),
            ...(problems.length
              ? ['', 'Not applied:', ...problems.map((line) => `  ${line}`)]
              : []),
            '',
            'Load with /skill <name>',
          ].join('\n')
        : 'No skills found. Install with `npx skills add … -a amp` (writes .agents/skills), or add SKILL.md under ~/.circle/skills / .agent/skills.',
    );
    return;
  }
  const name = token.split(/\s/, 1)[0]!;
  const skillArgs = token.slice(name.length).trim();
  let body: string;
  try {
    body = loadSkillBody(name, skills);
  } catch (error) {
    host.fail(`Error: ${reason(error)}`);
    return;
  }
  const tools = await runtime.activateSkillHooks(name);
  // As the `skill` tool gives it
  body = runtime.jobs.redact(body, runtime.session.id, [skillArgs]);
  const applied = runtime.applySkillTools(findSkill(name, skills)!, 'person');
  runtime.store.append(runtime.session.id, [
    {
      id: randomUUID(),
      role: 'user',
      internal: 'skill',
      content:
        `[Circle system] Skill \`${name}\` loaded via /skill.` +
        (skillArgs ? `\nUser arguments: ${skillArgs}\n` : '\n') +
        `Follow it for subsequent requests until the user says otherwise.\n\n${body}` +
        (tools ? `\n\n${tools}` : ''),
    },
  ]);
  host.notice(
    [
      `Loaded skill \`${name}\`` + (skillArgs ? ` args='${skillArgs}'` : ''),
      ...applied.lines.map((line) => `  ${line}`),
    ].join('\n'),
  );
}

async function compact(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  if (runtime.harness.messages.length < 2) {
    host.flash('Nothing to compact yet');
    return;
  }
  let result: string;
  try {
    result = await runtime.compact(args.trim());
  } catch (error) {
    if (!(
      error &&
      typeof error === 'object' &&
      'compactionOperationId' in error
    ))
      host.fail(`Compact failed: ${reason(error)}`);
    host.repaint();
    return;
  }
  if (result === 'Nothing to compact yet')
    host.flash(
      'Nothing to compact yet · the conversation fits in the context',
      4000,
    );
  host.repaint();
}

// The screen is drawn again from the saved messages of the session now open.
function redrawn(host: CommandHost, note: string): void {
  host.undo.showAll();
  host.clearNotices();
  host.notice(note);
}
async function newSession(host: CommandHost): Promise<void> {
  const opened = openNewSession(host);
  host.holdTyped?.(opened);
  await opened;
}
async function openNewSession(host: CommandHost): Promise<void> {
  const runtime = host.runtime;
  const previous = runtime.session.id;
  const gone = runtime.automationView();
  const created = host.createSession
    ? await host.createSession('new')
    : (await runtime.newSession(), true);
  if (created === false) return;
  host.previousSession = previous;
  host.state.usage = emptyUsage();
  const { length } = gone.loops;
  redrawn(
    host,
    [
      `New session ${host.runtime.session.id}`,
      gone.goal && `goal cleared · ${gone.goal.objective}`,
      gone.unreadableGoal &&
        `goal unreadable (kept intact on previous session) · ${gone.unreadableGoal}`,
      length && `stopped ${length === 1 ? '1 loop' : `${length} loops`}`,
    ]
      .filter(Boolean)
      .join('\n'),
  );
}
async function continueSession(host: CommandHost): Promise<void> {
  const runtime = host.runtime;
  const previous = host.previousSession;
  const current = runtime.session.id;
  const empty = !runtime.harness.messages.some(
    (message) => !message.internal || message.internal === 'job_notice',
  );
  // After a restart nothing is remembered in this process. An empty home opens
  // the latest saved session in this folder instead of flashing and staying put.
  const resumed = !previous || previous === current;
  const target = !resumed
    ? previous
    : empty
      ? runtime.store
          .list(host.workspace)
          .find((session) => session.id !== current)?.id
      : undefined;
  if (!target) {
    host.flash('No previous session');
    return;
  }
  if (host.openSession) await host.openSession(target);
  else await runtime.switchSession(target);
  host.previousSession = current;
  if (host.runtime.viewOnly) {
    host.notice(
      `Open in another terminal · view only · circle --fork ${target} copies it here`,
    );
    return;
  }
  const title = (host.runtime.store.get(target)?.title || target).slice(0, 40);
  host.notice(
    resumed ? `Resumed ${target} · ${title}` : `Continued ${target} · ${title}`,
  );
}
// Open a saved session. One from another folder is copied into this one; the original stays.
async function openSession(host: CommandHost, id: string): Promise<void> {
  const runtime = host.runtime;
  const source = runtime.store.get(id);
  const previous = runtime.session.id;
  if (host.openSession) await host.openSession(id);
  else await runtime.switchSession(id);
  host.previousSession = previous;
  if (host.runtime.viewOnly) {
    host.notice(
      `Open in another terminal · view only · circle --fork ${id} copies it here`,
    );
    return;
  }
  const title = (
    host.runtime.store.get(host.runtime.session.id)?.title ||
    source?.title ||
    id
  ).slice(0, 40);
  host.notice(
    host.runtime.session.id === id
      ? `Resumed ${id} · ${title}`
      : `Forked ${id} from ${shortPath(source?.workspace ?? '')} → ${host.runtime.session.id}`,
  );
}
// /cd <path>: this conversation goes on in another folder, its history with it.
async function cd(host: CommandHost, args: string): Promise<void> {
  if (!args.trim()) {
    host.notice(
      `folder ${shortPath(host.workspace)} · /cd <path> moves this session to another`,
    );
    return;
  }
  if (!host.moveSession) throw new Error('/cd needs the full-screen terminal');
  await host.moveSession(args);
}
// /resume [n|id]: a list of this folder's sessions, or one by its number there or the end of
// its id.
async function resume(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  const target = args.trim();
  if (!target) {
    sessionList(host, false);
    return;
  }
  const sessions = runtime.store.list(host.workspace);
  if (!sessions.length) {
    host.flash('No earlier session in this folder');
    return;
  }
  const number = /^\d+$/.test(target) ? Number(target) : 0;
  const chosen =
    number >= 1 && number <= sessions.length
      ? sessions[number - 1]
      : sessions.find(
          (session) => session.id === target || session.id.endsWith(target),
        );
  if (!chosen) {
    host.fail(`No session '${target}' in this folder · /resume lists them`);
    return;
  }
  if (chosen.id === runtime.session.id) {
    host.flash('Already in that session');
    return;
  }
  await openSession(host, chosen.id);
}
// Type to search titles and message text; tab shows every folder's sessions, ctrl+r renames
// one (the old name is selected), ctrl+k deletes one. ctrl+d stays the exit key.
function sessionList(
  host: CommandHost,
  everywhere: boolean,
  query = '',
  focusKey?: string,
): void {
  const runtime = host.runtime;
  const again = (focus?: string): void =>
    sessionList(host, everywhere, host.state.picker?.query ?? query, focus);
  const here = runtime.store.get(runtime.session.id)?.workspace;
  const sessions = everywhere
    ? runtime.store.list()
    : runtime.store.list(host.workspace);
  const labels = sessionRowLabels(sessions, runtime.store);
  host.picker(
    everywhere ? 'Sessions · every folder' : 'Sessions · this folder',
    sessions.map((session) => {
      const messages = runtime.store.messages(session.id);
      return {
        key: session.id,
        label: labels.get(session.id) || session.title || '(untitled)',
        meta:
          sessionAge(session.activity ?? session.updated) +
          (host.sessionStatus?.(session.id)
            ? ` · ${host.sessionStatus(session.id)}`
            : '') +
          (everywhere || session.workspace !== here
            ? ` · ${pathTail(session.workspace)}`
            : ''),
        detail: messages
          .filter(
            (message) =>
              (message.role === 'user' || message.role === 'assistant') &&
              !message.internal,
          )
          .map((message) =>
            plainPreview(message.display || message.content || '', 240),
          )
          .filter(Boolean)
          .join(' · '),
        search: sessionSearchText(session, messages),
        current: session.id === runtime.session.id,
      };
    }),
    async (item) => {
      if (item.key !== host.runtime.session.id) {
        await openSession(host, item.key);
        return;
      }
      // Picking the session already on screen checks the lock again.
      host.watchLease?.();
    },
    {
      hint: everywhere
        ? 'enter opens · tab this folder · ctrl+r renames · ctrl+k deletes'
        : 'enter opens · tab every folder · ctrl+r renames · ctrl+k deletes',
      empty: (_typed, total) =>
        total === 0
          ? everywhere
            ? 'No sessions saved'
            : 'No sessions in this folder'
          : 'No matches',
      focusKey: focusKey ?? runtime.session.id,
      keys: {
        tab: () => sessionList(host, !everywhere, host.state.picker?.query),
        // Both ask in the list; esc there leaves the session as it was.
        'ctrl+r': (item) => {
          if (!item) return;
          if (host.heldElsewhere?.(item.key)) {
            host.flash(VIEW_ONLY_WORDS, 4000);
            return;
          }
          const stored = runtime.store.get(item.key)?.title ?? '';
          host.state.picker?.ask(
            'Rename',
            stored,
            (text) => {
              const title = text.trim().replace(/\s+/g, ' ');
              if (!title) return;
              runtime.store.rename(item.key, title, true);
              again(item.key);
            },
            {
              replace: true,
              keys: 'typing replaces the name · enter saves · esc cancels',
            },
          );
        },
        'ctrl+k': (item) => {
          if (!item) return;
          const label = (
            runtime.store.get(item.key)?.title ||
            item.label.split(' · ')[0] ||
            item.label
          ).slice(0, 40);
          host.state.picker?.confirm(
            `${host.sessionStatus?.(item.key) ? 'Stop and delete' : 'Delete'} “${label}” and its messages?`,
            async () => {
              if (host.deleteSession) await host.deleteSession(item.key);
              else runtime.store.delete(item.key);
              if (host.previousSession === item.key) host.previousSession = '';
              if (host.selected?.() !== false) again();
              host.flash(`Deleted ${label}`);
            },
          );
        },
      },
    },
  );
  if (query && host.state.picker) host.state.picker.query = query;
}
// /tree goes back to a message of this session; /fork starts a new session from before one of
// your messages. Your message comes back to the box to change and send again.
async function tree(
  host: CommandHost,
  args: string,
  fork: boolean,
): Promise<void> {
  const runtime = host.runtime;
  host.snoozeJobs();
  const branches = conversationTree(runtime.store, runtime.session.id);
  const order = walk(branches);
  const go = async (key: string, named = false): Promise<void> => {
    const checkpoint = runtime.store.checkpoint(key)!;
    if (!checkpoint.message) throw new Error('selected entry has no message');
    const user = checkpoint.message.role === 'user';
    if (!fork && key === branches.leaf && !user) {
      host.flash('Already here');
      return;
    }
    if (
      !fork &&
      (runtime.busy ||
        runtime.jobs.list().some((job) => job.status === 'running'))
    )
      throw new Error(
        'change this branch after the current turn and background jobs finish',
      );
    const point = user ? checkpoint.parent : checkpoint.id;
    if (!fork && runtime.viewOnly) {
      host.flash(VIEW_ONLY_WORDS, 4000);
      return;
    }
    if (fork) {
      const session = runtime.store.fork(
        runtime.session.id,
        host.workspace,
        point,
      );
      const previous = runtime.session.id;
      if (host.openSession) await host.openSession(session.id);
      else await runtime.switchSession(session.id);
      host.previousSession = previous;
    } else runtime.selectPoint(point);
    if (user)
      host.setDraft(
        checkpoint.message.display || checkpoint.message.content,
        checkpoint.message.pastes,
      );
    redrawn(
      host,
      !fork
        ? `Back ${user ? 'before your message' : 'after that answer'} · ` +
            'your next message starts a new branch · /tree shows them all'
        : named
          ? `Forked from ${key} → ${host.runtime.session.id}`
          : `Forked → ${host.runtime.session.id} · your message is back in the box`,
    );
  };
  // /fork <id>: straight from that message.
  const target = args.trim();
  if (
    fork &&
    target &&
    runtime.store
      .tree(runtime.session.id)
      .some(
        (checkpoint) =>
          checkpoint.id === target && !checkpoint.message.internal,
      )
  ) {
    await go(target, true);
    return;
  }
  // Yours in the order /tree shows them, the last one marked.
  const yours = order
    .map(([key]) => branches.entries.get(key)!)
    .filter((entry) => entry.role === 'user');
  if (fork) {
    if (!yours.length) {
      host.flash('No message to fork from yet');
      return;
    }
    host.picker(
      'Fork from a message',
      yours.map((entry, index) => ({
        key: entry.key,
        label: rowText(entry.text),
        meta: `${index + 1}/${yours.length}`,
      })),
      (item) => go(item.key),
      {
        hint: 'a new session with everything before it; the message comes back to edit',
        focusKey: yours.at(-1)!.key,
      },
    );
    if (args.trim() && host.state.picker) host.state.picker.query = args.trim();
    return;
  }
  if (!order.length) {
    host.flash('Nothing in this session yet');
    return;
  }
  let mine = false;
  let marks = runtime.store.labels(runtime.session.id);
  // Every branch: indented where it splits, `here` at the point the conversation is at and
  // `·` on the way to it.
  const rows = (): PickerItem[] => {
    const onPath = new Set(pathTo(branches, branches.leaf));
    return order
      .filter(([key]) => !mine || branches.entries.get(key)!.role === 'user')
      .map(([key, depth]) => {
        const mark = marks[branches.entries.get(key)!.message.id];
        return {
          key,
          label: treeRow(branches, key, depth, mark),
          meta: key === branches.leaf ? 'here' : onPath.has(key) ? '·' : '',
          search: mark ?? '',
          current: key === branches.leaf,
        };
      });
  };
  host.picker('Session tree', rows(), (item) => go(item.key), {
    hint: 'enter goes back there · L labels · ctrl+u only your messages',
    focusKey: branches.leaf,
    keys: {
      'ctrl+u': () => {
        mine = !mine;
        host.state.picker?.setItems(rows());
      },
      // Asked in the list: enter sets it (empty removes it), esc leaves it as it was.
      L: (item) => {
        const message = item && branches.entries.get(item.key)?.message;
        const list = host.state.picker;
        if (!message || !list) return;
        if (runtime.viewOnly) {
          host.flash(VIEW_ONLY_WORDS, 4000);
          return;
        }
        list.ask(
          'Label (empty removes it)',
          marks[message.id] ?? '',
          (text) => {
            runtime.store.setLabel(runtime.session.id, message.id, text);
            marks = runtime.store.labels(runtime.session.id);
            list.setItems(rows());
          },
        );
      },
    },
  });
  if (args.trim() && host.state.picker) host.state.picker.query = args.trim();
}
// Variables as Windows writes them: `NAME=value` sets one, `NAME=` removes it, and the model
// writes %NAME% in a tool's arguments. A secret is a variable whose value it never sees.
const assignment = (text: string) => {
  const match = text.match(/^([^=\s]+)\s*(?:=(.*))?$/s);
  return match ? { name: match[1]!.toUpperCase(), value: match[2] } : undefined;
};
const NAME_RULE =
  'a name is capital letters, digits and _, starting with a letter';
function variablesList(host: CommandHost): void {
  const saved = host.settings.variables;
  host.picker(
    'Variables',
    [
      ...Object.entries(saved).map(([name, value]) => ({
        key: 'variable:' + name,
        label: `${name}=${value}`,
        meta: 'variable',
      })),
      ...secretNames(host.home).map((name) => ({
        key: 'secret:' + name,
        label: `${name}=••••••••`,
        meta: 'secret',
      })),
      {
        key: 'new-variable',
        label: 'new variable',
        meta: '/variables NAME=value',
      },
      { key: 'new-secret', label: 'new secret', meta: '/secrets NAME' },
    ],
    (item) => {
      const [kind, name = ''] = item.key.split(':');
      host.setDraft(
        kind === 'variable'
          ? `/variables ${name}=${saved[name] ?? ''}`
          : kind === 'secret'
            ? `/secrets ${name}`
            : item.key === 'new-variable'
              ? '/variables '
              : '/secrets ',
      );
    },
    {
      hint: 'enter puts the command in the input box · NAME= removes',
      empty: 'no variables',
    },
  );
}
/** The model's next request is told the variables and the secrets' names anew. */
function variablesChanged(host: CommandHost, next: Record<string, string>) {
  host.settings.variables = next;
  host.runtime.options.settings.variables = next;
  saveSettingsChange(host.home, (saved) => {
    saved.variables = next;
  });
  host.runtime.refreshPrompt();
}
function variables(host: CommandHost, args: string): void {
  const text = args.trim();
  if (!text) return variablesList(host);
  const parsed = assignment(text);
  if (!parsed || !VARIABLE_NAME.test(parsed.name)) {
    host.fail(`Usage: /variables NAME=value · ${NAME_RULE}`);
    return;
  }
  const { name, value } = parsed;
  const saved = host.settings.variables;
  if (value === undefined) {
    host.notice(
      name in saved
        ? `${name}=${saved[name]}`
        : secretNames(host.home).includes(name)
          ? `${name} is a secret · /secrets ${name} sets it`
          : `No variable ${name}`,
    );
    return;
  }
  if (secretNames(host.home).includes(name)) {
    host.fail(`${name} is a secret · /secrets ${name} sets it`);
    return;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (!(name in saved)) {
      host.flash(`No variable ${name}`);
      return;
    }
    const { [name]: _removed, ...rest } = saved;
    variablesChanged(host, rest);
    host.notice(`Removed variable ${name}`);
    return;
  }
  variablesChanged(host, { ...saved, [name]: trimmed });
  host.notice(`${name}=${trimmed} · ${variableCopy().saved(name)}`);
}
async function secrets(host: CommandHost, args: string): Promise<void> {
  const text = args.trim();
  if (!text) return variablesList(host);
  const parsed = assignment(text);
  if (!parsed || !VARIABLE_NAME.test(parsed.name)) {
    host.fail(`Usage: /secrets NAME · ${NAME_RULE}`);
    return;
  }
  const { name, value } = parsed;
  if (value !== undefined) {
    if (value.trim()) {
      // The value would be on the screen and in the input box's history
      host.fail(
        `Type a secret's value on its masked card: /secrets ${name}, then enter`,
      );
      return;
    }
    if (!removeSecret(host.home, name)) host.flash(`No secret ${name}`);
    else {
      host.runtime.refreshPrompt();
      host.notice(`Removed secret ${name}`);
    }
    return;
  }
  if (name in host.settings.variables) {
    host.fail(`${name} is a variable · /variables ${name}= removes it first`);
    return;
  }
  const typed = await host.secretValue(
    `${name}\n${variableCopy().secretCard(name)}`,
  );
  if (!typed) {
    host.flash('No secret saved');
    return;
  }
  saveSecret(host.home, name, typed);
  host.runtime.refreshPrompt();
  host.notice(`Saved secret ${name} · ${variableCopy().saved(name)}`);
}
async function clone(host: CommandHost): Promise<void> {
  const runtime = host.runtime;
  const previous = runtime.session.id;
  const session = runtime.store.fork(runtime.session.id, host.workspace);
  if (host.openSession) await host.openSession(session.id);
  else await runtime.switchSession(session.id);
  host.previousSession = previous;
  redrawn(host, `Cloned this branch → ${session.id}`);
}

function hooks(host: CommandHost): void {
  const { hooks: rows, untrusted, disabled, errors } = host.runtime.listHooks();
  const width = noticeColumns();
  const line = (row: (typeof rows)[number], waiting: boolean): string => {
    const hook = row.hook;
    const state = row.spent
      ? 'ran once'
      : waiting
        ? `waiting for /skill ${hook.skill ?? hook.name}`
        : '';
    const parts = [
      hook.name,
      hook.sourceLabel,
      hook.matcherText ? `${hook.event}(${hook.matcherText})` : hook.event,
      ...(hook.condition ? [`if ${hook.condition.text}`] : []),
      ...(hook.screenshot ? ['with screenshot'] : []),
      ...(hook.async ? ['in the background'] : []),
      ...(hook.onFailure === 'block' ? ['blocks on failure'] : []),
      [hook.command, ...(hook.args ?? [])].join(' '),
      ...(state ? [state] : []),
    ];
    return wrapHang(`  ${parts.join(' · ')}`, width, 2).join('\n');
  };
  const running = rows.filter((row) => row.active || row.spent);
  const waiting = rows.filter((row) => !row.active && !row.spent);
  const lines: string[] = [];
  if (disabled) lines.push('hooks are off: disableAllHooks is set', '');
  if (untrusted) lines.push('project hooks need a trusted folder', '');
  for (const error of errors)
    lines.push(
      wrapHang(
        `  ${hookFileShown(error.file, host.workspace)} · ${error.message}`,
        width,
        2,
      ).join('\n'),
    );
  if (errors.length) lines.push('');
  if (!rows.length) {
    lines.push('No hooks configured.');
    host.notice(lines.join('\n'));
    return;
  }
  lines.push('Hooks:', '');
  if (running.length) lines.push(...running.map((row) => line(row, false)));
  if (waiting.length) {
    if (running.length) lines.push('');
    lines.push('Skill hooks waiting for load:', '');
    lines.push(...waiting.map((row) => line(row, true)));
  }
  host.notice(lines.join('\n'));
}

const HANDLERS: Record<string, Handler> = {
  new: newSession,
  continue: continueSession,
  resume,
  cd,
  tree: (host, args) => tree(host, args, false),
  fork: (host, args) => tree(host, args, true),
  clone,
  help,
  hotkeys: (host) => host.notice(formatHotkeys()),
  plan,
  yolo,
  mode,
  thinking,
  details,
  themes,
  name,
  session,
  usage,
  approvals,
  mcp,
  bot: botCommand,
  extensions,
  hooks,
  trust,
  undo,
  redo,
  rewind,
  init,
  export: exportSession,
  share,
  unshare,
  import: importSession,
  copy,
  settings: (host) => settingsList(host),
  variables,
  secrets,
  effort,
  logout,
  goal(host, args) {
    try {
      const notice = host.runtime.sessionAutomation('goal', args);
      if (goalWent(notice)) host.snoozeJobs();
      host.notice(automationText(notice));
    } catch (error) {
      if (!(error instanceof AutomationRefused)) throw error;
      host.flash(error.message, 4000);
      if (error.typed) host.giveBack?.(`/goal ${args}`);
    }
  },
  loop(host, args) {
    host.notice(automationText(host.runtime.sessionAutomation('loop', args)));
  },
  queue(host) {
    const harness = host.runtime.harness;
    const items = () =>
      harness.queuedRows.map((row) => ({
        key: row.id,
        label: row.display,
        meta: row.kind,
      }));
    let version = harness.queuedVersion;
    host.picker(
      'queued messages',
      items(),
      async (item) => {
        await host.runtime.sendQueuedThrough(item.key);
      },
      {
        empty: 'no queued messages',
        refreshItems: () => {
          if (version === harness.queuedVersion) return;
          version = harness.queuedVersion;
          return items();
        },
        hint: 'enter sends through · ctrl+r edits · ctrl+k removes',
        keys: {
          'ctrl+k': (item) => {
            if (item) harness.removeInput(item.key);
          },
          'ctrl+r': (item) => {
            const row = harness.queuedRows.find((r) => r.id === item?.key);
            if (row)
              host.state.picker?.ask(
                'edit queued message',
                row.editText ?? row.display,
                (value) => {
                  try {
                    harness.editInput(row.id, row.text, value);
                  } catch (error) {
                    host.setDraft(
                      [host.state.draft, value].filter(Boolean).join('\n\n'),
                    );
                    throw error;
                  }
                },
              );
          },
        },
      },
    );
  },
  jobs,
  workflows,
  terminals,
  skill,
  agents,
  compact,
  bridge,
  memory,
  knowledge: knowledgeCommand,
};
// /bridge: open the localhost bridge so the editor the person already uses can
// tell Circle what is open and what is selected, and answer a diff request.
async function bridge(host: CommandHost, args: string): Promise<void> {
  const runtime = host.runtime;
  const verb = args.trim().split(/\s+/)[0] ?? '';
  if (!verb || verb === 'status') {
    host.notice(runtime.editorBridge.statusText());
    return;
  }
  if (verb === 'start') {
    if (runtime.editorBridge.running) {
      host.flash('the bridge is already open \u00b7 /bridge shows where');
      return;
    }
    try {
      const info = await runtime.editorBridge.start();
      host.notice(
        [
          `Bridge open at ${info.url}`,
          `Token for the editor side: ${info.token}`,
          `Written where an editor can find it: ${info.file}`,
          host.settings.editor_bridge
            ? 'The conversation has four tools: editor_status, editor_active_file, editor_selection and editor_open_diff.'
            : 'editor_bridge is off in your settings, so the model has no editor tools yet: set it to true and /reload.',
          'Nothing reaches disk until you accept in the editor \u00b7 /bridge stop closes it again',
        ].join('\n'),
      );
    } catch (error) {
      host.fail(`Bridge failed to start: ${(error as Error).message}`);
    }
    return;
  }
  if (verb === 'stop') {
    if (!runtime.editorBridge.running) {
      host.flash('the bridge is not open');
      return;
    }
    await runtime.editorBridge.stop();
    host.notice(
      'Bridge closed \u00b7 nothing more reaches the editor, and no request of yours is waiting',
    );
    return;
  }
  if (verb === 'token') {
    const info = runtime.editorBridge.info;
    if (!info) {
      host.flash('the bridge is not open \u00b7 /bridge start opens it');
      return;
    }
    host.notice(`Token: ${info.token}`);
    return;
  }
  host.flash('Usage: /bridge [start|stop|token]');
}
// The memory Circle keeps for itself: one dated line per fact, in a file the
// system prompt already reads whole. Nothing is captured on its own: a line is
// written when the person says so, and taken back the same way.
function memoryTargetsOf(host: CommandHost) {
  return memoryTargets(host.workspace, host.home);
}

function memoryList(host: CommandHost): void {
  const lines = ['What Circle remembers between sessions:'];
  let number = 0;
  for (const target of memoryTargetsOf(host)) {
    const state = memoryState(target.path);
    lines.push('');
    lines.push(
      state.exists
        ? `${target.scope}: ${target.path} · ${state.bytes} bytes read whole`
        : `${target.scope}: ${target.path} · none yet`,
    );
    for (const entry of memoryEntries(target))
      lines.push(`  ${++number}. ${entry.date} · ${entry.note}`);
  }
  lines.push('');
  lines.push(
    number
      ? `/memory remove <number> takes one back`
      : `/memory add <note> writes one line here`,
  );
  lines.push(
    '/memory add account <note> writes to the data folder, for anything you work on',
  );
  lines.push(
    '--no-context-files (-nc) does not leave these out: they are memory, not instructions',
  );
  lines.push(...instructionList(host));
  lines.push(...autoMemoryLines(host));
  host.notice(lines.join('\n'));
}

/**
 * What `/memory` says of the model's own memory: whether this session keeps one, where it
 * is and how many memories it holds, and what turns it on or off.
 */
function autoMemoryLines(host: CommandHost): string[] {
  const folder = host.runtime.autoMemoryFolder;
  const pinned = autoMemoryPinned();
  if (!folder)
    return ['', `auto memory off · ${host.runtime.autoMemoryOffReason()}`];
  let memories = 0;
  try {
    memories = readdirSync(folder).filter(
      (name) => /\.md$/i.test(name) && name.toLowerCase() !== 'memory.md',
    ).length;
  } catch {
    /* Nothing is kept yet: the folder is made with the first memory. */
  }
  const problem = host.runtime.autoMemoryProblem;
  return [
    '',
    `auto memory on · ${shownPath(folder)} · ${memories} ${memories === 1 ? 'memory' : 'memories'}`,
    ...(problem ? [problem] : []),
    pinned?.on ? pinned.why : '/memory auto off turns it off',
  ];
}

/** Whose a file in the prompt is, in the list's words. */
const INSTRUCTION_SCOPE = {
  user: 'yours',
  project: 'project',
  local: 'this machine',
} as const;

/** The files `/memory` numbers: those in the prompt, then those given since for the files worked on. */
function listedInstructions(host: CommandHost): {
  prompt: LoadedInstruction[];
  given: LoadedInstruction[];
} {
  return {
    prompt: host.runtime.loadedInstructionFiles,
    given: host.runtime.givenInstructionFiles,
  };
}

/**
 * The instruction and memory files the prompt in use was built from, and after them the ones
 * the conversation was given for the files it worked on, numbered for `/memory open`: whose
 * each is, where, its size, where it was cut and why it is there.
 */
function instructionList(host: CommandHost): string[] {
  const { prompt, given } = listedInstructions(host);
  const count = (bytes: number) => bytes.toLocaleString('en-US');
  const lines = [''];
  if (!prompt.length && !given.length) {
    lines.push('instruction files: none read in this session');
    return lines;
  }
  const row = (file: LoadedInstruction, index: number): string =>
    `  ${index + 1}. ${INSTRUCTION_SCOPE[file.scope]} · ${shownPath(file.path)} · ${count(file.bytes)} bytes` +
    (file.omitted ? ' · named, not read' : '') +
    (file.parent
      ? ` · imported by ${shownPath(file.parent)}`
      : file.globs?.length
        ? ` · rule for ${file.globs.join(', ')}${file.moreGlobs ? ` and ${file.moreGlobs} more` : ''}`
        : '');
  if (prompt.length) {
    lines.push(
      `instruction and memory files in this session's prompt · ${count(instructionBytes(prompt))} bytes:`,
    );
    prompt.forEach((file, index) => lines.push(row(file, index)));
  }
  if (given.length) {
    lines.push(
      `read since, for the files worked on · ${count(instructionBytes(given.filter((file) => !file.omitted)))} bytes:`,
    );
    given.forEach((file, index) =>
      lines.push(row(file, prompt.length + index)),
    );
  }
  lines.push(
    '/memory open <number> opens one in your editor · /memory refresh reads them again',
  );
  return lines;
}

async function memory(host: CommandHost, args: string): Promise<void> {
  if (await structuredMemoryCommand(host, args)) return;
  const trimmed = args.trim();
  if (!trimmed) {
    memoryList(host);
    return;
  }
  const verb = trimmed.split(/\s+/)[0]!;
  if (verb === 'add') {
    let rest = trimmed.slice(verb.length).trim();
    const account = /^account(\s|$)/.test(rest);
    if (account) rest = rest.slice('account'.length).trim();
    if (!rest) {
      host.flash('Usage: /memory add [account] <note>');
      return;
    }
    // A line about this project waits for the folder to be trusted, as every
    // other write into it does. The account file sits in Circle's own folder.
    if (!account && !isFolderTrusted(host.settings, host.workspace)) {
      host.flash('Trust this folder first: /trust');
      return;
    }
    const target = memoryTargetFor(
      account ? 'account' : 'project',
      host.workspace,
      host.home,
    );
    const added = addMemory(target, rest);
    if (!added.ok) {
      host.flash(added.why);
      return;
    }
    const entry = added.entry!;
    // The number the list would show, so the notice can say what removes it.
    const position =
      allMemoryEntries(host.workspace, host.home).findIndex(
        (found) => found.path === entry.path && found.line === entry.line,
      ) + 1;
    host.notice(
      [
        `Remembered · ${entry.scope} · ${entry.path}`,
        `  ${entry.text}`,
        `It reaches the model with the next session's prompt · /memory remove ${position} takes it back`,
      ].join('\n'),
    );
    return;
  }
  if (verb === 'remove') {
    const target = trimmed.slice(verb.length).trim();
    if (!/^\d+$/.test(target)) {
      host.flash('Usage: /memory remove <number>');
      return;
    }
    const removed = removeMemory(host.workspace, host.home, Number(target));
    if (!removed.ok) {
      host.flash(removed.why);
      return;
    }
    const entry = removed.entry!;
    host.notice(
      `Forgotten · ${entry.scope} · line ${entry.line} of ${entry.path}\n  ${entry.text}`,
    );
    return;
  }
  if (verb === 'auto') {
    const want = trimmed.slice(verb.length).trim().toLowerCase();
    if (want !== 'on' && want !== 'off') {
      host.flash('Usage: /memory auto on|off');
      return;
    }
    let value: boolean | undefined;
    try {
      value = host.runtime.setAutoMemory(want === 'on');
    } catch (error) {
      host.flash(error instanceof Error ? error.message : String(error));
      return;
    }
    // The conversation opened next goes by it, and so do the others open here, from their
    // next turn on
    if (value === undefined) delete host.settings.autoMemoryEnabled;
    else host.settings.autoMemoryEnabled = value;
    host.eachRuntime?.((runtime) => {
      if (runtime !== host.runtime) runtime.applyAutoMemorySetting(value);
    });
    // Kept in the settings either way; what this session does can be decided elsewhere
    const now = Boolean(host.runtime.autoMemoryFolder);
    host.notice(
      now === (want === 'on')
        ? `auto memory ${want}`
        : `auto memory stays ${now ? 'on' : 'off'} here · ${now ? (autoMemoryPinned()?.why ?? '') : host.runtime.autoMemoryOffReason()}`,
    );
    return;
  }
  if (verb === 'open') {
    const target = trimmed.slice(verb.length).trim();
    const listed = listedInstructions(host);
    const files = [...listed.prompt, ...listed.given];
    if (!/^\d+$/.test(target)) {
      host.flash('Usage: /memory open <number>');
      return;
    }
    const file = files[Number(target) - 1];
    if (!file) {
      host.flash(
        files.length
          ? `there are only ${files.length} files in the list`
          : 'no instruction file was read in this session',
      );
      return;
    }
    if (!host.editFile) {
      host.notice(file.path);
      return;
    }
    // The conversation goes on by the copy it read: what the editor changed counts when it reads the files again
    if (await host.editFile(file.path))
      host.flash('/memory refresh reads the files again', 4000);
    return;
  }
  host.flash(
    'Usage: /memory [add [account] <note>|remove <number>|open <number>|refresh|auto on|off]',
  );
}

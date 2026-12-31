import { circleNotice } from '../message_index.js';
import { palette, sgrJoin, statusLight } from '../ink/theme.js';
import { DATABASE_WAIT_STATUS } from '../locale.js';
import type { LampState } from '../ink/theme.js';
import {
  wrap,
  pad,
  stringWidth,
  truncate,
  truncateStyled,
} from '../ink/string_width.js';
import { Kept } from '../ink/kept.js';
import type { Message, Usage } from '../types.js';
import type { Todo } from '../tools.js';
import { planVisible } from '../plan_state.js';
import {
  dialogRows,
  forgetCard,
  type DialogState,
} from '../ink/components/dialog_card.js';
import type { Picker } from '../ink/components/picker.js';
import { planRows } from '../ink/components/plan_panel.js';
import type { UserShellView } from '../user_shell.js';
import {
  outputTail,
  plainJobOutput,
  shownEnd,
  type Job,
  type JobRegistry,
} from '../jobs.js';
import {
  SECRET_BOUNDARY_LOOKAHEAD,
  identityShown,
  secretByteLookaheadOf,
  secretLookahead,
  withSecretLookahead,
} from '../secrets.js';
import type { CompactionProgress } from '../compaction.js';
import type { SubagentView } from './subagents.js';
import { TranscriptFind, highlightMatches } from './transcript_find.js';
import {
  markdownRows,
  terminalText,
} from '../ink/components/markdown_renderer.js';
import {
  completionRows,
  draftCursor,
  draftLines,
  type Completion,
} from './composer.js';
import { frameElapsed, loopFrame } from '../ink/components/loop_frame.js';
import {
  busyLabel,
  compactionRow,
  footerRow,
  headerRows,
  turnUsageRow,
  type TurnUsage,
} from './status_rows.js';
import { automationStatus, automationWords } from './automation_line.js';
import {
  agentRows,
  agentTitle,
  jobBand,
  jobRows,
  stripHeader,
  terminalBand,
  terminalRows,
  AGENT_ROWS,
  JOB_ROWS,
} from './strip_rows.js';
import type { WorkflowRunView } from '../workflows.js';
import type { WorkflowCommandActivity } from '../workflow_command.js';
import {
  workflowPage,
  type WorkflowPage,
  type WorkflowPageState,
} from './workflow_page.js';
import {
  terminalScreenLines,
  terminalScreenRows,
} from '../terminal/tui_screen.js';
import type { TerminalSession, TerminalView } from '../terminal/sessions.js';
import {
  extensionRows,
  HIDDEN_TOOLS,
  backgroundJob,
  messageColour,
  noticeRows,
  resultRows,
  stripHtmlComments,
  thinkingRows,
  toolRow,
} from './tool_rows.js';
import {
  detailBand,
  detailRows,
  taskAgents,
  taskSummaryRows,
  agentRunning,
  type BandAction,
  type DetailBand,
} from './agent_rows.js';
import { paletteRev } from '../ink/theme.js';
import { PLAN_CHOICES } from '../plan_file.js';
import { COMMAND_MARK, DONE_MARK, WAITING_MARK } from './notice_marks.js';
import { withoutHookLines } from '../hook_display.js';
// Of a job's output, its end is on the page.
const PAGE_BYTES = 64_000;
export interface ScreenState {
  messageIndex?: Parameters<typeof circleNotice>[0];
  messages: Message[];
  notices: string[];
  // Where each notice goes: after the message with this id, `''` before the first message,
  // nothing (or no entry) after everything. Kept in step with `notices`.
  noticeAnchors?: (string | undefined)[];
  // Optional indexed one-line display form folded in place of `notices[i]` when tools are folded.
  noticeLines?: (string | undefined)[];
  welcome: string[];
  draft: string;
  draftCursor: number;
  draftTop?: number;
  draftRows?: number;
  completion?: Completion;
  /** Written by renderScreen: the conversation's rows in view, and how far up it scrolls. */
  view?: { rows: number; maxScroll: number };
  model: string;
  workspace: string;
  version: string;
  busy: boolean;
  waiting: boolean;
  /** Text on the screen is selected with the mouse: esc takes the selection away. */
  selected?: boolean;
  /** By call id, the latest a running call said of its progress (#554). */
  toolProgress?: Record<string, string>;
  planMode: boolean;
  /** Another terminal is running this session. The transcript is readable. */
  viewOnly?: boolean;
  autoMode: boolean;
  acceptEdits?: boolean;
  todos: Todo[];
  planStart?: number;
  planFocused?: boolean;
  queue?: { steering: string[]; followUp: string[] };
  queueRows?: { kind: string; display: string }[];
  userShells?: UserShellView[];
  showThinking: boolean;
  showHookAllow?: boolean;
  showTools: boolean;
  streaming: string;
  thinking: string;
  usage: Usage;
  /** Streaming, and the endpoint has not reported this session's usage yet. */
  usageUnreported?: boolean;
  flash: string;
  flashLine?: string;
  // Extensions' status lines, at the right of the footer.
  extensionStatus?: { text: string; lamp: LampState }[];
  started: number;
  scroll: number;
  /** The columns the conversation is laid out at while the window's own are still changing:
   * its rows are cut to the window. Unset, the window's. */
  layoutWidth?: number;
  /** The first row in view of a scrolled conversation, how many rows were in view, and the
   * columns they were laid out at. */
  promptAnchor?: {
    id: string;
    offset: number;
    scroll: number;
    rows?: number;
    width?: number;
  };
  promptLink?: { id: string; row: number; start: number };
  taskLinks?: Map<number, string>;
  /** Set by renderScreen: the transcript's screen rows and its first row shown. */
  viewport?: { top: number; height: number; first: number; total: number };
  /**
   * Set by renderScreen: the rows between the welcome and the first one in view. Below zero
   * some of the welcome is on the screen; a page in its place is any number of rows away.
   */
  welcomeAway?: number;
  dialog?: DialogState;
  picker?: Picker;
  hiddenTurns: number;
  jobs?: Job[];
  /** The goal and the loops of this conversation, while they hold. */
  automation?: import('../session_automation.js').AutomationView;
  otherSessions?: { id: string; title: string; waiting: boolean }[];
  jobDetail?: Job;
  /** What a job printed, as it is shown: a saved secret's value reads as its name. */
  jobText?: JobRegistry['redact'];
  // This conversation's live device terminals for the strip, and the one the page shows.
  terminals?: TerminalView[];
  terminalDetail?: TerminalSession;
  // Attached: keystrokes go to the device and its cursor is drawn.
  terminalAttached?: boolean;
  /**
   * What the device page drew its console at, filled in by the render: the app gives
   * that size to the device, so it lays out for the width it is actually shown at.
   */
  terminalPage?: { cols: number; rows: number };
  compaction?: CompactionProgress;
  contextInput?: number;
  contextEstimated?: boolean;
  contextWindow?: number;
  costText?: string;
  subagents?: SubagentView[];
  selectedAgent?: string;
  // The strip row and the page button under the mouse.
  hoverAgent?: string;
  hoverButton?: BandAction;
  // The strip's first row when you scrolled it with the wheel; unset, it follows the selection.
  stripStart?: number;
  // The job whose strip row is under the mouse, when it is a workflow's.
  hoverJob?: string;
  /** This conversation's workflow runs, while one is running or its page is open. */
  workflowRuns?: WorkflowRunView[];
  workflowCommand?: (
    run: WorkflowRunView,
    index: number,
  ) => WorkflowCommandActivity | undefined;
  /** The workflow run whose page is open, and what the page shows. */
  workflowPage?: WorkflowPageState;
  // The row or button of the run's page under the mouse.
  workflowHover?: string;
  /** Set by renderScreen: what the run's page drew, and the screen rows of its band and of its columns. */
  workflowView?: { page: WorkflowPage; bandRow: number; top: number };
  /** Set by renderScreen: the screen row of the strip's first job row, the jobs its rows show
   * and, for a workflow's job, its run. */
  stripJobs?: {
    row: number;
    jobs: string[];
    runs: (string | undefined)[];
    agents: (string | undefined)[];
  };
  agentDetail?: SubagentView;
  /** Set by renderScreen: the screen row of a subagent page's band and its buttons. */
  pageButtons?: { row: number; spans: DetailBand['spans'] };
  /** Set by renderScreen: the screen row of the strip's first subagent row, the subagents
   * its rows show, top to bottom, how many rows the strip takes with its header, and
   * whether it has subagents folded away to scroll to. */
  stripAgents?: {
    row: number;
    ids: string[];
    rows: number;
    scrollable: boolean;
  };
  find?: TranscriptFind;
  historySearch?: { query: string; match: boolean };
  renderToolResult?: (message: Message) => string[] | undefined;
  /** Changes with what draws the results in `renderToolResult`: rows kept from before go. */
  rendererRev?: number;
  // ctrl+t: thinking rows show their text; otherwise they are one folded row each.
  thinkingExpanded?: boolean;
  // How long each answer's thinking took, by message id, and the one streaming now.
  thinkingSeconds?: Record<string, number>;
  liveThinkingSeconds?: number;
  // The line under each finished turn, by the id of the turn's last message.
  turnUsage?: Record<string, TurnUsage>;
  // The busy word for this turn and the tokens the turn has written so far.
  busyVerb?: string;
  busyTokens?: number;
  // While a model request is being tried again, why and which try: `timeout 3/10`.
  busyRetry?: string;
  // MCP servers whose local tools list is being read before the turn starts.
  busyLocalTools?: string[];
  // The header: thinking depth, the folder's git branch, and whether setup or trust is
  // asking (`gate`) or the session is up (`connected`).
  thinkingDepth?: string;
  branch?: string;
  gate?: boolean;
  connected?: boolean;
  /** Startup is waiting out a held database lock. */
  storeWait?: boolean;
}
// Blocks are separated by exactly one blank row; inside a block there is none. An answer is
// its thinking rows plus the text after them, a tool group is consecutive tool rows.
const CONTINUES: Record<string, string[]> = {
  text: ['thinking'],
  thinking: ['thinking'],
  tool: ['tool'],
  lamp: ['lamp'],
};
// Rows of a frozen message, by message identity: the store serves the same message objects
// while a head does not move, so the rows survive repaints. The key carries the theme, the
// width, the fold flags and the turn's numbers; anything dynamic is never cached.
interface CachedBlock {
  key: string;
  rows: string[];
  outKind: string;
  taskLinks?: Array<[number, string]>;
}
const blockCache = new WeakMap<Message, CachedBlock>();
// The rows under a call, by its stored result: a message with several calls is not frozen until
// the last one has ended, and the results of the others are there before.
const resultCache = new WeakMap<
  Message,
  { key: string; shown: Message; rows?: string[] }
>();
// The output of a `!` command cut into lines, by the command it is of. ctrl+o shows more or
// fewer of them, and another conversation comes and goes.
const outputCache = new WeakMap<
  object,
  { output: string; width: number; lines: string[] }
>();
function outputLines(owner: object, output: string, width: number): string[] {
  let cached = outputCache.get(owner);
  if (cached?.output !== output || cached.width !== width) {
    cached = { output, width, lines: wrap(terminalText(output), width) };
    outputCache.set(owner, cached);
  }
  return cached.lines;
}
// Rows of a text that no frozen message holds: a notice, the output of a `!` command, the reply
// being written, a message that such a command stands under. Each frame keeps what it used for
// the next one; what that one does not use goes.
interface LaidText {
  key: string;
  rows: string[];
}
let laidBefore = new Map<string, LaidText[]>();
let laidNow = new Map<string, LaidText[]>();
function laidOut(text: string, key: string, make: () => string[]): string[] {
  const used = laidNow.get(text);
  const again = used?.find((one) => one.key === key);
  if (again) return again.rows;
  const laid = laidBefore.get(text)?.find((one) => one.key === key) ?? {
    key,
    rows: make(),
  };
  if (used) used.push(laid);
  else laidNow.set(text, [laid]);
  return laid.rows;
}
// The rows of a line that a job printed, by the line as it is shown: a saved secret is already
// its name there. The page has the end of the output on every frame, and mostly the same lines.
const printed = new Kept<string[]>(200_000);
function printedRows(line: string, width: number): string[] {
  return printed.of(`${width}\0${line}`, () => wrap(line, width));
}
interface PromptRow {
  id: string;
  text: string;
  start: number;
}
export function transcriptRows(
  state: ScreenState,
  width: number,
  prompts?: PromptRow[],
  taskLinks?: Map<number, string>,
): string[] {
  const p = palette();
  laidBefore = laidNow;
  laidNow = new Map();
  const rows: string[] = [...state.welcome];
  const links: Array<[number, string]> = [];
  let lastKind = 'welcome';
  const gap = (kind: string): void => {
    if (
      rows.length &&
      rows.at(-1) !== '' &&
      !(CONTINUES[kind] ?? []).includes(lastKind)
    )
      rows.push('');
    lastKind = kind;
  };
  let messages = state.messages.filter(
    (message) =>
      !message.internal ||
      message.internal === 'job_notice' ||
      message.internal === 'hook_notice' ||
      message.internal === 'interrupted',
  );
  let hide = state.hiddenTurns;
  while (hide-- > 0) {
    let index = messages.length - 1;
    while (index >= 0 && messages[index]!.role !== 'user') index--;
    messages = messages.slice(0, Math.max(0, index));
  }
  const block = (
    marker: string,
    content: string,
    style = '',
    base = p.text,
    markdown = false,
    kind = 'other',
  ): void => {
    gap(kind);
    const laid = laidOut(
      content,
      [paletteRev(), width, markdown, marker, style, base].join('\0'),
      () => {
        const lines = markdown
          ? markdownRows(content, width - 3, { base, background: style })
          : wrap(terminalText(content), width - 3);
        // A lamp for a marker ends in a reset: the row's tint and colour come back after it.
        const lead =
          ' ' +
          marker.replaceAll(p.reset, p.reset + sgrJoin(style, base)) +
          ' ';
        return lines.map(
          (line, index) =>
            sgrJoin(style, base) +
            pad((index === 0 ? lead : '   ') + line, width) +
            p.reset,
        );
      },
    );
    for (const row of laid) rows.push(row);
  };
  // Your words: the blue `›` in the marker column, the words emphasised.
  const user = (content: string): void => {
    gap('user');
    const laid = laidOut(
      content,
      [paletteRev(), width, 'user'].join('\0'),
      () =>
        wrap(terminalText(content), width - 3).map(
          (line, index) =>
            (index === 0 ? ` ${p.blue}›${p.reset} ` : '   ') +
            p.em +
            line +
            p.reset,
        ),
    );
    for (const row of laid) rows.push(row);
  };
  const thinking = (text: string, done: boolean, seconds?: number): void => {
    if (
      !state.showThinking ||
      !stripHtmlComments(text).replace(
        /[\s\u200b\u200c\u200d\ufeff\u2060\u00ad]/g,
        '',
      )
    )
      return;
    gap('thinking');
    const expanded = Boolean(state.thinkingExpanded);
    const laid = laidOut(
      text,
      [paletteRev(), width, 'thinking', done, seconds, expanded].join('\0'),
      () => thinkingRows(text, { done, seconds, expanded, width }),
    );
    if (!laid.length) return;
    for (const row of laid) rows.push(row);
  };
  const shellRows = (
    shell: {
      command: string;
      output: string;
      exitCode?: number;
      status: UserShellView['status'];
      quiet?: boolean;
    },
    owner: object = shell,
  ): void => {
    block('›', (shell.quiet ? '!!' : '!') + shell.command, '', p.blue);
    block(
      statusLight(
        shell.status === 'running'
          ? 'running'
          : shell.status === 'done'
            ? 'ok'
            : shell.status === 'error'
              ? 'error'
              : 'none',
      ),
      `execute(${shell.command})${shell.exitCode !== undefined ? ` · exit ${shell.exitCode}` : ''}${shell.status === 'background' ? ' · background' : ''}`,
      p.write_bg,
    );
    const laid = laidOut(
      shell.output,
      [paletteRev(), width, 'shell', state.showTools].join('\0'),
      () => {
        const lines = outputLines(owner, shell.output, width - 5);
        const shown = (state.showTools ? lines : lines.slice(0, 3)).map(
          (line) => '   ' + p.dim + '⎿ ' + line + p.reset,
        );
        if (!state.showTools && lines.length > 3)
          shown.push(
            p.faint + `… +${lines.length - 3} lines · ctrl+o` + p.reset,
          );
        return shown;
      },
    );
    for (const row of laid) rows.push(row);
  };
  const localShells = state.userShells ?? [];
  const localIds = new Set(
    localShells.map((shell) => shell.persistedMessageId),
  );
  for (const shell of localShells.filter((shell) => !shell.anchor))
    shellRows(shell);
  // Each notice after the message it came after; one whose message is not on screen, and
  // one from before anchors existed, after everything as before.
  const anchors = state.noticeAnchors ?? [];
  const lines = state.noticeLines ?? [];
  const shownIds = new Set(messages.map((message) => message.id));
  const placed = new Map<string, string[]>();
  const trailing: string[] = [];
  state.notices.forEach((note, index) => {
    const anchor = anchors[index];
    const line = lines[index];
    if (line && !state.showTools) note = line;
    if (anchor === undefined || (anchor !== '' && !shownIds.has(anchor)))
      trailing.push(note);
    else placed.set(anchor, [...(placed.get(anchor) ?? []), note]);
  });
  const noticeBlock = (note: string): void => {
    if (note.startsWith(COMMAND_MARK)) {
      user(note.slice(COMMAND_MARK.length));
      return;
    }
    const lamp = note.startsWith(DONE_MARK)
      ? 'ok'
      : note.startsWith(WAITING_MARK)
        ? 'wait'
        : undefined;
    if (lamp) {
      block(
        statusLight(lamp),
        note.slice(DONE_MARK.length),
        '',
        p.dim,
        false,
        'lamp',
      );
      return;
    }
    const failed = note.startsWith('✖') && !note.startsWith('✖ Interrupted');
    block(
      note.startsWith('✖') ? '✖' : ' ',
      note.replace(/^✖\s*/, ''),
      '',
      failed ? p.red : messageColour(note),
    );
  };
  for (const note of placed.get('') ?? []) noticeBlock(note);
  const agents = taskAgents(messages, state.subagents ?? []);
  // The reply a running turn is working on: the newest one with tool calls.
  const newestReply = messages.findLast(
    (message) => message.role === 'assistant' && message.tool_calls?.length,
  );
  // Indexes over the messages, so matching a call to its result is a lookup, not a scan
  // of the whole history for every call.
  const toolResults = new Map<string, Message>();
  const calledIds = new Set<string>();
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) calledIds.add(call.id);
    if (message.role === 'tool' && message.tool_call_id)
      toolResults.set(message.tool_call_id, message);
  }
  const anchored = new Map<string, UserShellView[]>();
  for (const shell of localShells)
    if (shell.anchor)
      anchored.set(shell.anchor, [
        ...(anchored.get(shell.anchor) ?? []),
        shell,
      ]);
  // A message whose rows nothing will change: every call has its result, no subagent
  // under it is still running, no `!` command anchors here. Its rows are cached and
  // replayed until the width, the fold flags, the theme or the turn's numbers change.
  const cacheable = (message: Message): boolean => {
    if (message.role === 'assistant')
      for (const call of message.tool_calls ?? []) {
        if (!toolResults.has(call.id)) return false;
        const agent = agents.get(call.id);
        if (agent && call.args.background !== true && agentRunning(agent))
          return false;
      }
    return !anchored.has(message.id);
  };
  // A fold flag counts only for a message that has what it folds: the others keep their rows
  // when it changes.
  const blockKey = (message: Message, inKind: string, lead: number): string =>
    [
      paletteRev(),
      width,
      state.showTools &&
      (message.role === 'tool' ||
        message.tool_calls?.length ||
        message.shell ||
        message.jobDetails ||
        message.hook)
        ? 1
        : 0,
      state.showThinking && message.thinking ? 1 : 0,
      state.showHookAllow ? 1 : 0,
      state.thinkingExpanded && message.thinking ? 1 : 0,
      // An extension draws only the results that stand under a call.
      message.tool_calls?.length && state.renderToolResult
        ? `x${state.rendererRev ?? 0}`
        : 0,
      message.thinking_seconds ?? state.thinkingSeconds?.[message.id] ?? '',
      state.turnUsage?.[message.id]?.seconds ?? '',
      // A child may finish before its title request. Repaint its folded call when the title arrives.
      message.tool_calls
        ?.map((call) => {
          const child = agents.get(call.id);
          return child ? JSON.stringify([child.id, agentTitle(child)]) : '';
        })
        .join('\0') ?? '',
      message.interrupted ? 1 : 0,
      // A command of this session is drawn after the message it was typed under.
      message.shell && localIds.has(message.id) ? 1 : 0,
      // A result is drawn by itself only while its call is not in view.
      message.role === 'tool' && calledIds.has(message.tool_call_id ?? '')
        ? 1
        : 0,
      inKind,
      lead,
    ].join('|');
  const emit = (message: Message): void => {
    if (message.shell) {
      if (!localIds.has(message.id))
        shellRows(
          {
            command: message.shell.command,
            output: message.shell.output,
            exitCode: message.shell.exit_code,
            status: message.shell.exit_code === 0 ? 'done' : 'error',
          },
          message.shell,
        );
      for (const shell of localShells.filter(
        (shell) => shell.anchor === message.id,
      ))
        shellRows(shell);
      return;
    }
    if (message.internal === 'interrupted') {
      noticeBlock('✖ Interrupted');
      return;
    }
    if (message.internal === 'hook_notice') {
      if (message.hook?.kind === 'allowed' && !state.showHookAllow) return;
      const line = circleNotice(state.messageIndex, message);
      if (line && !state.showTools) rows.push(...noticeRows(line, width));
      else noticeBlock(message.display || message.content);
      return;
    }
    if (message.internal === 'job_notice') {
      gap('notice');
      const line = message.resultLine ?? message.display ?? '';
      rows.push(...noticeRows(line, width));
      if (state.showTools && message.jobDetails)
        noticeBlock(message.jobDetails);
    } else if (message.role === 'user')
      user(message.display ?? message.content);
    else if (message.role === 'assistant') {
      if (message.thinking)
        thinking(
          message.thinking,
          true,
          message.thinking_seconds ?? state.thinkingSeconds?.[message.id],
        );
      if (message.content.trim())
        block('●', message.content, '', p.text, true, 'text');
      // Calls run one after another: the first without a result is the one running (or
      // waiting on you), the ones after it have not started. Task calls next to each other
      // run together: each is running (or waiting) from its subagent until its result is in.
      let first = true;
      for (const call of message.tool_calls ?? []) {
        const result = toolResults.get(call.id);
        let laid = result && resultCache.get(result);
        const laidKey = [paletteRev(), width, state.showTools, call.name].join(
          '\0',
        );
        if (result && laid?.key !== laidKey) {
          laid = {
            key: laidKey,
            shown: { ...result, content: withoutHookLines(result.content) },
          };
          resultCache.set(result, laid);
        }
        const shownResult = laid?.shown;
        // A call left without a result by a turn that has ended (interrupted, or a
        // session from an older version) is not running: its lamp stays unlit.
        const live = (state.busy || state.waiting) && message === newestReply;
        // A subagent folded under its row; one in the background is a job instead.
        const agent = agents.get(call.id);
        const together = agent && call.args.background !== true;
        const pending =
          result || !live
            ? 'none'
            : together
              ? agent.state === 'waiting'
                ? 'wait'
                : 'running'
              : !first
                ? 'none'
                : state.waiting
                  ? 'wait'
                  : 'running';
        if (!result) first = false;
        if (HIDDEN_TOOLS.has(call.name)) continue;
        gap('tool');
        if (!state.showTools && result?.resultLine) {
          rows.push(...noticeRows(result.resultLine, width));
          continue;
        }
        if (agent) links.push([rows.length, agent.id]);
        rows.push(
          toolRow(
            agent
              ? {
                  ...call,
                  args: { ...call.args, description: agentTitle(agent) },
                }
              : call,
            shownResult,
            {
              width,
              pending,
              progress:
                pending === 'running'
                  ? state.toolProgress?.[call.id]
                  : undefined,
            },
          ),
        );
        if (together)
          rows.push(
            ...taskSummaryRows(agent, { width, expanded: state.showTools }),
          );
        if (!laid) continue;
        // An extension may start to draw this tool's results at any time: it is asked again.
        const drawn =
          extensionRows(state.renderToolResult?.(laid.shown), call, {
            width,
            expanded: state.showTools,
          }) ??
          (laid.rows ??= resultRows(call, laid.shown, {
            width,
            expanded: state.showTools,
          }));
        for (const row of drawn) rows.push(row);
      }
    } else if (message.role === 'tool') {
      // A result whose call is not in view (the turn was cut short of it).
      const called = calledIds.has(message.tool_call_id ?? '');
      if (!called && !HIDDEN_TOOLS.has(message.name ?? '')) {
        const shownMessage = {
          ...message,
          content: withoutHookLines(message.content),
        };
        const call = {
          id: message.tool_call_id ?? '',
          name: message.name ?? 'tool',
          args: {},
        };
        gap('tool');
        rows.push(toolRow(call, shownMessage, { width }));
        rows.push(
          ...resultRows(call, shownMessage, {
            width,
            expanded: state.showTools,
          }),
        );
      }
    }
    for (const shell of localShells.filter(
      (shell) => shell.anchor === message.id,
    ))
      shellRows(shell);
    const usage = state.turnUsage?.[message.id];
    if (usage) {
      rows.push(turnUsageRow(usage));
      lastKind = 'usage';
    }
    // A stopped reply keeps `interrupted` on itself. The mark is that flag,
    // so reopening shows it without an injected "reply was not saved" line.
    if (message.role === 'assistant' && message.interrupted)
      noticeBlock('✖ Interrupted');
  };
  for (const message of messages) {
    const startRow = rows.length;
    links.length = 0;
    const frozen = cacheable(message);
    if (frozen) {
      const inKind = lastKind;
      // How the next block's leading gap will decide: 0 no rows yet, 1 last row is
      // content, 2 last row is the blank that separated blocks.
      const lead = rows.length ? (rows.at(-1) === '' ? 2 : 1) : 0;
      const key = blockKey(message, inKind, lead);
      const cached = blockCache.get(message);
      if (cached && cached.key === key) {
        rows.push(...cached.rows);
        lastKind = cached.outKind;
        for (const [offset, id] of cached.taskLinks ?? [])
          taskLinks?.set(startRow + offset, id);
      } else {
        const start = rows.length;
        emit(message);
        const block = rows.slice(start);
        if (block.length)
          blockCache.set(message, {
            key,
            rows: block,
            outKind: lastKind,
            taskLinks: links.length
              ? links.map(([row, id]) => [row - start, id])
              : undefined,
          });
      }
    } else emit(message);
    for (const [row, id] of links) taskLinks?.set(row, id);
    if (
      message.role === 'user' &&
      !message.internal &&
      !message.shell &&
      rows.length > startRow
    )
      prompts?.push({
        id: message.id,
        text: message.display ?? message.content,
        start: startRow + (rows[startRow] === '' ? 1 : 0),
      });
    for (const note of placed.get(message.id) ?? []) noticeBlock(note);
  }
  if (state.thinking)
    thinking(
      state.thinking,
      Boolean(state.streaming),
      state.liveThinkingSeconds,
    );
  if (state.streaming.trim())
    block('●', state.streaming, '', p.text, true, 'text');
  for (const note of trailing) noticeBlock(note);
  if (rows.length && rows.at(-1) !== '') rows.push('');
  return rows;
}
// The strip under the footer: the turn's subagents (and the one selected or open), then the
// background jobs that are still running; `ids` are the subagents its rows show.
function stripRows(
  state: ScreenState,
  width: number,
  height: number,
): {
  rows: string[];
  ids: string[];
  scrollable: boolean;
  jobs: { at: number; shown: Job[] };
} {
  // Only what runs: a subagent that ended leaves the strip, selected or open or not.
  const agents = (state.subagents ?? []).filter(
    (agent) =>
      !agent.background && ['running', 'waiting'].includes(agent.state),
  );
  const selected = state.agentDetail?.id ?? state.selectedAgent;
  const jobs = (state.jobs ?? [])
    .filter((job) => job.status === 'running')
    .map((job) => {
      const child =
        job.kind === 'agent' &&
        job.agent &&
        state.subagents?.find((agent) => agent.id === job.agent);
      return child ? { ...job, title: agentTitle(child) } : job;
    });
  const terminals = (state.terminals ?? []).filter(
    (one) => one.held || one.state === 'connecting' || one.state === 'ready',
  );
  if (!agents.length && !jobs.length && !terminals.length)
    return {
      rows: [],
      ids: [],
      scrollable: false,
      jobs: { at: 0, shown: [] },
    };
  const now = Date.now();
  const most = Math.min(AGENT_ROWS, Math.max(1, Math.floor((height - 8) / 3)));
  const last = Math.max(0, agents.length - most);
  const at = Math.max(
    0,
    agents.findIndex((agent) => agent.id === selected),
  );
  // Where the wheel left it, else where the selection is.
  const start = Math.min(last, Math.max(0, state.stripStart ?? at - most + 1));
  const visible = agents.slice(start, start + most);
  const rows = [
    stripHeader(agents.length, jobs.length, width, terminals.length),
  ];
  rows.push(
    ...agentRows(visible, {
      width,
      selected,
      hover: state.hoverAgent,
      hidden: agents.length - visible.length,
      now,
    }),
  );
  const jobMax = Math.floor(
    (height - rows.length - (state.todos.length ? 14 : 8)) / 2,
  );
  const jobsAt = rows.length;
  rows.push(
    ...jobRows(jobs, {
      width,
      now,
      runs: new Map(
        (state.workflowRuns ?? []).flatMap((run) =>
          run.job ? [[run.job, run] as const] : [],
        ),
      ),
      ...(state.hoverJob ? { hover: state.hoverJob } : {}),
      ...(state.jobText ? { jobText: state.jobText } : {}),
      // A job's tokens: its subagent's and those of the subagents that one started
      tokens: (state.subagents ?? []).reduce(
        (sum, agent) =>
          agent.jobId
            ? sum.set(agent.jobId, (sum.get(agent.jobId) ?? 0) + agent.tokens)
            : sum,
        new Map<string, number>(),
      ),
      max: jobMax,
    }),
  );
  rows.push(
    ...terminalRows(terminals, {
      width,
      now,
      max: Math.max(1, Math.floor((height - rows.length - 4) / 2)),
    }),
  );
  return {
    rows,
    ids: visible.map((agent) => agent.id),
    scrollable: agents.length > most,
    jobs: {
      at: jobsAt,
      shown: jobs.slice(0, Math.max(1, Math.min(JOB_ROWS, jobMax))),
    },
  };
}
export interface ScreenCursor {
  /** 1-based screen row and column. */
  row: number;
  col: number;
}
export function renderScreen(
  state: ScreenState,
  width: number,
  height: number,
  cursor?: { value?: ScreenCursor },
): string[] {
  width = Math.max(12, width);
  height = Math.max(8, height);
  const laidWidth = Math.max(12, state.layoutWidth ?? width);
  const p = palette();
  const bottom: string[] = [];
  const retry =
    state.busy &&
    state.busyRetry &&
    !state.showTools &&
    state.messageIndex?.('circle.model_request_retrying');

  let cursorInBottom: { index: number; col: number } | undefined;
  if (state.picker)
    bottom.push(
      ...state.picker.rows(width, Math.max(3, Math.floor(height / 3))),
    );
  const {
    rows: strip,
    ids: stripIds,
    scrollable: stripScrollable,
    jobs: stripJobs,
  } = stripRows(state, width, height);
  // The plan frame stays up while a card asks: the plan-exit card is about it, so the plan
  // you would implement sits above the card instead of being hidden by it.
  if (
    planVisible(
      state.todos,
      Boolean(state.dialog?.options.includes(PLAN_CHOICES.manual)),
    )
  ) {
    bottom.push(
      ...planRows(
        state.todos,
        width,
        state.planStart,
        state.waiting ? 'wait' : state.busy ? 'running' : 'idle',
        state.planFocused,
      ),
    );
  }
  // Above the input box: the compaction under way, then the messages waiting to be read.
  if (state.compaction) bottom.push(compactionRow(state.compaction, width));
  if (!state.dialog && state.queue) {
    const queued = state.queueRows?.map(
      (row) => `${row.kind}: ${row.display}`,
    ) ?? [
      ...state.queue.steering.map((text) => `steering: ${text}`),
      ...state.queue.followUp.map((text) => `follow-up: ${text}`),
    ];
    const maximum = Math.max(1, Math.floor(height / 2) - 2);
    for (const text of queued.slice(0, maximum))
      bottom.push(
        p.faint +
          pad(
            truncate(' ' + terminalText(text).replace(/\s+/g, ' '), width),
            width,
          ) +
          p.reset,
      );
    if (queued.length > maximum)
      bottom.push(
        p.faint +
          ` +${queued.length - maximum} queued · /queue shows all` +
          p.reset,
      );
  }
  const mode = state.viewOnly
    ? 'view only'
    : state.planMode
      ? 'read-only'
      : state.autoMode
        ? 'auto'
        : state.acceptEdits
          ? 'accept edits'
          : '';
  const modeSgr = state.viewOnly
    ? p.yellow
    : state.planMode
      ? p.green
      : state.autoMode
        ? p.yellow
        : p.blue;
  // How the goal and the loops stand, directly above the input box: a list that opens over the
  // box does not move it.
  const standing =
    state.automation &&
    automationStatus(state.automation, width - 2, { still: state.waiting });
  const standingRow = standing ? [' ' + standing] : [];
  // What is left of the box's top edge, after its corners and a word on its left.
  const note = (
    taken: number,
    hint: 'none' | 'typed' | 'all',
  ): string | undefined =>
    state.automation &&
    automationWords(state.automation, width - 8 - taken, hint);
  // What else esc does first: it closes what is open, and clears a draft while nothing runs
  const escTaken =
    state.selected ||
    state.picker ||
    state.completion ||
    state.find ||
    state.historySearch ||
    state.planFocused ||
    state.selectedAgent ||
    state.jobDetail ||
    state.agentDetail ||
    state.workflowPage ||
    state.terminalDetail ||
    (state.draft && !state.busy);
  // The reason row is the composer, so its completion list sits above the card.
  if (state.dialog?.input !== undefined && state.completion && !state.picker)
    bottom.push(...completionRows(state.completion, width));
  if (state.dialog)
    bottom.push(
      ...standingRow,
      ...dialogRows(
        state.dialog,
        width,
        Math.max(5, height - 4 - strip.length - standingRow.length),
        { word: mode, sgr: modeSgr },
        note(0, 'none'),
      ),
    );
  else {
    forgetCard();
    // The frame says whose turn it is: the rainbow runs while the model works.
    const seconds = (Date.now() - state.started) / 1000;
    const waiting = state.storeWait ? DATABASE_WAIT_STATUS : '';
    const syncDetail = state.busyLocalTools?.length
      ? `reading local tools from ${state.busyLocalTools.join(', ')}`
      : undefined;
    const label = waiting
      ? ''
      : state.busy
        ? retry ||
          busyLabel(
            state.busyRetry ? 'Retrying' : (state.busyVerb ?? 'Brewing'),
            seconds,
            state.busyTokens ?? 0,
            state.busyRetry ?? syncDetail,
          )
        : '';
    if (waiting)
      bottom.push(p.yellow + pad(truncate(waiting, width), width) + p.reset);
    if (state.completion && !state.picker)
      bottom.push(...completionRows(state.completion, width));
    const frame = loopFrame(width, {
      elapsed: waiting || !state.busy ? undefined : frameElapsed(seconds),
      label,
      // The busy word keeps its place. Its clock has the room of two digits from the start, or
      // the goal's words would be cut anew whenever it gets its second one or loses it
      note: note(
        stringWidth(label.replace(/\b\d(?=[ms]\b)/g, '00')),
        escTaken ? 'typed' : 'all',
      ),
      mode,
      modeSgr,
    });
    bottom.push(...standingRow, frame.top);
    const draftStart = bottom.length;
    for (const line of draftLines(state, width, height))
      bottom.push(
        frame.left + p.text + pad(line, width - 2) + p.reset + frame.right,
      );
    bottom.push(frame.bottom);
    // The real cursor parks on the composer's own: the IME anchors its candidates there.
    if (cursor) {
      const at = draftCursor(state, width, height);
      cursorInBottom = {
        index: draftStart + at.row,
        col: at.col + 2, // the frame's left border, then the cell within the line; 1-based
      };
    }
  }
  const searchStatus =
    state.find?.status ??
    (state.historySearch
      ? `reverse-i-search: ${state.historySearch.query}▏${state.historySearch.match ? '' : ' · no matches'}`
      : undefined);
  if (searchStatus)
    bottom.push(p.dim + pad(truncate(searchStatus, width), width) + p.reset);
  // No meters before a session is connected.
  if (state.connected !== false)
    bottom.push(
      footerRow(
        {
          usage: state.usage,
          costText: state.costText,
          contextInput: state.contextInput,
          contextEstimated: state.contextEstimated,
          contextWindow: state.contextWindow,
          unreported: state.usageUnreported,
        },
        retry && retry === state.flashLine
          ? ''
          : (!state.showTools && state.flashLine) || state.flash,
        width,
        state.extensionStatus,
        true,
      ),
    );
  bottom.push(...strip);
  for (const session of (state.otherSessions ?? []).slice(0, 3))
    bottom.push(
      p.dim +
        pad(
          truncate(
            ` ${statusLight(session.waiting ? 'wait' : 'running')} ${session.id.slice(-8)} · ${terminalText(session.title)} · ${session.waiting ? 'waiting for you' : 'running'}`,
            width,
          ),
          width,
        ) +
        p.reset,
    );
  if ((state.otherSessions?.length ?? 0) > 3)
    bottom.push(
      p.faint +
        pad(
          ` … +${state.otherSessions!.length - 3} sessions · /resume`,
          width,
        ) +
        p.reset,
    );
  let transcript: string[];
  const prompts: PromptRow[] = [];
  const taskLinks = new Map<number, string>();
  // The workflow run whose page is open, unless another page is.
  const run =
    state.workflowPage &&
    !state.agentDetail &&
    !state.jobDetail &&
    !state.terminalDetail
      ? state.workflowRuns?.find((one) => one.id === state.workflowPage!.run)
      : undefined;
  // A subagent's page: its band stays under the header, its record scrolls under the band.
  let band: DetailBand | undefined;
  if (state.agentDetail) {
    const agent = state.agentDetail;
    const all = state.subagents ?? [];
    band = detailBand(agent, {
      index:
        Math.max(
          0,
          all.findIndex((other) => other.id === agent.id),
        ) + 1,
      total: Math.max(1, all.length),
      width,
      hover: state.hoverButton,
    });
    // What its task call returned, unless the task went on in the background.
    let result: string | undefined;
    for (const [id, found] of taskAgents(state.messages, all))
      if (found.id === agent.id)
        result = state.messages.find(
          (message) =>
            message.role === 'tool' &&
            message.tool_call_id === id &&
            !backgroundJob(message),
        )?.content;
    transcript = detailRows(agent, {
      width: laidWidth,
      expanded: Boolean(state.thinkingExpanded),
      thinkingSeconds: state.thinkingSeconds,
      result,
    });
  } else if (run || state.jobDetail || state.terminalDetail) {
    // A full-screen page supplies its own rows. Do not lay out the parent's
    // transcript or populate links and prompts that the page would obscure.
    transcript = [];
  } else transcript = transcriptRows(state, laidWidth, prompts, taskLinks);
  // A job's page: its band stays under the header, its output scrolls under it.
  let bandRows = band?.rows ?? [];
  if (state.jobDetail) {
    const job = state.jobDetail;
    let output = '';
    try {
      const jobText = state.jobText;
      const byteLookahead = jobText ? secretByteLookaheadOf(jobText) : 0;
      const extra = jobText
        ? byteLookahead === undefined
          ? Infinity
          : Math.max(SECRET_BOUNDARY_LOOKAHEAD, byteLookahead)
        : 0;
      const text = plainJobOutput(
        outputTail(
          job.outputPath,
          PAGE_BYTES + extra,
          Math.max(20, height * 2),
        ),
      );
      output = shownEnd(
        text,
        PAGE_BYTES,
        jobText
          ? withSecretLookahead(
              (value: string) =>
                jobText(
                  value,
                  job.sessionId,
                  undefined,
                  undefined,
                  undefined,
                  job.origin?.secretNames,
                ),
              () => secretLookahead(jobText),
              () => secretByteLookaheadOf(jobText),
            )
          : identityShown,
      );
    } catch {
      output = 'Output is unavailable.';
    }
    bandRows = jobBand(job, width);
    transcript = output
      .split('\n')
      .flatMap((line) => printedRows(line, width))
      .map((row) => p.dim + row + p.reset);
  }
  // A device's page: its band under the header, and under that the emulated screen as
  // the device drew it — colours and cursor and all. A bounded tail of lines, as the
  // job page reads a bounded tail of its file; the page's own keys scroll it. Its rows are
  // drawn once it is known which are in view: find alone needs them all.
  let deviceRows: ((from: number, end: number) => string[]) | undefined;
  if (state.terminalDetail) {
    const session = state.terminalDetail;
    bandRows = terminalBand(session, width, state.terminalAttached === true);
    const gone = ['The device screen is gone.'];
    try {
      const lines = terminalScreenLines(session);
      const shown = Math.min(lines, Math.max(20, height * 3));
      const draw = (from: number, end: number): string[] => {
        try {
          return terminalScreenRows(session, {
            width,
            rows: end - from,
            from: lines - shown + from,
            cursor: state.terminalAttached === true,
          });
        } catch {
          return gone;
        }
      };
      if (state.find) transcript = draw(0, shown);
      else {
        transcript = new Array<string>(shown).fill('');
        deviceRows = draw;
      }
    } catch {
      transcript = gone;
    }
  }
  // A workflow run's page: its band under the header, and under it the two columns, drawn
  // for the rows there are. What it settled (a phase and an agent that exist, a list and a
  // record where they can be) is the state the next key starts from.
  let workflow: WorkflowPage | undefined;
  if (run && state.workflowPage) {
    workflow = workflowPage(run, state.workflowPage, {
      width,
      height: Math.max(1, height - bottom.length - 2 - 2),
      subagents: state.subagents ?? [],
      ...(state.workflowHover ? { hover: state.workflowHover } : {}),
      ...(state.workflowCommand
        ? { commandActivity: state.workflowCommand }
        : {}),
      showTools: state.showTools,
      expanded: Boolean(state.thinkingExpanded),
      ...(state.thinkingSeconds
        ? { thinkingSeconds: state.thinkingSeconds }
        : {}),
    });
    state.workflowPage = workflow.state;
    bandRows = workflow.band;
    transcript = workflow.rows;
  }
  // two header rows (and a page's band) above the transcript
  const asking = Boolean(state.dialog || state.picker);
  const hasPromptLine =
    !asking && prompts.length > 0 && height - bottom.length - 2 > 1;
  const available = Math.max(
    1,
    height - bottom.length - 2 - bandRows.length - Number(hasPromptLine),
  );
  // A device screen is not a file: the device wraps and redraws for the size it has.
  // Tell the app the box this page drew into so it can hand that to the console, as
  // the desktop panel does through circle:terminal-resize.
  state.terminalPage = state.terminalDetail
    ? { cols: width, rows: Math.max(2, available) }
    : undefined;
  state.view = {
    rows: available,
    maxScroll: Math.max(0, transcript.length - available),
  };
  state.find?.updateRows(transcript);
  const anchor = state.promptAnchor;
  const anchored =
    anchor &&
    anchor.scroll === state.scroll &&
    // A card or a list came while the new width was waited for: the place is kept all the same.
    (hasPromptLine || (asking && anchor.width !== laidWidth)) &&
    !state.find?.query
      ? prompts.find((row) => row.id === anchor.id)
      : undefined;
  const top = anchored && Math.max(0, anchored.start + anchor!.offset);
  // A card hides the first rows of the view it came over. The scroll counts from the last one,
  // so that the whole view is back when the card goes.
  if (top !== undefined && asking)
    state.scroll = Math.max(
      1,
      transcript.length - top - (anchor!.rows ?? available),
    );
  const end =
    top !== undefined && !asking
      ? top + available
      : state.find?.row !== undefined
        ? Math.min(
            transcript.length,
            state.find.row + Math.max(1, Math.floor((available * 2) / 3)),
          )
        : Math.max(available, transcript.length - state.scroll);
  if (state.find?.query)
    transcript = transcript.map((row, index) =>
      index === state.find!.row
        ? highlightMatches(row, state.find!.query)
        : row,
    );
  const first = Math.min(transcript.length, Math.max(0, end - available));
  if (anchored && !asking)
    state.scroll = Math.max(1, transcript.length - first - available);
  const reading = prompts.findLast((row) => row.start <= first) ?? prompts[0];
  if (
    state.scroll > 0 &&
    (anchored || state.scroll <= state.view.maxScroll) &&
    reading &&
    hasPromptLine &&
    !state.find?.query
  ) {
    state.promptAnchor = {
      id: reading.id,
      offset: first - reading.start,
      scroll: state.scroll,
      rows: available,
      width: laidWidth,
    };
  } else if (!asking || laidWidth === width) state.promptAnchor = undefined;
  // While the welcome is on screen it says who and where; the header hands off to it.
  state.welcomeAway =
    state.agentDetail || state.jobDetail || state.terminalDetail || workflow
      ? Infinity
      : first - state.welcome.length;
  const rows = headerRows(
    {
      version: state.version,
      model: state.model,
      depth: state.thinkingDepth,
      workspace: state.workspace,
      branch: state.branch,
      gate: state.gate,
      welcomeInView: state.welcomeAway < 0,
    },
    width,
  );
  rows.push(...bandRows);
  state.promptLink = undefined;
  if (hasPromptLine) {
    const link =
      state.scroll === 0 && !state.find?.query
        ? prompts.at(-1)!
        : (prompts.findLast((row) => row.start < first) ?? prompts[0]!);
    state.promptLink = { id: link.id, row: rows.length, start: link.start };
    rows.push(
      p.faint +
        pad(
          truncate(' › ' + terminalText(link.text).replace(/\s+/g, ' '), width),
          width,
        ) +
        p.reset,
    );
  }
  const headerHeight = rows.length;
  const inView = deviceRows
    ? deviceRows(first, Math.min(end, transcript.length))
    : transcript.slice(first, end);
  for (const row of inView)
    rows.push(laidWidth > width ? truncateStyled(row, width, false) : row);
  while (rows.length < height - bottom.length) rows.push('');
  rows.push(...bottom);
  state.viewport = {
    top: headerHeight - Math.max(0, rows.length - height),
    height: available,
    first,
    total: transcript.length,
  };
  state.taskLinks = new Map();
  for (const [row, id] of taskLinks)
    if (row >= first && row < end)
      state.taskLinks.set(state.viewport.top + row - first, id);
  state.workflowView = workflow && {
    page: workflow,
    bandRow: headerHeight - bandRows.length - Math.max(0, rows.length - height),
    top: headerHeight - Math.max(0, rows.length - height),
  };
  // A workflow or an agent in the strip opens its own record.
  state.stripJobs = stripJobs.shown.some((job) => job.workflow || job.agent)
    ? {
        row: Math.min(rows.length, height) - strip.length + stripJobs.at,
        jobs: stripJobs.shown.map((job) => job.id),
        runs: stripJobs.shown.map((job) => job.workflow?.run),
        agents: stripJobs.shown.map((job) =>
          job.kind === 'agent' &&
          state.subagents?.some((agent) => agent.id === job.agent)
            ? job.agent
            : undefined,
        ),
      }
    : undefined;
  state.pageButtons = band && {
    row: headerHeight - band.rows.length - Math.max(0, rows.length - height),
    spans: band.spans,
  };
  // The strip is the screen's last rows: its header, then a row per subagent shown.
  state.stripAgents = stripIds.length
    ? {
        row: Math.min(rows.length, height) - strip.length + 1,
        ids: stripIds,
        rows: strip.length,
        scrollable: stripScrollable,
      }
    : undefined;
  // A row never runs past the edge: on a very narrow screen even a status row is cut.
  if (cursor && cursorInBottom) {
    const index =
      rows.length -
      bottom.length +
      cursorInBottom.index -
      Math.max(0, rows.length - height);
    if (index >= 0 && index < Math.min(rows.length, height))
      cursor.value = { row: index + 1, col: cursorInBottom.col };
  }
  return rows
    .slice(-height)
    .map((row) => pad(truncateStyled(row, width), width));
}

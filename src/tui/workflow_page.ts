// A workflow run's page: a band (lamp, who this is, its numbers, text buttons) and under it two
// columns. With the run's phases in view, the phases are on the left and the agents of the phase
// in focus on the right, both lists on the panel background. With a phase's agents in view, they
// are the list on the left and the record of the agent in focus is on the right, drawn as a
// subagent's own page draws it. Rows that answer a click are handed back with what they do; a
// row in focus or under the mouse sits on `sel_bg`. Colours come from the palette at every paint.
import { lampSgr, palette, sgrJoin, type LampState } from '../ink/theme.js';
import { stringWidth, truncate, wrap } from '../ink/string_width.js';
import {
  workflowPhases,
  workflowProgress,
  type WorkflowAgentView,
  type WorkflowPhaseStand,
  type WorkflowRunView,
} from '../workflows.js';
import { stepName } from '../workflow_step.js';
import { agentSteps, detailRows } from './agent_rows.js';
import type { WorkflowCommandActivity } from '../workflow_command.js';
import { formatElapsed, formatTokens } from './status_rows.js';
import { agentActivity, agentTitle, workflowBar } from './strip_rows.js';
import type { SubagentView } from './subagents.js';
import { messageColour, tintedRow } from './tool_rows.js';

export type WorkflowFilter = 'all' | 'active' | 'failed';
export const WORKFLOW_FILTERS: WorkflowFilter[] = ['all', 'active', 'failed'];
export type WorkflowButton =
  'filter' | 'stop' | 'phases' | 'prev' | 'next' | 'main';
export type WorkflowAction =
  | { kind: 'phase'; phase: number }
  | { kind: 'agent'; agent: number }
  | { kind: 'button'; button: WorkflowButton };
/** What a run's page shows, kept between paints. */
export interface WorkflowPageState {
  run: string;
  /** The phases with the agents of one, or one phase's agents with the record of one. */
  view: 'phases' | 'agents';
  phase: number;
  /** The agent in focus in the agents view, by its place in the run. */
  agent: number | undefined;
  filter: WorkflowFilter;
  /** What was typed: every word of it is in the agents listed. */
  query: string;
  /** The list's first row where the wheel left it; unset, the list follows the focus. */
  listTop: number | undefined;
  /** Rows the record is scrolled back from its end. */
  recordBack: number;
}
export interface WorkflowHit {
  key: string;
  /** On the band's first row, or the row of the columns under it, from 0. */
  band: boolean;
  row: number;
  from: number;
  to: number;
  action: WorkflowAction;
}
export interface WorkflowPage {
  band: string[];
  rows: string[];
  hits: WorkflowHit[];
  /** The columns the wheel moves something in, and what. */
  wheels: { from: number; to: number; moves: 'list' | 'record' }[];
  /** The agents the list holds, in its order: the arrows, prev and next step through them. */
  order: number[];
  phases: number;
  /** The state as drawn: a phase and an agent that exist, the list and the record where they can be. */
  state: WorkflowPageState;
  /** Rows a page key moves the list or the record by. */
  page: number;
  /** The place in the list of the first agent drawn. */
  listAt: number;
  /** Scroll bounds for a whole burst of wheel reports before the next paint. */
  listLast: number;
  recordLast: number;
  /** Whether the agent in focus can still be stopped. */
  stoppable: boolean;
}
/** What the keys of a run's page move through: how many phases the run has, and the agents its list holds, in order. */
export function workflowListing(
  run: WorkflowRunView,
  state: Pick<WorkflowPageState, 'phase' | 'filter' | 'query'>,
): { phases: number; order: number[] } {
  const phases = workflowPhases(run);
  const phase = phases[Math.max(0, Math.min(state.phase, phases.length - 1))];
  return {
    phases: phases.length,
    order: workflowAgentOrder(phase, state.filter, state.query).map(
      (agent) => agent.index,
    ),
  };
}
export function workflowPageState(run: string): WorkflowPageState {
  return {
    run,
    view: 'phases',
    phase: 0,
    agent: undefined,
    filter: 'all',
    query: '',
    listTop: undefined,
    recordBack: 0,
  };
}

type Segment = [sgr: string, text: string];

const oneLine = (text: string): string =>
  text.split(/\s+/).filter(Boolean).join(' ');
const fit = (text: string, width: number): string =>
  truncate(oneLine(text), Math.max(0, width));
const padTo = (text: string, width: number): string => {
  const shown = fit(text, width);
  return shown + ' '.repeat(Math.max(0, width - stringWidth(shown)));
};
// A name cut in the middle, by the columns it takes: its start and the id at its end both stay.
function middle(text: string, width: number): string {
  if (stringWidth(text) <= width) return text;
  if (width <= 3) return truncate(text, width);
  const chars = Array.from(text);
  let tail = '';
  let tailW = 0;
  for (let at = chars.length - 1; at >= 0; at--) {
    const size = stringWidth(chars[at]!);
    if (tailW + size > Math.floor(width / 2)) break;
    tail = chars[at]! + tail;
    tailW += size;
  }
  let head = '';
  let headW = 0;
  for (const char of chars) {
    const size = stringWidth(char);
    if (headW + size > width - tailW - 1) break;
    head += char;
    headW += size;
  }
  return head + '…' + tail;
}
const nameTo = (text: string, width: number): string => {
  const shown = middle(oneLine(text), Math.max(0, width));
  return shown + ' '.repeat(Math.max(0, width - stringWidth(shown)));
};
const rightTo = (text: string, width: number): string => {
  const shown = fit(text, width);
  return ' '.repeat(Math.max(0, width - stringWidth(shown))) + shown;
};
// Segments cut to the width: the one that crosses the edge is cut there and the rest are dropped.
function clip(segments: Segment[], width: number): Segment[] {
  const out: Segment[] = [];
  let room = width;
  for (const [sgr, text] of segments) {
    if (room <= 0) break;
    const size = stringWidth(text);
    out.push([sgr, size > room ? truncate(text, room) : text]);
    room -= Math.min(size, room);
  }
  return out;
}
const line = (segments: Segment[], bg: string, width: number): string =>
  tintedRow(clip(segments, width), bg, width);

/** An agent's row lamp: yellow while it runs, green done or handed back saved, red failed, unlit before it starts or once stopped. */
export function workflowAgentLamp(agent: WorkflowAgentView): LampState {
  return agent.state === 'running'
    ? 'running'
    : agent.state === 'done' || agent.state === 'cached'
      ? 'ok'
      : agent.state === 'failed'
        ? 'error'
        : 'none';
}
const stateWord = (agent: WorkflowAgentView): string =>
  agent.state === 'queued'
    ? 'waiting'
    : agent.state === 'cached'
      ? 'saved result'
      : agent.state;
function stateColour(
  state: WorkflowAgentView['state'] | WorkflowRunView['status'],
): string {
  const p = palette();
  return state === 'running'
    ? p.yellow
    : state === 'done' || state === 'cached'
      ? p.green
      : state === 'failed'
        ? p.red
        : p.dim;
}
const seconds = (
  started: number | undefined,
  ended: number | undefined,
  now: number,
): number => (started ? Math.max(0, ((ended ?? now) - started) / 1000) : 0);
const agentSeconds = (agent: WorkflowAgentView, now: number): number =>
  seconds(
    agent.started,
    agent.state === 'running' ? undefined : (agent.ended ?? agent.started),
    now,
  );

/** The agents of a phase that share a label, in the order they started: `#2` is the second send of one. */
function sends(
  phase: WorkflowPhaseStand,
): Map<number, { place: number; of: number[] }> {
  const groups = new Map<string, number[]>();
  for (const agent of phase.agents) {
    const group = groups.get(agent.label);
    if (group) group.push(agent.index);
    else groups.set(agent.label, [agent.index]);
  }
  const found = new Map<number, { place: number; of: number[] }>();
  for (const group of groups.values())
    group.forEach((index, place) =>
      found.set(index, { place: place + 1, of: group }),
    );
  return found;
}
function agentName(
  agent: WorkflowAgentView,
  send?: { place: number; of: number[] },
): string {
  return (
    stepName(agent.label, agent.state === 'running') +
    (send && send.of.length > 1 ? ' #' + send.place : '') +
    (agent.attempt > 1 ? ' (retry ' + (agent.attempt - 1) + ')' : '')
  );
}
const ORDER: Record<WorkflowAgentView['state'], number> = {
  running: 0,
  failed: 1,
  queued: 2,
  stopped: 3,
  done: 4,
  cached: 4,
};
/** A phase's agents as its list holds them: those running first, then failed, waiting, stopped and done, the latest first among the ended; the filter and the search leave some out. */
export function workflowAgentOrder(
  phase: WorkflowPhaseStand | undefined,
  filter: WorkflowFilter,
  query: string,
): WorkflowAgentView[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (phase?.agents ?? [])
    .filter(
      (agent) =>
        (filter === 'all' ||
          (filter === 'active'
            ? agent.state === 'running' || agent.state === 'queued'
            : agent.state === 'failed' || agent.state === 'stopped')) &&
        words.every((word) =>
          (
            agent.label +
            ' ' +
            (agent.commandPreview ?? '') +
            ' ' +
            (agent.result ?? '') +
            ' ' +
            (agent.error ?? '')
          )
            .toLowerCase()
            .includes(word),
        ),
    )
    .sort(
      (one, other) =>
        ORDER[one.state] - ORDER[other.state] ||
        (one.state === 'running' || one.state === 'queued'
          ? (one.started ?? 0) - (other.started ?? 0) || one.index - other.index
          : (other.ended ?? 0) - (one.ended ?? 0) || other.index - one.index),
    );
}

// One list on the panel: with more rows than fit, the first row says how many are above and
// the last how many are folded below.
function listRows<T>(
  items: T[],
  top: number,
  height: number,
  width: number,
  draw: (item: T, row: number, index: number) => string,
  empty: string,
): { rows: string[]; top: number; shown: number; first: number } {
  const p = palette();
  const blank = (text = ''): string =>
    line([[p.faint, text]], p.panel_bg, width);
  if (!items.length) {
    const rows = [blank('   ' + empty)];
    while (rows.length < height) rows.push(blank());
    return { rows, top: 0, shown: 0, first: 0 };
  }
  const folds = items.length > height;
  const shown = Math.max(1, folds ? height - 2 : height);
  const from = Math.max(0, Math.min(top, items.length - shown));
  const first = folds ? 1 : 0;
  const rows: string[] = [];
  if (folds) rows.push(blank(from > 0 ? '   ↑ ' + from + ' more above' : ''));
  items
    .slice(from, from + shown)
    .forEach((item, index) =>
      rows.push(draw(item, first + index, from + index)),
    );
  while (rows.length < first + shown) rows.push(blank());
  if (folds) {
    const below = items.length - from - shown;
    rows.push(blank(below > 0 ? '   … +' + below + ' more' : ''));
  }
  while (rows.length < height) rows.push(blank());
  return { rows: rows.slice(0, height), top: from, shown, first };
}

// The band's first row: the lamp in marker column 1, who this is, and the text buttons at the
// right. On a narrow screen the identity drops segments from its end; the buttons stay.
function bandRow(
  lamp: LampState,
  identity: Segment[],
  buttons: [WorkflowButton, string][],
  width: number,
  hover: string | undefined,
  now: number,
): { row: string; hits: WorkflowHit[] } {
  const p = palette();
  const inner = Math.max(20, width);
  const labels = buttons.map(([, text]) => ' ' + text + ' ');
  const buttonsWidth =
    labels.reduce((sum, label) => sum + stringWidth(label), 0) +
    Math.max(0, labels.length - 1) * 2 +
    1;
  const lead = 3;
  const used = (count: number): number =>
    identity
      .slice(0, count)
      .reduce((sum, [, text]) => sum + stringWidth(text), 0);
  let keep = identity.length;
  while (keep > 1 && lead + used(keep) + 1 + buttonsWidth > inner) keep--;
  const shown = identity.slice(0, keep);
  const room = inner - lead - 1 - buttonsWidth;
  if (keep === 1 && shown[0] && stringWidth(shown[0][1]) > room)
    shown[0] = [shown[0][0], truncate(shown[0][1], Math.max(1, room))];
  const left = shown.reduce((sum, [, text]) => sum + stringWidth(text), 0);
  const showButtons = lead + left + 1 + buttonsWidth <= inner;
  const gap = Math.max(
    1,
    inner - lead - left - (showButtons ? buttonsWidth : 0),
  );
  const segments: Segment[] = [
    [p.dim, ' '],
    [lampSgr(lamp, now), lamp === 'none' ? ' ' : '●'],
    [p.dim, ' '],
    ...shown,
    [p.dim, ' '.repeat(gap)],
  ];
  const hits: WorkflowHit[] = [];
  if (showButtons) {
    let cursor = lead + left + gap;
    buttons.forEach(([button], index) => {
      const key = 'button:' + button;
      const label = labels[index]!;
      segments.push([hover === key ? sgrJoin(p.sel_bg, p.em) : p.text, label]);
      hits.push({
        key,
        band: true,
        row: 0,
        from: cursor,
        to: cursor + stringWidth(label),
        action: { kind: 'button', button },
      });
      cursor += stringWidth(label);
      if (index < buttons.length - 1) {
        segments.push([p.dim, '  ']);
        cursor += 2;
      }
    });
    segments.push([p.dim, ' ']);
  }
  return { row: tintedRow(segments, p.panel_bg, inner), hits };
}

export function workflowPage(
  run: WorkflowRunView,
  state: WorkflowPageState,
  options: {
    width: number;
    height: number;
    subagents?: SubagentView[];
    commandActivity?: (
      run: WorkflowRunView,
      index: number,
    ) => WorkflowCommandActivity | undefined;
    /** The key of the row or button under the mouse. */
    hover?: string;
    expanded?: boolean;
    showTools?: boolean;
    thinkingSeconds?: Record<string, number>;
    now?: number;
  },
): WorkflowPage {
  const p = palette();
  const now = options.now ?? Date.now();
  const width = Math.max(20, options.width);
  const height = Math.max(2, options.height);
  const phases = workflowPhases(run);
  const phaseIndex = Math.max(0, Math.min(state.phase, phases.length - 1));
  const phase = phases[phaseIndex];
  const list = workflowAgentOrder(phase, state.filter, state.query);
  const order = list.map((agent) => agent.index);
  const agentsView = state.view === 'agents';
  const focus = agentsView
    ? (list.find((agent) => agent.index === state.agent) ?? list[0])
    : undefined;
  const subagents = new Map(
    (options.subagents ?? []).map((agent) => [agent.id, agent]),
  );
  const sub = (
    agent: WorkflowAgentView | undefined,
  ): SubagentView | undefined =>
    agent?.session ? subagents.get(agent.session) : undefined;
  const send = phase
    ? sends(phase)
    : new Map<number, { place: number; of: number[] }>();
  const hits: WorkflowHit[] = [];
  const lit = (key: string, focused = false): boolean =>
    focused || options.hover === key;

  // The band: the run, or the agent whose record is open.
  const progress = workflowProgress(run, phases);
  const tokens = run.agents.reduce((sum, agent) => sum + agent.tokens, 0);
  const runName = (run.job ? run.job + ' ' : '') + 'workflow ' + run.name;
  const filterButton: [WorkflowButton, string] = [
    'filter',
    'show ' + state.filter,
  ];
  let band: { row: string; hits: WorkflowHit[] };
  let stoppable = false;
  if (focus) {
    const record = sub(focus);
    const calls = record
      ? agentSteps(record).filter((step) => step.kind === 'tool').length
      : 0;
    stoppable = focus.state === 'running' || focus.state === 'queued';
    band = bandRow(
      workflowAgentLamp(focus),
      [
        [p.em, agentName(focus, send.get(focus.index))],
        [
          p.dim,
          ' (' + (order.indexOf(focus.index) + 1) + ' of ' + order.length + ')',
        ],
        [stateColour(focus.state), ' · ' + stateWord(focus)],
        ...(record ? ([[p.dim, ' · ' + calls + ' calls']] as Segment[]) : []),
        ...(focus.command
          ? []
          : ([[p.dim, ' · ↑' + formatTokens(focus.tokens)]] as Segment[])),
        ...(focus.started
          ? ([
              [p.dim, ' · ' + formatElapsed(agentSeconds(focus, now))],
            ] as Segment[])
          : []),
      ],
      [
        ['phases', 'phases'],
        ['prev', 'prev'],
        ['next', 'next'],
        filterButton,
        ...(stoppable
          ? ([['stop', 'stop']] as [WorkflowButton, string][])
          : []),
        ['main', 'main'],
      ],
      width,
      options.hover,
      now,
    );
  } else {
    const bar = workflowBar(progress.done, progress.total);
    stoppable = run.status === 'running';
    band = bandRow(
      run.status === 'running'
        ? 'running'
        : run.status === 'done'
          ? 'ok'
          : run.status === 'failed'
            ? 'error'
            : 'none',
      [
        [p.em, runName],
        [p.text, '  ' + bar.filled],
        [p.faint, bar.rest],
        [p.text, ' ' + progress.done + '/' + progress.total],
        [stateColour(run.status), ' · ' + run.status],
        [p.dim, ' · ↑' + formatTokens(tokens)],
        [
          p.dim,
          ' · ' +
            formatElapsed(
              seconds(
                run.started,
                run.status === 'running'
                  ? undefined
                  : (run.ended ?? run.started),
                now,
              ),
            ),
        ],
      ],
      [
        filterButton,
        ...(stoppable
          ? ([['stop', 'stop']] as [WorkflowButton, string][])
          : []),
        ['main', 'main'],
      ],
      width,
      options.hover,
      now,
    );
  }
  hits.push(...band.hits);
  // The band's second row: what the run last logged, or why it failed, or what it is for.
  const brief = !options.showTools && run.logLine;
  const said =
    brief ||
    (run.error
      ? '✖ ' + run.error
      : (run.logText ?? run.logs.at(-1) ?? run.description));
  const ink = brief ? messageColour(brief) : run.error ? p.red : p.faint;
  const bandRows = [
    band.row,
    line([[ink, '   ' + oneLine(said)]], p.panel_bg, width),
  ];

  // Two columns with two blank columns between them.
  const gap = 2;
  const leftW = Math.max(
    12,
    Math.min(
      agentsView ? 40 : 30,
      Math.floor(width * (agentsView ? 0.34 : 0.3)),
    ),
  );
  const rightX = leftW + gap;
  const rightW = Math.max(8, width - rightX);
  const body = Math.max(1, height - 1);
  const title = (segments: Segment[], bg: string, size: number): string =>
    line([[p.faint, '   '], ...segments], bg, size);
  const searching: Segment[] = state.query
    ? [[p.dim, 'search: ' + state.query + ' ']]
    : [];
  // A title with something at its right end, which gives way first.
  const titled = (
    segments: Segment[],
    right: Segment[],
    bg: string,
    size: number,
  ): string => {
    const used =
      3 + segments.reduce((sum, [, text]) => sum + stringWidth(text), 0);
    const rightSize = right.reduce(
      (sum, [, text]) => sum + stringWidth(text),
      0,
    );
    return used + 2 + rightSize > size
      ? title(segments, bg, size)
      : title(
          [
            ...segments,
            [p.faint, ' '.repeat(size - used - rightSize)],
            ...right,
          ],
          bg,
          size,
        );
  };
  const phaseWords = (stand: WorkflowPhaseStand): Segment[] => [
    [
      p.dim,
      (stand.title || 'agents') +
        ' · ' +
        stand.agents.length +
        (stand.total > stand.agents.length ? ' of ' + stand.total : '') +
        (stand.agents.length && stand.agents.every((agent) => agent.command)
          ? stand.total === 1
            ? ' command'
            : ' commands'
          : stand.agents.some((agent) => agent.command)
            ? ' tasks'
            : stand.total === 1
              ? ' agent'
              : ' agents'),
    ],
    [
      p.dim,
      (stand.running ? ' · ' + stand.running + ' running' : '') +
        (stand.waiting ? ' · ' + stand.waiting + ' waiting' : ''),
    ],
    ...(stand.failed
      ? ([[p.red, ' · ' + stand.failed + ' failed']] as Segment[])
      : []),
  ];
  const empty = phase?.agents.length ? 'Nothing to show' : 'No agents yet';
  let left: string[];
  let right: string[];
  let listTop: number | undefined = state.listTop;
  let recordBack = 0;
  let listAt = 0,
    listLast = 0,
    recordLast = 0;
  const wheels: WorkflowPage['wheels'] = [];

  // An agent as a row of the phase's list, in the strip's shape: lamp, name, what it is on, and
  // at the right its time and tokens. What it is on gives way first, then the word tokens, then the name.
  const names = list.map((agent) => agentName(agent, send.get(agent.index)));
  const agentRows = (
    size: number,
    x: number,
    offset: number,
  ): ReturnType<typeof listRows<WorkflowAgentView>> => {
    let metas = list.map((agent) =>
      agent.started
        ? formatElapsed(agentSeconds(agent, now)) +
          (agent.command ? '' : ' · ' + formatTokens(agent.tokens) + ' tokens')
        : '',
    );
    // the name column is as wide as the longest name in the list, and gives way last
    let nameW = Math.max(1, ...names.map((name) => stringWidth(name)));
    let metaW = Math.max(0, ...metas.map((meta) => stringWidth(meta)));
    const room = (): number => size - 3 - nameW - 2 - metaW - 2 - 1;
    if (room() < 8) {
      metas = metas.map((meta) => meta.replace(' tokens', ''));
      metaW = Math.max(0, ...metas.map((meta) => stringWidth(meta)));
    }
    if (room() < 8)
      nameW = Math.max(8, Math.min(nameW, size - 3 - 2 - metaW - 2 - 1 - 8));
    const doingW = Math.max(0, room());
    nameW = Math.max(1, Math.min(nameW, size - 3 - 2 - doingW - 2 - metaW - 1));
    return listRows(
      list,
      listTop ?? 0,
      body,
      size,
      (agent, row, at) => {
        const key = 'agent:' + agent.index;
        const on = lit(key);
        hits.push({
          key,
          band: false,
          row: offset + row,
          from: x,
          to: x + size,
          action: { kind: 'agent', agent: agent.index },
        });
        const record = sub(agent);
        // The default label of a short task already is its title.
        const topic = record && agentTitle(record);
        const doing: Segment =
          agent.state === 'failed'
            ? [p.red, agent.error ?? 'failed']
            : agent.state === 'running'
              ? [
                  on ? p.em : p.text,
                  record
                    ? topic === agent.label && record.state !== 'waiting'
                      ? stateWord(agent)
                      : agentActivity(record)
                    : agent.commandPreview
                      ? middle(agent.commandPreview, doingW)
                      : '—',
                ]
              : [
                  on ? p.text : p.dim,
                  agent.state === 'done'
                    ? topic && topic !== agent.label
                      ? topic
                      : (agent.result ?? '')
                    : stateWord(agent) +
                      (agent.state === 'cached' && agent.result
                        ? ' · ' + agent.result
                        : ''),
                ];
        return line(
          [
            ['', ' '],
            [
              lampSgr(workflowAgentLamp(agent), now),
              workflowAgentLamp(agent) === 'none' ? ' ' : '●',
            ],
            [on ? p.em : p.text, ' ' + nameTo(names[at]!, nameW) + '  '],
            [doing[0], padTo(doing[1], doingW)],
            ['', '  '],
            [on ? p.text : p.dim, rightTo(metas[at]!, metaW)],
            ['', ' '],
          ],
          on ? p.sel_bg : p.panel_bg,
          size,
        );
      },
      empty,
    );
  };

  if (!agentsView) {
    // The phases, and the agents of the one in focus.
    const drawn = listRows(
      phases,
      0,
      body,
      leftW,
      (stand, row, index) => {
        const key = 'phase:' + index;
        const focused = index === phaseIndex;
        const on = lit(key, focused);
        hits.push({
          key,
          band: false,
          row: 1 + row,
          from: 0,
          to: leftW,
          action: { kind: 'phase', phase: index },
        });
        const lamp: LampState =
          stand.running || stand.waiting
            ? 'running'
            : stand.agents.length && stand.done + stand.failed >= stand.total
              ? stand.failed
                ? 'error'
                : 'ok'
              : 'none';
        const found = workflowAgentOrder(
          stand,
          state.filter,
          state.query,
        ).length;
        const count = state.query
          ? found + ' found'
          : stand.total
            ? stand.done + '/' + stand.total
            : '';
        // The count stays whole; on a narrow list the failures give way before the title is cut.
        const name = stand.title || 'agents';
        let failed =
          !state.query && stand.failed ? ' · ' + stand.failed + ' failed' : '';
        if (
          leftW - 5 - stringWidth(count) - stringWidth(failed) - 2 <
          stringWidth(name)
        )
          failed = '';
        const rightSize = stringWidth(count) + stringWidth(failed) + 1;
        return line(
          [
            ['', ' '],
            [on ? p.em : p.text, focused ? '>' : ' '],
            ['', ' '],
            [lampSgr(lamp, now), lamp === 'none' ? ' ' : '●'],
            [
              on ? p.em : stand.agents.length ? p.text : p.dim,
              ' ' + padTo(name, Math.max(1, leftW - 5 - rightSize - 1)) + ' ',
            ],
            [on ? p.text : p.dim, count],
            [p.red, failed],
            ['', ' '],
          ],
          on ? p.sel_bg : p.panel_bg,
          leftW,
        );
      },
      'No phases yet',
    );
    const agents = agentRows(rightW, rightX, 1);
    listTop = agents.top;
    listAt = agents.top;
    listLast = Math.max(0, list.length - agents.shown);
    left = [title([[p.faint, 'phases']], p.panel_bg, leftW), ...drawn.rows];
    right = [
      titled(
        phase ? phaseWords(phase) : [],
        state.query ? searching : [[p.faint, 'type to search ']],
        p.panel_bg,
        rightW,
      ),
      ...agents.rows,
    ];
    wheels.push({ from: rightX, to: width, moves: 'list' });
  } else {
    // One phase's agents, and the record of the one in focus.
    const at = focus ? list.indexOf(focus) : 0;
    const folds = list.length > body;
    const shown = Math.max(1, folds ? body - 2 : body);
    const drawn = listRows(
      list,
      state.listTop ?? at - Math.floor(shown / 2),
      body,
      leftW,
      (agent, row, index) => {
        const key = 'agent:' + agent.index;
        const focused = agent.index === focus?.index;
        const on = lit(key, focused);
        hits.push({
          key,
          band: false,
          row: 1 + row,
          from: 0,
          to: leftW,
          action: { kind: 'agent', agent: agent.index },
        });
        const meta = agent.started
          ? formatElapsed(agentSeconds(agent, now))
          : stateWord(agent);
        const metaW = stringWidth(meta) + 1;
        return line(
          [
            ['', ' '],
            [on ? p.em : p.text, focused ? '>' : ' '],
            ['', ' '],
            [
              lampSgr(workflowAgentLamp(agent), now),
              workflowAgentLamp(agent) === 'none' ? ' ' : '●',
            ],
            [
              on ? p.em : p.text,
              ' ' +
                nameTo(names[index]!, Math.max(1, leftW - 5 - metaW - 1)) +
                ' ',
            ],
            [on ? p.text : p.dim, meta],
            ['', ' '],
          ],
          on ? p.sel_bg : p.panel_bg,
          leftW,
        );
      },
      empty,
    );
    if (state.listTop !== undefined) listTop = drawn.top;
    listAt = drawn.top;
    listLast = Math.max(0, list.length - drawn.shown);
    left = [
      titled(
        phase ? phaseWords(phase).slice(0, 1) : [],
        state.query ? searching : [],
        p.panel_bg,
        leftW,
      ),
      ...drawn.rows,
    ];
    // The record: its other sends, then what its own page shows, then the error that ended it.
    const record: { row: string; action?: WorkflowAction; key?: string }[] = [];
    const subagent = sub(focus);
    if (focus) {
      for (const index of send.get(focus.index)?.of ?? []) {
        if (index === focus.index) continue;
        const other = run.agents[index];
        if (!other) continue;
        const key = 'send:' + index;
        const on = lit(key);
        record.push({
          key,
          action: { kind: 'agent', agent: index },
          row: line(
            [
              [on ? p.text : p.dim, ' also sent as '],
              [on ? p.em : p.text, agentName(other, send.get(index))],
              [stateColour(other.state), ' · ' + stateWord(other)],
            ],
            on ? p.sel_bg : '',
            rightW,
          ),
        });
      }
      if (focus.endings.length)
        record.push({
          row:
            ' ' +
            p.dim +
            fit(
              'attempt ' +
                focus.attempt +
                ' · earlier: ' +
                focus.endings.join(', '),
              rightW - 2,
            ) +
            p.reset,
        });
      if (record.length) record.push({ row: '' });
      if (focus.command && focus.commandPreview) {
        const live =
          focus.state === 'running' && run.status === 'running'
            ? options.commandActivity?.(run, focus.index)
            : undefined;
        const columns = Math.max(8, rightW - 2);
        const invocation = live?.line ?? focus.commandPreview;
        const info = [stateWord(focus)];
        if (live?.pid !== undefined) info.push('pid ' + live.pid);
        if (focus.commandTimeout !== undefined)
          info.push('timeout ' + formatElapsed(focus.commandTimeout));
        if (live?.bytes !== undefined) info.push(live.bytes + ' bytes');
        for (const part of wrap('$ ' + invocation, columns))
          record.push({ row: ' ' + p.em + part + p.reset });
        for (const part of wrap(info.join(' · '), columns))
          record.push({ row: ' ' + p.dim + part + p.reset });
        if (live?.output) {
          const lines = live.output
            .split('\n')
            .slice(-Math.max(1, body - record.length - 1));
          record.push({ row: '' });
          for (const output of lines)
            record.push({
              row: ' ' + p.text + truncate(output, columns) + p.reset,
            });
        }
        if (focus.result)
          for (const text of wrap(focus.result, columns))
            record.push({ row: ' ' + text });
      } else if (subagent)
        for (const row of detailRows(subagent, {
          width: rightW,
          expanded: Boolean(options.expanded),
          now,
          ...(options.thinkingSeconds
            ? { thinkingSeconds: options.thinkingSeconds }
            : {}),
        }))
          record.push({ row });
      else {
        record.push({
          row:
            ' ' +
            p.dim +
            (focus.state === 'queued'
              ? 'waiting for a free place'
              : focus.session
                ? 'its conversation is not here'
                : stateWord(focus)) +
            p.reset,
        });
        if (focus.result)
          for (const text of wrap(focus.result, Math.max(8, rightW - 2)))
            record.push({ row: ' ' + text });
      }
      if (focus.error && focus.state === 'failed') {
        record.push({ row: '' });
        for (const text of wrap('✖ ' + focus.error, Math.max(8, rightW - 2)))
          record.push({ row: ' ' + p.red + text + p.reset });
      }
    }
    const most = Math.max(0, record.length - body);
    recordLast = most;
    recordBack = Math.max(0, Math.min(state.recordBack, most));
    const first = Math.max(0, record.length - body - recordBack);
    const window = record.slice(first, first + body);
    window.forEach((entry, row) => {
      if (entry.action && entry.key)
        hits.push({
          key: entry.key,
          band: false,
          row: 1 + row,
          from: rightX,
          to: width,
          action: entry.action,
        });
    });
    const model = subagent?.messages.findLast(
      (message) => message.request_model,
    )?.request_model;
    right = [
      ' ' +
        p.faint +
        fit(
          focus?.commandPreview
            ? 'command'
            : [subagent?.name, model].filter(Boolean).join(' · '),
          rightW - 1,
        ) +
        p.reset,
      ...window.map((entry) => entry.row),
    ];
    wheels.push(
      { from: 0, to: leftW, moves: 'list' },
      { from: rightX, to: width, moves: 'record' },
    );
  }
  const rows: string[] = [];
  for (let index = 0; index < height; index++) {
    const row = right[index] ?? '';
    const pad = focus?.commandPreview
      ? Math.max(0, rightW - stringWidth(row))
      : 0;
    rows.push(
      (left[index] ?? line([], p.panel_bg, leftW)) +
        ' '.repeat(gap) +
        row +
        ' '.repeat(pad),
    );
  }
  return {
    band: bandRows,
    rows,
    hits,
    wheels,
    order,
    phases: phases.length,
    state: {
      ...state,
      phase: phaseIndex,
      agent: focus ? focus.index : state.agent,
      listTop,
      recordBack,
    },
    page: body,
    listAt,
    listLast,
    recordLast,
    stoppable,
  };
}

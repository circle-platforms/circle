// Transcript rows for tool calls and thinking, in the single tool-row form: every call is
// one row `{lamp} {Short}({summary})` with its result on `⎿` lines right under it, the row
// and its lines on the tool's type tint (read blue, write green, agent cyan, question
// magenta). A failure the model can fix itself gets no lamp and a muted strikethrough.
// Thinking is one folded row, `∴ Thought 6.3s · title  ctrl+t`, on the terminal
// background: italic blue from the terminal's own slot, faint body text. No type tint.
import { lampSgr, palette, sgrJoin, type LampState } from '../ink/theme.js';
import {
  pad,
  stringWidth,
  stripAnsi,
  truncate,
  wrap,
} from '../ink/string_width.js';
import {
  markdownRows,
  terminalText,
} from '../ink/components/markdown_renderer.js';
import type { Message, ToolCall } from '../types.js';
import { toolArgSummary, toolShortName } from './display_lexicon.js';
import { knowledgeResultLines } from './knowledge_view.js';
import { formatBusyElapsed } from './status_rows.js';
import { plainJobOutput } from '../jobs.js';

export const PREVIEW_LINES = 6;
const COLLAPSED_WRAP_ROWS = 3;
const WAIT_SUFFIX = '  waiting for you';
// Shown by the plan box, never as a tool row.
export const HIDDEN_TOOLS = new Set(['write_todos']);
const READ_TOOLS = new Set([
  'knowledge_search',
  'knowledge_read',
  'read_file',
  'ls',
  'glob',
  'grep',
  'lsp',
  'skill',
  'webfetch',
  'websearch',
]);
const WRITE_TOOLS = new Set([
  'knowledge_write',
  'knowledge_share',
  'memory_write',
  'write_file',
  'edit_file',
  'apply_patch',
  'delete',
  'execute',
]);

// The type tint for a tool's row and its `⎿` lines; '' for none.
export function toolTint(name: string): string {
  const p = palette();
  if (READ_TOOLS.has(name)) return p.read_bg;
  if (WRITE_TOOLS.has(name)) return p.write_bg;
  if (name === 'task' || name === 'workflow') return p.agent_bg;
  if (name === 'question') return p.think_bg;
  return '';
}

// Segments of one row on a background: each segment repeats the background with its own
// colour, and the row is padded to the full width so a tinted block is a rectangle.
export function tintedRow(
  segments: [sgr: string, text: string][],
  bg: string,
  width: number,
): string {
  const p = palette();
  let used = 0;
  let out = '';
  for (const [sgr, text] of segments) {
    out += p.reset + sgrJoin(bg, sgr) + text;
    used += stringWidth(text);
  }
  return (
    out +
    p.reset +
    sgrJoin(bg) +
    ' '.repeat(Math.max(0, width - used)) +
    p.reset
  );
}

export function fitSummary(
  name: string,
  summary: string,
  width: number,
): string {
  const available = Math.max(8, width - stringWidth(name) - 6);
  if (stringWidth(summary) <= available) return summary;
  if (
    ['Read', 'Write', 'Edit', 'Patch'].includes(name) &&
    summary.includes('/')
  ) {
    const tail = '…/' + summary.split('/').at(-1);
    return stringWidth(tail) <= available
      ? tail
      : truncate(tail, available, true);
  }
  return truncate(summary, available);
}

// A line of `read_file`: its number and a tab, which is four blanks on screen; `12: ` in a session of before 1.26.5.
const NUMBERED = /^(\d+)(?:\t| {4}|: )/;
// A `read_file` that came back as numbered lines: how many, and from where to where. What it says after them of
// lines it cut, or of a file that goes on, is no line of the file.
function readWindow(
  output: string,
): { first: number; last: number; count: number } | undefined {
  const lines = output.replace(/\n+$/, '').split('\n');
  while (lines.at(-1)?.startsWith('System reminder: ')) lines.pop();
  const first = lines[0]?.match(NUMBERED);
  const last = lines.at(-1)?.match(NUMBERED);
  if (!first || !last) return undefined;
  return {
    first: Number(first[1]),
    last: Number(last[1]),
    count: lines.length,
  };
}

export interface ToolRowOptions {
  width: number;
  // The call has no result yet: running, waiting on you, or not started.
  pending?: 'running' | 'wait' | 'none';
  now?: number;
}
// The call's row: lamp, short name and what it was called with.
export function toolRow(
  call: ToolCall,
  result: Message | undefined,
  options: ToolRowOptions,
): string {
  const p = palette();
  const name = toolShortName(call.name);
  let summary = toolArgSummary(call);
  if (call.name === 'read_file' && result && result.status !== 'error') {
    const window = readWindow(result.content);
    if (summary && window && Number(call.args.offset ?? 0) > 0)
      summary += `:${window.first}-${window.last}`;
  }
  const waiting = !result && options.pending === 'wait';
  summary = fitSummary(
    name,
    summary,
    options.width - (waiting ? WAIT_SUFFIX.length : 0),
  );
  const text = `${name}(${summary})`;
  const bg = toolTint(call.name);
  const lamp: LampState = result
    ? result.status === 'error'
      ? result.recoverable
        ? 'none'
        : 'error'
      : 'ok'
    : (options.pending ?? 'running');
  const light = lampSgr(lamp, options.now);
  const segments: [string, string][] = [
    ['', ' '],
    [light, light ? '●' : ' '],
    ['', ' '],
    [
      result?.status === 'error' && result.recoverable
        ? p.muted_strike
        : p.text,
      text,
    ],
  ];
  if (waiting) segments.push(['', '  '], [p.blue, 'waiting for you']);
  return tintedRow(segments, bg, options.width);
}

// What a running call last said of its progress, wrapped under the call's row (#554).
export function toolProgressRows(
  progress: string,
  call: ToolCall,
  width: number,
): string[] {
  const p = palette();
  const bg = toolTint(call.name);
  return wrap(progress, Math.max(20, width - 5)).map((line, index) =>
    tintedRow(
      [
        ['', index === 0 ? '   ⎿ ' : '     '],
        [p.dim, line],
      ],
      bg,
      width,
    ),
  );
}

// A result as lines: a JSON list of names one per line, a JSON object with its telling
// fields first, anything else as it came.
export function resultContent(raw: string, singleLine = false): string[] {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    const lines = raw.replace(/\n+$/, '').split('\n');
    return lines.length === 1 && !lines[0] ? ['(no output)'] : lines;
  }
  if (Array.isArray(value) && value.every((item) => typeof item === 'string'))
    return value.length ? value : ['(empty)'];
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return JSON.stringify(value, null, singleLine ? undefined : 2).split('\n');
  const priority = [
    'status',
    'verdict',
    'ok',
    'item_id',
    'error',
    'message',
    'result',
    'stdout',
    'stderr',
    'output',
    'content',
    'violations',
    'advisories',
  ];
  const rank = (key: string): number =>
    priority.includes(key) ? priority.indexOf(key) : priority.length;
  const lines: string[] = [];
  for (const key of Object.keys(value).sort((a, b) => rank(a) - rank(b))) {
    const item = (value as Record<string, unknown>)[key];
    if (!singleLine && typeof item === 'string' && item.includes('\n'))
      lines.push(`${key}:`, ...item.split('\n').map((part) => `  ${part}`));
    else if (!singleLine && item && typeof item === 'object')
      lines.push(
        `${key}:`,
        ...JSON.stringify(item, null, 2)
          .split('\n')
          .map((part) => `  ${part}`),
      );
    else
      lines.push(
        `${key}: ${typeof item === 'string' ? item : JSON.stringify(item)}`,
      );
    if (singleLine) break;
  }
  return lines.length ? lines : ['{}'];
}

export function toolResultLines(
  name: string,
  output: string,
  error: boolean,
  layout: 'transcript' | 'summary' = 'transcript',
): string[] {
  return (
    knowledgeResultLines(name, output, error) ??
    resultContent(output, layout === 'summary')
  );
}

// Characters into rows of `width` columns; with `maxRows`, how many characters were left.
function wrapChars(
  text: string,
  width: number,
  maxRows?: number,
): [string[], number] {
  if (!text) return [[''], 0];
  const parts: string[] = [];
  let current = '';
  let used = 0;
  const chars = Array.from(text);
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index]!;
    const size = stringWidth(char);
    if (current && used + size > width) {
      parts.push(current);
      if (maxRows !== undefined && parts.length >= maxRows)
        return [parts, chars.length - index];
      current = '';
      used = 0;
    }
    current += char;
    used += size;
  }
  parts.push(current);
  return [parts, 0];
}

// The columns of a row under a call: its connector takes five.
const roomUnder = (width: number): number => Math.max(1, width - 6);

// What a fold leaves out, in rows: `… +N lines (M chars) · ctrl+o`.
function foldedAway(hidden: string[], width: number): string[] {
  const chars = Array.from(stripAnsi(hidden.join('\n'))).length;
  return wrapChars(
    `… +${hidden.length} line${hidden.length === 1 ? '' : 's'} (${chars.toLocaleString('en-US')} chars) · ctrl+o`,
    roomUnder(width),
  )[0];
}

// Lines of output in rows: `preview` of them, a longer one cut after three rows with `… +N chars · ctrl+o` under it,
// and what of the lines is left out; everything when expanded. `row` draws one row, `label` where it is such a count.
export function foldedLines(
  lines: string[],
  options: { width: number; expanded: boolean; preview?: number },
  row: (text: string, label: boolean, first: boolean) => string,
): string[] {
  const rows: string[] = [];
  const add = (parts: string[], label: boolean): void => {
    for (const part of parts) rows.push(row(part, label, !rows.length));
  };
  const preview = options.preview ?? PREVIEW_LINES;
  for (const line of options.expanded ? lines : lines.slice(0, preview)) {
    const [parts, left] = wrapChars(
      line,
      roomUnder(options.width),
      options.expanded ? undefined : COLLAPSED_WRAP_ROWS,
    );
    add(parts, false);
    if (left)
      add(
        wrapChars(`… +${left} chars · ctrl+o`, roomUnder(options.width))[0],
        true,
      );
  }
  if (!options.expanded && lines.length > preview)
    add(foldedAway(lines.slice(preview), options.width), true);
  return rows;
}

// The `⎿` lines under a call: six lines and `… +N lines (M chars) · ctrl+o` folded, everything when
// expanded; a file read folds to `Read 31 lines · ctrl+o`. Errors red, a mistake the model
// can fix struck through, the rest faint.
export function resultRows(
  call: ToolCall,
  result: Message,
  options: { width: number; expanded: boolean },
): string[] {
  const p = palette();
  const bg = toolTint(call.name);
  const job = backgroundJob(result);
  if (job) return jobResultRows(job, bg, options);
  const error = result.status === 'error';
  // What the model is told of the goal it changed; the line in the conversation tells the person
  if (call.name === 'goal' && !error) return [];
  const recoverable = error && Boolean(result.recoverable);
  const output = terminalText(result.content);
  if (call.name === 'read_file' && !error && !options.expanded) {
    const window = readWindow(output);
    if (window)
      return [
        tintedRow(
          [
            ['', '   ⎿ '],
            [
              p.faint,
              `Read ${window.count} line${window.count === 1 ? '' : 's'} · ctrl+o`,
            ],
          ],
          bg,
          options.width,
        ),
      ];
  }
  let lines = toolResultLines(call.name, output, error);
  while (lines.length && !lines.at(-1)) lines.pop();
  if (!lines.length) lines = ['(no output)'];
  const colour = recoverable ? p.muted_strike : error ? p.red : p.faint;
  return foldedLines(lines, options, (text, label, first) =>
    tintedRow(
      [
        ['', first ? '   ⎿ ' : '     '],
        [label ? p.faint : colour, text],
      ],
      bg,
      options.width,
    ),
  );
}

// A call that went on as a background job, from what it returned: the job, how it got
// there (started there, moved there, or a command that left processes running) and what
// the command printed before. The sentence for the model is not shown.
const JOB_SENTENCE =
  /(?:^|\n)(In background|Command continues in background|Watching in background): (j\d+) · (\w+) · [^\n]*do not poll or sleep\.\s*$/;
// Why the command left the foreground, written for the model just before the job sentence.
const JOB_REASON =
  /\n*(?:Exit code: -?\d+\n)?The command (?:was moved to the background|was still running after \d+ seconds|has ended, but processes it started are still running)\.\s*$/;
export interface BackgroundJob {
  id: string;
  how: 'started' | 'moved' | 'adopted';
  text: string;
}
export function backgroundJob(result: Message): BackgroundJob | undefined {
  if (result.status === 'error') return undefined;
  const match = result.content.match(JOB_SENTENCE);
  if (!match) return undefined;
  return {
    id: match[2]!,
    how:
      match[1] !== 'Command continues in background'
        ? 'started'
        : match[3] === 'adopted'
          ? 'adopted'
          : 'moved',
    text:
      match[1] === 'Command continues in background'
        ? result.content.slice(0, match.index).replace(JOB_REASON, '').trim()
        : '',
  };
}

// What the command printed before it went on (six lines, folded), then one faint line that
// names the job: `in background · j3`, `moved to background · j4`, `left running · j5`.
function jobResultRows(
  job: BackgroundJob,
  bg: string,
  options: { width: number; expanded: boolean },
): string[] {
  const p = palette();
  const text = plainJobOutput(terminalText(job.text)).trimEnd();
  const rows = foldedLines(
    text && text !== '<no output>' ? text.split('\n') : [],
    options,
    (part, _label, first) =>
      tintedRow(
        [
          ['', first ? '   ⎿ ' : '     '],
          [p.faint, part],
        ],
        bg,
        options.width,
      ),
  );
  const word =
    job.how === 'moved'
      ? 'moved to background'
      : job.how === 'adopted'
        ? 'left running'
        : 'in background';
  rows.push(
    tintedRow(
      [
        ['', rows.length ? '     ' : '   ⎿ '],
        [p.faint, `${word} · ${job.id}`],
      ],
      bg,
      options.width,
    ),
  );
  return rows;
}

// An extension's own lines for a result, folded like a built-in result: six of them and
// `… +N lines (M chars) · ctrl+o`, all of them once ctrl+o shows everything. No lines: undefined, and
// the built-in rows are drawn instead (a renderer that failed returns none).
export function extensionRows(
  lines: string[] | undefined,
  call: ToolCall,
  options: { width: number; expanded: boolean },
): string[] | undefined {
  if (!lines?.length) return undefined;
  const p = palette();
  const bg = toolTint(call.name);
  const shown = options.expanded ? lines : lines.slice(0, PREVIEW_LINES);
  const rows = shown.map((line) => tintedRow([['', line]], bg, options.width));
  if (shown.length < lines.length)
    for (const part of foldedAway(lines.slice(PREVIEW_LINES), options.width))
      rows.push(
        tintedRow(
          [
            ['', '     '],
            [p.faint, part],
          ],
          bg,
          options.width,
        ),
      );
  return rows;
}

// Only the level field of an indexed status line controls its ink.
export function messageColour(line: string) {
  const p = palette();
  if (line.startsWith('ERROR ')) return p.red;
  if (line.startsWith('WARNING ')) return p.yellow;
  return p.dim;
}

const JOB_NOTICE = /^j\d+ (done|failed|stopped)(?:\s|$)/;

// A finished job's notice, where it wakes the model: ` ◆ j3 done · npm test · 12s`, one row
// per job. The glyph is green when it is done, red when it failed and dim when it was
// stopped; the words are dim.
export function noticeRows(display: string, width: number): string[] {
  const p = palette();
  return plainJobOutput(display)
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      const words = line.replace(/^◆\s*/, '');
      const status = JOB_NOTICE.exec(words)?.[1];
      const ink = messageColour(words);
      const colour =
        status === 'done' ? p.green : status === 'failed' ? p.red : ink;
      return ` ${colour}◆${p.reset} ${ink}${truncate(words, Math.max(1, width - 3))}${p.reset}`;
    });
}

const REASONING_HEADING = /^\s*(?:#{1,6}\s+)?\*\*(.+?)\*\*\s*:?\s*$/;

/** Remove HTML comments from reasoning summaries, matching the desktop model. */
export function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function cleanReasoningTitle(raw: string): string | undefined {
  const title = raw
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
  if (!title || /^\d+$/.test(title) || /^[0-9a-f]{7,64}$/i.test(title))
    return undefined;
  return title;
}

// The newest `**Title**` heading line is the row head, matching the desktop; HTML
// comments are removed before parsing or rendering.
export function reasoningSummary(text: string): {
  title?: string;
  body: string;
} {
  const content = stripHtmlComments(text).trim();
  if (!content) return { body: '' };
  const lines = content.split(/\r?\n/);
  const headings: { index: number; title: string }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i]!.match(REASONING_HEADING);
    if (!match) continue;
    const title = cleanReasoningTitle(match[1]!);
    if (title) headings.push({ index: i, title });
  }
  if (!headings.length) return { body: content };
  const newest = headings.at(-1)!;
  if (headings.length === 1 && newest.index === 0) {
    const rest = lines.slice(1).join('\n').trim();
    return { title: newest.title, body: rest };
  }
  return { title: newest.title, body: content };
}

// `∴ Thinking · title` while it runs, `∴ Thought 6.3s · title` when settled, with `ctrl+t`
// when its text is folded away; expanded, the text follows in faint. The row is not
// tinted: blue is the terminal's slot, so it follows a dark or a light theme, and the
// body is `faint`, already held to a contrast floor on that background.
function visibleThought(text: string): boolean {
  return (
    stripHtmlComments(text).replace(
      /[\s\u200b\u200c\u200d\ufeff\u2060\u00ad]/g,
      '',
    ).length > 0
  );
}

export function thinkingRows(
  text: string,
  options: {
    done: boolean;
    seconds?: number;
    expanded: boolean;
    width: number;
  },
): string[] {
  if (!visibleThought(text)) return [];
  const p = palette();
  const { title, body } = reasoningSummary(text);
  const seconds =
    options.done && options.seconds !== undefined ? options.seconds : undefined;
  let header = options.done ? '∴ Thought' : '∴ Thinking';
  if (seconds !== undefined) header += ` ${formatBusyElapsed(seconds)}`;
  if (title) header += ` · ${title}`;
  const style = sgrJoin(options.expanded ? p.reason_dim : p.reason, '\x1b[3m');
  const head: [string, string][] = [
    ['', ' '],
    [style, truncate(header, Math.max(1, options.width - 10))],
  ];
  if (body && !options.expanded)
    head.push(
      ['', options.done && seconds === undefined && !title ? ' ' : '  '],
      [p.faint, 'ctrl+t'],
    );
  const rows = [tintedRow(head, '', options.width)];
  if (options.expanded && body)
    for (const line of markdownRows(body, Math.max(20, options.width - 3), {
      base: p.faint,
    }))
      rows.push(p.faint + pad('   ' + line, options.width) + p.reset);
  return rows;
}

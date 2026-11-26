import { existsSync, readFileSync, statSync } from 'node:fs';
import type { CardLine } from '../ink/components/dialog_card.js';
import type { ApprovalRequest } from '../ink/components/approval_card.js';
import { KNOWLEDGE_ACTIONS, knowledgeApproval } from './knowledge_view.js';
import type { Review } from '../approvals.js';
import type { ToolCall } from '../types.js';
// Rows of change an approval card shows before "… +N more lines".
export const APPROVAL_PREVIEW_LINES = 40;
const MAX_CHANGE_CHARS = 256 * 1024;
const MAX_CHANGE_LINES = 2000;
const CONTEXT = 3;
type Row = CardLine;
const row = (text: string, tone?: CardLine['tone']): Row =>
  tone ? { text, tone } : { text };
const text = (args: Record<string, unknown>, ...keys: string[]): unknown =>
  keys.map((key) => args[key]).find((value) => value !== undefined);
/**
 * The card's first lines: the command, the file, or the files a patch changes (the diff
 * follows from `approvalPreview`); other tools list their arguments.
 */
export function approvalBody(
  name: string,
  args: Record<string, unknown>,
): string {
  if (name === 'execute') {
    const body = '$ ' + String(args.command ?? '');
    // it does not end with the call: say so before it is allowed
    return args.background === true
      ? body + '\nruns in the background as a job'
      : body;
  }
  if (name === 'apply_patch') {
    const files = String(args.patchText ?? '')
      .split('\n')
      .map((line) =>
        line.match(/^\*\*\* (?:Add|Update|Delete) File:(.*)$/)?.[1]?.trim(),
      )
      .filter((file): file is string => file !== undefined);
    const more = files.length > 6 ? ` and ${files.length - 6} more` : '';
    return files.length
      ? files.slice(0, 6).join(', ') + more
      : '(a patch with no files)';
  }
  if (['write_file', 'edit_file', 'delete'].includes(name))
    return String(text(args, 'file_path', 'path') ?? '');
  if (name === 'workflow') return workflowBody(args);
  // A permission card has to show the call. Cutting a value with no mark hides
  // what is being allowed; a long value keeps a head and says how much remains.
  return Object.entries(args)
    .slice(0, 12)
    .map(([key, value]) => {
      const text = `${key}=${JSON.stringify(value) ?? String(value)}`;
      const limit = 800;
      return text.length <= limit
        ? text
        : `${text.slice(0, limit)}… (${text.length - limit} more characters)`;
    })
    .join('\n');
}
/** A workflow's card: what the script's meta says, where the script comes from, and its input. */
function workflowBody(args: Record<string, unknown>): string {
  const meta =
    args.meta && typeof args.meta === 'object'
      ? (args.meta as Record<string, unknown>)
      : {};
  const phases = Array.isArray(meta.phases)
    ? meta.phases.filter((phase) => typeof phase === 'string')
    : [];
  const commands = Array.isArray(meta.commands)
    ? meta.commands.filter(
        (command): command is string =>
          typeof command === 'string' && !!command,
      )
    : [];
  const tools = Array.isArray(meta.tools)
    ? meta.tools.filter(
        (tool): tool is string => typeof tool === 'string' && !!tool,
      )
    : [];
  const input = JSON.stringify(args.args);
  return [
    [meta.name, meta.description]
      .filter((part) => typeof part === 'string' && part)
      .join(' · '),
    phases.length ? `phases: ${phases.join(', ')}` : '',
    commands.length ? `approves commands: ${commands.join(', ')}` : '',
    tools.length ? `approves tools: ${tools.join(', ')}` : '',
    typeof meta.file === 'string'
      ? `saved: ${meta.file}`
      : typeof args.script_path === 'string'
        ? `script: ${args.script_path}`
        : '',
    typeof args.resume_from_run_id === 'string'
      ? `relaunches run ${args.resume_from_run_id}: unchanged agents return their saved results`
      : '',
    input === undefined
      ? ''
      : `args=${input.length > 800 ? `${input.slice(0, 800)}… (${input.length - 800} more characters)` : input}`,
    commands.length || tools.length
      ? 'runs in the background; approved commands and tools run without prompting again'
      : 'runs in the background; its agents ask for their own calls as they come',
  ]
    .filter(Boolean)
    .join('\n');
}
/** Lines with their endings, as Python's `splitlines(keepends=True)` cuts them. */
function splitKeep(source: string): string[] {
  return source.match(/[^\r\n]*(?:\r\n|\n|\r)|[^\r\n]+$/g) ?? [];
}
/** Line-ending-only changes stay visible without putting a newline in a row. */
function diffBody(line: string, boundary = 'EOF'): string {
  if (line.endsWith('\r\n')) return line.slice(0, -2) + ' [CRLF]';
  if (line.endsWith('\n')) return line.slice(0, -1);
  if (line.endsWith('\r')) return line.slice(0, -1) + ' [CR]';
  return `${line} [no newline at ${boundary}]`;
}
type Op = ['=' | '-' | '+', string];
/** A shortest edit script between two lists of lines (common ends trimmed, then LCS). */
function editScript(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const lcs = new Uint16Array((n + 1) * (m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      lcs[i * (m + 1) + j] =
        a[start + i] === b[start + j]
          ? lcs[(i + 1) * (m + 1) + j + 1]! + 1
          : Math.max(lcs[(i + 1) * (m + 1) + j]!, lcs[i * (m + 1) + j + 1]!);
  const ops: Op[] = a.slice(0, start).map((line) => ['=', line]);
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      ops.push(['=', a[start + i]!]);
      i++;
      j++;
    } else if (
      j >= m ||
      (i < n && lcs[(i + 1) * (m + 1) + j]! >= lcs[i * (m + 1) + j + 1]!)
    )
      ops.push(['-', a[start + i++]!]);
    else ops.push(['+', b[start + j++]!]);
  }
  for (const line of a.slice(endA)) ops.push(['=', line]);
  return ops;
}
interface Hunk {
  oldStart: number;
  oldLength: number;
  newStart: number;
  newLength: number;
  ops: Op[];
}
/** The edit script cut into hunks with three lines of context, as `difflib.unified_diff`. */
function hunks(ops: Op[]): Hunk[] {
  const changed = ops
    .map((op, index) => (op[0] === '=' ? -1 : index))
    .filter((index) => index >= 0);
  if (!changed.length) return [];
  const ranges: [number, number][] = [];
  for (const index of changed) {
    const last = ranges.at(-1);
    if (last && index - last[1] <= 2 * CONTEXT + 1) last[1] = index;
    else ranges.push([index, index]);
  }
  return ranges.map(([first, last]) => {
    const from = Math.max(0, first - CONTEXT);
    const to = Math.min(ops.length, last + CONTEXT + 1);
    let oldLine = 0;
    let newLine = 0;
    for (const [kind] of ops.slice(0, from)) {
      if (kind !== '+') oldLine++;
      if (kind !== '-') newLine++;
    }
    const slice = ops.slice(from, to);
    return {
      oldStart: oldLine,
      oldLength: slice.filter(([kind]) => kind !== '+').length,
      newStart: newLine,
      newLength: slice.filter(([kind]) => kind !== '-').length,
      ops: slice,
    };
  });
}
function range(start: number, length: number): string {
  if (length === 1) return String(start + 1);
  return `${length ? start + 1 : start},${length}`;
}
/** The change from `before` to `after` with the file's own line numbers. */
function fileDiff(before: string, after: string): Row[] {
  const oldLines = splitKeep(before);
  const newLines = splitKeep(after);
  if (oldLines.length + newLines.length > MAX_CHANGE_LINES * 2) return [];
  const rows: Row[] = [];
  for (const hunk of hunks(editScript(oldLines, newLines))) {
    rows.push(
      row(
        `@@ -${range(hunk.oldStart, hunk.oldLength)} +${range(hunk.newStart, hunk.newLength)} @@`,
      ),
    );
    let oldNumber = hunk.oldLength ? hunk.oldStart + 1 : hunk.oldStart;
    let newNumber = hunk.newLength ? hunk.newStart + 1 : hunk.newStart;
    for (const [kind, line] of hunk.ops) {
      if (kind === '+')
        rows.push(
          row(
            `+${String(newNumber++).padStart(3)}  ${diffBody(line)}`,
            'added',
          ),
        );
      else if (kind === '-')
        rows.push(
          row(
            `-${String(oldNumber++).padStart(3)}  ${diffBody(line)}`,
            'removed',
          ),
        );
      else {
        rows.push(row(` ${String(newNumber).padStart(3)}  ${diffBody(line)}`));
        oldNumber++;
        newNumber++;
      }
    }
  }
  return limit(rows);
}
function limit(rows: Row[]): Row[] {
  if (rows.length <= MAX_CHANGE_LINES) return rows;
  return [
    ...rows.slice(0, MAX_CHANGE_LINES),
    row(
      `… +${rows.length - MAX_CHANGE_LINES} change lines not captured for display`,
    ),
  ];
}
/** The change as the call states it, when the file itself cannot be read. */
function statedChange(name: string, args: Record<string, unknown>): Row[] {
  if (name === 'write_file') {
    const content = args.content;
    if (typeof content !== 'string') return [];
    if (!content || content.length > MAX_CHANGE_CHARS) return [];
    return limit(
      content
        .split(/\r\n|\n|\r/)
        .slice(0, content.match(/(?:\r\n|\n|\r)$/) ? -1 : undefined)
        .map((line, index) =>
          row(`+${String(index + 1).padStart(3)}  ${line}`, 'added'),
        ),
    );
  }
  if (name === 'edit_file') {
    const old = text(args, 'old_string', 'oldString');
    const replacement = text(args, 'new_string', 'newString');
    if (typeof old !== 'string' || typeof replacement !== 'string') return [];
    if (old.length + replacement.length > MAX_CHANGE_CHARS)
      return [
        row(
          `Replacement exceeds ${MAX_CHANGE_CHARS} characters; preview omitted`,
        ),
      ];
    const oldLines = splitKeep(old);
    const newLines = splitKeep(replacement);
    if (oldLines.length + newLines.length > MAX_CHANGE_LINES * 2)
      return [row('Replacement has too many lines; preview omitted')];
    const parts = hunks(editScript(oldLines, newLines));
    if (!parts.length) return [];
    const rows = [row('@@ replacement @@')];
    // snippet-relative line numbers are not file positions: no numbers here
    for (const hunk of parts)
      for (const [kind, line] of hunk.ops)
        rows.push(
          row(
            (kind === '=' ? ' ' : kind) + diffBody(line, 'end of replacement'),
            kind === '+' ? 'added' : kind === '-' ? 'removed' : undefined,
          ),
        );
    return limit(rows);
  }
  if (name === 'apply_patch') {
    const patch = args.patchText;
    if (typeof patch !== 'string') return [];
    if (patch.length > MAX_CHANGE_CHARS)
      return [
        row(`Patch exceeds ${MAX_CHANGE_CHARS} characters; preview omitted`),
      ];
    const body = patch
      .split('*** Begin Patch')
      .at(-1)!
      .split('*** End Patch')[0]!;
    return limit(
      body
        .split(/\r\n|\n|\r/)
        .filter(Boolean)
        .map((line) =>
          row(
            line,
            line.startsWith('+')
              ? 'added'
              : line.startsWith('-')
                ? 'removed'
                : undefined,
          ),
        ),
    );
  }
  return [];
}
/** The file as it is now; "" when there is none yet; undefined when it cannot be shown. */
function fileText(
  resolve: (path: string) => string,
  path: string,
): string | undefined {
  try {
    const target = resolve(path);
    if (!existsSync(target)) return '';
    const stat = statSync(target);
    if (!stat.isFile() || stat.size > MAX_CHANGE_CHARS) return undefined;
    return new TextDecoder('utf-8', { fatal: true }).decode(
      readFileSync(target),
    );
  } catch {
    return undefined;
  }
}
/**
 * What a file tool asks to change, for its approval card: a count of the lines it adds
 * and removes, then the diff. Against the file as it is now when it can be read (real
 * line numbers and context), else the change as the call states it. Cut after
 * APPROVAL_PREVIEW_LINES rows.
 */
export function approvalPreview(
  name: string,
  args: Record<string, unknown>,
  resolve?: (path: string) => string,
  maxRows = APPROVAL_PREVIEW_LINES,
): CardLine[] {
  if (name === 'workflow') return workflowScript(args, resolve, maxRows);
  if (!['edit_file', 'write_file', 'apply_patch'].includes(name)) return [];
  const path = String(text(args, 'file_path', 'path') ?? '');
  const before = resolve && path ? fileText(resolve, path) : undefined;
  let after: string | undefined;
  if (
    before !== undefined &&
    name === 'write_file' &&
    typeof args.content === 'string'
  )
    after = args.content;
  else if (before && name === 'edit_file') {
    const old = text(args, 'old_string', 'oldString');
    const replacement = text(args, 'new_string', 'newString');
    if (
      typeof old === 'string' &&
      old &&
      typeof replacement === 'string' &&
      before.includes(old)
    )
      // as the tool does it: the first match, or every match with replace_all
      after =
        args.replace_all || args.replaceAll
          ? before.replaceAll(old, () => replacement)
          : before.replace(old, () => replacement);
  }
  let rows: Row[];
  let summary = '';
  if (after !== undefined) {
    rows = fileDiff(before ?? '', after);
    if (!before) {
      const count = splitKeep(after).length;
      summary = `new file, ${count} ${count === 1 ? 'line' : 'lines'}`;
    }
  } else rows = statedChange(name, args);
  if (!rows.length) return [];
  if (!summary) {
    const added = rows.filter((item) => item.tone === 'added').length;
    const removed = rows.filter((item) => item.tone === 'removed').length;
    summary = `+${added} -${removed}`;
  }
  return [row(summary), ...cut(rows, maxRows)];
}
/** The script a workflow call runs, as the card shows it: the one written in the call, or the file it names. */
function workflowScript(
  args: Record<string, unknown>,
  resolve: ((path: string) => string) | undefined,
  maxRows: number,
): CardLine[] {
  const meta =
    args.meta && typeof args.meta === 'object'
      ? (args.meta as Record<string, unknown>)
      : {};
  const file =
    typeof meta.file === 'string'
      ? meta.file
      : typeof args.script_path === 'string'
        ? args.script_path
        : undefined;
  const source =
    typeof args.script === 'string'
      ? args.script
      : file && resolve
        ? fileText(resolve, file)
        : undefined;
  if (!source) return [];
  const lines = source.replace(/\s+$/, '').split(/\r\n|\n|\r/);
  return [
    row(`script, ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`),
    ...cut(
      lines.map((line, index) =>
        row(`${String(index + 1).padStart(3)}  ${line}`),
      ),
      maxRows,
    ),
  ];
}
function cut(rows: Row[], maxRows: number): Row[] {
  return rows.length > maxRows
    ? [...rows.slice(0, maxRows), row(`… +${rows.length - maxRows} more lines`)]
    : rows;
}
/**
 * How a file changed between two moments, as approvalPreview shows it: a summary row,
 * then the diff. `before` undefined is a file that did not exist; `after` undefined is
 * one that is gone. Empty when nothing changed.
 */
export function fileChange(
  before: string | undefined,
  after: string | undefined,
  maxRows = APPROVAL_PREVIEW_LINES,
): CardLine[] {
  if (before === after) return [];
  if (after === undefined) {
    const count = before ? splitKeep(before).length : 0;
    return [row(`deleted, ${count} ${count === 1 ? 'line' : 'lines'}`)];
  }
  const rows = fileDiff(before ?? '', after);
  if (!rows.length) return [];
  let summary: string;
  if (before === undefined) {
    const count = splitKeep(after).length;
    summary = `new file, ${count} ${count === 1 ? 'line' : 'lines'}`;
  } else
    summary = `+${rows.filter((item) => item.tone === 'added').length} -${rows.filter((item) => item.tone === 'removed').length}`;
  return [row(summary), ...cut(rows, maxRows)];
}
/** Everything an approval card shows for `call`, from what the policy said about it. */
export function approvalRequest(
  call: ToolCall,
  review: Review,
  resolve?: (path: string) => string,
  origin = '',
  /** A knowledge folder's path in the current local snapshot, for knowledge actions. */
  knowledgePath?: (directory: string) => string | undefined,
): ApprovalRequest {
  const ask = review.verdict === 'ASK';
  // A knowledge action says what it changes in words; its arguments are hashes and objects.
  const knowledge = KNOWLEDGE_ACTIONS.has(call.name)
    ? knowledgeApproval(call.name, call.args, knowledgePath)
    : null;
  return {
    tool: call.name,
    ...(origin ? { origin } : {}),
    ...(knowledge ? { title: knowledge.title } : {}),
    body: knowledge ? knowledge.body : approvalBody(call.name, call.args),
    preview: knowledge
      ? knowledge.preview
      : approvalPreview(call.name, call.args, resolve),
    policy: [
      review.reason,
      call.hook_message || call.hook_reason
        ? `hook · ${call.hook_message || call.hook_reason}`
        : '',
    ]
      .filter(Boolean)
      .join('\n'),
    scope: ask && review.pattern ? review.scope || 'this call' : '',
    prefixScope:
      ask && review.prefix.length ? `"${review.prefix.join(' ')} …"` : '',
    warnDelete: review.warn_delete,
  };
}

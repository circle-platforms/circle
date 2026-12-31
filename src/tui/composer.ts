import { stringWidth } from '../ink/string_width.js';
import { popupRows } from '../ink/components/popup.js';
import type { InputHistory } from './input_history.js';
import { mediaType } from '../media.js';
import { FileWalk, mention } from '../mentions.js';

/** A paste longer than this, or with more line breaks than PASTE_MAX_LINES, is folded. */
const PASTE_THRESHOLD = 800;
const PASTE_MAX_LINES = 2;
// A folded paste, or an image or PDF put in the box: the model reads what it stands for
const PASTE_REF = /\[(?:Pasted text|Image|PDF) #(\d+)(?: \+\d+ lines)?\]/g;
const FILE_REF = /\[(?:Image|PDF) #(\d+)\]/g;
// Word-wise keys, as in readline and pi. macOS terminals send option+arrow as alt+b/f.
const WORD_LEFT = new Set(['alt+left', 'ctrl+left', 'alt+b']);
const WORD_RIGHT = new Set(['alt+right', 'ctrl+right', 'alt+f']);
const DELETE_WORD_BACK = new Set(['ctrl+w', 'alt+backspace']);
const DELETE_WORD_FORWARD = new Set(['alt+d', 'alt+delete']);
// Every other key that only changes the draft or moves in it
const DRAFT_KEYS = new Set(
  'left right home end ctrl+a ctrl+e backspace delete ctrl+d ctrl+u ctrl+k shift+enter ctrl+j'.split(
    ' ',
  ),
);
const WORD_GAP = new Set([' ', '\t', '\n']);
const COMPLETION_ROWS = 6;
const CURSOR = '▏';
// The same Japanese/Chinese line-boundary marks as the transcript's wrapping.
const NO_LINE_START = new Set(Array.from('）】」』》〉〗〕｝、。，．！？：；'));
const NO_LINE_END = new Set(Array.from('（【「『《〈〖〔｛'));

/** The part of the screen state the input box owns. */
export interface DraftState {
  draft: string;
  /** In code points. */
  draftCursor: number;
  /** The first row of the draft in view, kept so the view follows the cursor. */
  draftTop?: number;
  /** How many rows of it are in view. */
  draftRows?: number;
  completion?: Completion;
}
export interface CompletionItem {
  value: string;
  label: string;
  meta: string;
}
/** The list of what `/part` or `@part` can become, above the input box. */
export interface Completion {
  kind: 'command' | 'file' | 'folder';
  start: number;
  items: CompletionItem[];
  focus: number;
  /** The draft and cursor the list was made for. */
  value: string;
  cursor: number;
}
/** What the input box needs from the session around it. */
export interface ComposerHost {
  readonly history: InputHistory;
  columns(): number;
  /** Rows of the conversation in view, for pageup and pagedown. */
  viewRows(): number;
  /** Positive scrolls up, to older rows. */
  scroll(rows: number | 'top' | 'bottom'): void;
  send(kind: 'steer' | 'followUp'): void;
  /** An empty enter while this session is view only: look again at the lock. */
  watchLease?(): void;
  command(name: string): void;
  flash(text: string): void;
  /** Everything that can follow `/`, with a description. */
  commands(): Map<string, string>;
  /** `walk` keeps the project's files while one `@` word is typed. */
  files(partial: string, limit: number, walk: FileWalk): string[];
  /** The folders a path after `/cd` can become. */
  folders?(partial: string, limit: number): string[];
  /** Called after `ctrl+y` restores killed text and its paste mappings. */
  onRestorePastes?(pastes: ReadonlyMap<string, string>): void;
  /** Called after a cut replaces the kill ring and its paste mappings. */
  onStashChanged?(killedPastes: ReadonlyMap<string, string>): void;
}

function cellWidth(char: string): number {
  if (char === '\t') return 1;
  if (/^[\x00-\x1f\x7f-\x9f]$/.test(char)) return 0;
  return stringWidth(char);
}
function visible(char: string): string {
  if (char === '\t') return ' ';
  return /^[\x00-\x1f\x7f-\x9f]$/.test(char) ? '' : char;
}
function widthOf(chars: readonly string[], start: number, end: number): number {
  let used = 0;
  for (let at = start; at < end; at++) used += cellWidth(chars[at]!);
  return used;
}
/** Columns for the draft's text in a screen this wide: the frame, ` › ` and the cursor. */
export function draftWidth(columns: number): number {
  return Math.max(1, columns - 6);
}
/** The box grows with the draft up to 30% of the screen (at least 5 rows), then scrolls. */
export function maxDraftRows(height: number): number {
  return Math.max(5, Math.floor(height * 0.3));
}
/**
 * The rows a draft takes in a box `width` columns wide, as `[start, end)` indexes into
 * `chars`: a line break ends a row (and is not shown), a long line wraps after the last
 * space that fits, or anywhere in a word longer than the row.
 */
export function visualLines(
  chars: readonly string[],
  width: number,
): [number, number][] {
  width = Math.max(1, width);
  const rows: [number, number][] = [];
  let start = 0;
  let used = 0;
  let space = -1;
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at]!;
    if (char === '\n') {
      rows.push([start, at]);
      start = at + 1;
      used = 0;
      space = -1;
      continue;
    }
    const count = cellWidth(char);
    if (used + count > width && at > start) {
      if (char === ' ') {
        // The space where the row breaks is the break: it starts no row
        rows.push([start, at]);
        start = at + 1;
        used = 0;
        space = -1;
        continue;
      }
      let cut = space >= start ? space + 1 : at;
      // Keep the original indexes for cursor movement and submission. Moving the
      // break back, rather than adding punctuation past the width, keeps the box
      // inside its frame even on a narrow console.
      // It never crosses a space, where a row may start with a mark.
      let boundary = cut;
      while (
        boundary > start &&
        chars[boundary - 1] !== ' ' &&
        (NO_LINE_START.has(chars[boundary]!) ||
          NO_LINE_END.has(chars[boundary - 1]!))
      )
        boundary--;
      // A mark that cannot fit with any preceding text must still make progress, and
      // the row it moves to must still fit.
      if (boundary > start && widthOf(chars, boundary, at) + count <= width)
        cut = boundary;
      rows.push([start, cut]);
      start = cut;
      space = -1;
      used = widthOf(chars, start, at);
    }
    if (char === ' ') space = at;
    used += count;
  }
  rows.push([start, chars.length]);
  return rows;
}
/**
 * The row the cursor is on. At a wrap the cursor shows at the start of the next row;
 * just before a line break it shows at the end of its own.
 */
export function cursorRow(rows: [number, number][], cursor: number): number {
  for (let index = 0; index < rows.length; index++) {
    const [start, end] = rows[index]!;
    const following = rows[index + 1]?.[0];
    if (
      start <= cursor &&
      cursor <= end &&
      (following === undefined || cursor < following || following !== end)
    )
      return index;
  }
  return rows.length - 1;
}
/** Scroll the input box so that the cursor's row is in view, and say what it then shows. */
export function followCursor(
  state: DraftState,
  columns: number,
  height: number,
) {
  const chars = Array.from(state.draft);
  const cursor = Math.max(0, Math.min(state.draftCursor, chars.length));
  const rows = visualLines(chars, draftWidth(columns));
  const row = cursorRow(rows, cursor);
  const shown = Math.max(1, Math.min(rows.length, maxDraftRows(height)));
  let top = state.draftTop ?? 0;
  if (row < top) top = row;
  else if (row >= top + shown) top = row - shown + 1;
  top = Math.max(0, Math.min(top, rows.length - shown));
  state.draftTop = top;
  state.draftRows = shown;
  return { chars, cursor, rows, row, shown, top };
}
/** The input box's rows for a screen `columns` wide and `height` tall, cursor drawn in. */
export function draftLines(
  state: DraftState,
  columns: number,
  height: number,
): string[] {
  const { chars, cursor, rows, row, shown, top } = followCursor(
    state,
    columns,
    height,
  );
  const lines: string[] = [];
  for (let index = top; index < top + shown; index++) {
    const [start, end] = rows[index]!;
    let text = '';
    for (let at = start; at < end; at++) {
      if (index === row && at === cursor) text += CURSOR;
      text += visible(chars[at]!);
    }
    if (index === row && cursor === end) text += CURSOR;
    lines.push((index === 0 ? ' › ' : '   ') + text);
  }
  return lines;
}
/**
 * The cursor's cell in the `draftLines` for the same arguments: the row within those lines
 * and the 0-based column within the line. Call after `draftLines`, which sets `draftTop`.
 */
export function draftCursor(
  state: DraftState,
  columns: number,
  height: number,
): { row: number; col: number } {
  const chars = Array.from(state.draft);
  const cursor = Math.max(0, Math.min(state.draftCursor, chars.length));
  const rows = visualLines(chars, draftWidth(columns));
  const row = cursorRow(rows, cursor);
  const shown = Math.max(1, Math.min(rows.length, maxDraftRows(height)));
  const top = Math.max(0, Math.min(state.draftTop ?? 0, rows.length - shown));
  let col = 3;
  for (let at = rows[row]![0]; at < cursor; at++) col += cellWidth(chars[at]!);
  return { row: row - top, col };
}
/** The completion list's rows: a popup, six entries at a time around the marked one. */
export function completionRows(
  completion: Completion,
  width: number,
): string[] {
  const { focus, items } = completion;
  const top = Math.min(
    Math.max(0, focus - COMPLETION_ROWS + 1),
    Math.max(0, items.length - COMPLETION_ROWS),
  );
  const window = items.slice(top, top + COMPLETION_ROWS);
  const title = { command: 'commands', file: 'files', folder: 'folders' }[
    completion.kind
  ];
  return popupRows(
    title +
      (items.length > window.length ? ` · ${focus + 1}/${items.length}` : ''),
    window.map((item) => ({
      label: item.label,
      meta: item.meta ? `  ${item.meta}` : '',
    })),
    focus - top,
    width,
  );
}
function commonPrefix(values: string[]): string {
  let prefix = values[0] ?? '';
  for (const value of values)
    while (!value.startsWith(prefix)) prefix = prefix.slice(0, -1);
  return prefix;
}
function lastWord(text: string): string {
  return text.split(' ').at(-1)!.split('\n').at(-1)!;
}

/**
 * The input box: the draft and its cursor (kept in the screen state), long pastes folded
 * to `[Pasted text #N]`, the text the word keys cut for ctrl+y, and the completion list.
 */
export class Composer {
  private pastes = new Map<number, string>();
  private submitted = new Map<number, string>();
  private nextPaste = 1;
  private killed = '';
  private killedPastes = new Map<string, string>();
  private dismissed?: string;
  // The @ word that was looked up last, and the walk that is kept for it
  private lookup?: { start: number; word: string; walk: FileWalk };
  constructor(
    private readonly state: DraftState,
    private readonly host: ComposerHost,
  ) {}
  private get chars(): string[] {
    return Array.from(this.state.draft);
  }
  private get cursor(): number {
    return this.state.draftCursor;
  }
  /** Replace the draft; the cursor goes to the end unless given. */
  set(text: string, cursor?: number): void {
    const length = Array.from(text).length;
    this.state.draft = text;
    this.state.draftCursor =
      cursor === undefined ? length : Math.max(0, Math.min(cursor, length));
  }
  clear(): void {
    this.set('');
    this.pastes.clear();
    this.state.completion = undefined;
    this.lookup = undefined;
  }
  /** Clear the draft and keep it for ctrl+y. */
  stashClear(): void {
    this.killed = this.state.draft;
    this.killedPastes = new Map(
      Object.entries(this.pastesOf(this.state.draft) ?? {}),
    );
    this.clear();
  }
  insert(text: string): void {
    const chars = this.chars;
    const added = Array.from(text);
    this.state.draft = [
      ...chars.slice(0, this.cursor),
      ...added,
      ...chars.slice(this.cursor),
    ].join('');
    this.state.draftCursor += added.length;
  }
  private remove(start: number, end: number): void {
    const chars = this.chars;
    this.state.draft = chars.slice(0, start).concat(chars.slice(end)).join('');
    this.state.draftCursor = start;
  }
  /** Delete `start..end`; ctrl+y puts it back. */
  private cut(start: number, end: number): void {
    if (start >= end) return;
    const cutText = this.chars.slice(start, end).join('');
    this.killed = cutText;
    this.killedPastes = new Map(Object.entries(this.pastesOf(cutText) ?? {}));
    this.remove(start, end);
    this.host.onStashChanged?.(this.killedPastes);
  }
  private wordStart(at: number): number {
    const chars = this.chars;
    while (at > 0 && WORD_GAP.has(chars[at - 1]!)) at--;
    while (at > 0 && !WORD_GAP.has(chars[at - 1]!)) at--;
    return at;
  }
  private wordEnd(at: number): number {
    const chars = this.chars;
    while (at < chars.length && WORD_GAP.has(chars[at]!)) at++;
    while (at < chars.length && !WORD_GAP.has(chars[at]!)) at++;
    return at;
  }
  /** A short paste goes in as it is; a long one becomes `[Pasted text #N +M lines]`. */
  paste(text: string): void {
    const normalized = text.replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n').length - 1;
    if (
      Array.from(normalized).length > PASTE_THRESHOLD ||
      lines > PASTE_MAX_LINES
    ) {
      const id = this.nextPaste++;
      this.pastes.set(id, normalized);
      this.insert(
        lines ? `[Pasted text #${id} +${lines} lines]` : `[Pasted text #${id}]`,
      );
    } else this.insert(normalized);
  }
  /** An image or PDF for the model: `[Image #N]` in the box, its `@path` in what the model reads. */
  attach(path: string): void {
    const id = this.nextPaste++;
    this.pastes.set(id, mention(path));
    const before = this.chars[this.cursor - 1];
    this.insert(
      (before && !/\s/.test(before) ? ' ' : '') +
        `[${mediaType(path) === 'application/pdf' ? 'PDF' : 'Image'} #${id}] `,
    );
  }
  /** A draft for the input history: images and PDFs as their `@path`, which a recall can send again. */
  historyText(text: string): string {
    const pastes = new Map([...this.submitted, ...this.pastes]);
    return text.replace(
      FILE_REF,
      (match, id: string) => pastes.get(Number(id)) ?? match,
    );
  }
  /** Empty the box for a send and return what was in it. Its pastes stay readable by `modelText` until the next send. */
  take(): string {
    const text = this.state.draft;
    this.submitted = new Map(this.pastes);
    this.clear();
    return text;
  }
  /** A draft as the model should read it: each `[Pasted text #N …]` replaced by the paste. */
  modelText(text: string): string {
    const pastes = new Map([...this.submitted, ...this.pastes]);
    return text.replace(
      PASTE_REF,
      (match, id: string) => pastes.get(Number(id)) ?? match,
    );
  }
  /** The pastes a draft refers to, to keep with the message it becomes. */
  pastesOf(text: string): Record<string, string> | undefined {
    const pastes = new Map([...this.submitted, ...this.pastes]);
    const found: Record<string, string> = {};
    for (const match of text.matchAll(PASTE_REF)) {
      const content = pastes.get(Number(match[1]));
      if (content !== undefined) found[match[1]!] = content;
    }
    return Object.keys(found).length ? found : undefined;
  }
  /** Put a draft back together with the pastes its placeholders stand for. */
  restore(text: string, pastes: Record<string, string> = {}): void {
    this.set(text);
    this.pastes = new Map(
      Object.entries(pastes).map(([id, content]) => [Number(id), content]),
    );
    this.nextPaste = Math.max(this.nextPaste - 1, ...this.pastes.keys()) + 1;
    this.state.completion = undefined;
  }
  /** Moves what was typed here to the box of another conversation, with the cursor at its end. */
  handOver(to: Composer): void {
    const text = this.state.draft;
    if (!text) return;
    to.restore(text, this.pastesOf(text));
    this.clear();
  }
  /** Text taken back into the box with the pastes its placeholders stand for; the box's own pastes stay. */
  putBack(text: string, pastes: Record<string, string> = {}): void {
    for (const [id, content] of Object.entries(pastes))
      this.pastes.set(Number(id), content);
    this.nextPaste = Math.max(
      this.nextPaste,
      ...[...this.pastes.keys()].map((id) => id + 1),
    );
    this.set(text);
    this.state.completion = undefined;
  }
  /**
   * ↑ or ↓ inside a draft of several rows: the same column one row up or down. False on
   * the first row going up or the last going down (history takes those).
   */
  moveVertical(step: number): boolean {
    const chars = this.chars;
    const rows = visualLines(chars, draftWidth(this.host.columns()));
    const row = cursorRow(rows, this.cursor);
    const target = row + step;
    if (rows.length < 2 || target < 0 || target >= rows.length) return false;
    const column = widthOf(chars, rows[row]![0], this.cursor);
    const [start, end] = rows[target]!;
    let at = start;
    let used = 0;
    while (at < end && used + cellWidth(chars[at]!) <= column)
      used += cellWidth(chars[at++]!);
    // The end of a wrapped row shows as the start of the next one
    if (at === end && at > start && rows[target + 1]?.[0] === end) at--;
    this.state.draftCursor = at;
    return true;
  }
  /**
   * Whether a key does nothing but change the draft or move in it. With an empty box some of
   * these keys scroll the conversation, open the shortcuts or leave.
   */
  onlyEdits(key: string, char: string): boolean {
    if (key === char && !/^[\x00-\x1f\x7f]$/.test(char))
      return Boolean(this.state.draft) || char !== '?';
    return (
      Boolean(this.state.draft) &&
      [
        DRAFT_KEYS,
        WORD_LEFT,
        WORD_RIGHT,
        DELETE_WORD_BACK,
        DELETE_WORD_FORWARD,
      ].some((keys) => keys.has(key))
    );
  }
  /** Keys that edit the draft or move in it. */
  edit(key: string, char: string): boolean {
    const length = this.chars.length;
    const cursor = this.cursor;
    if (key === 'backspace') {
      if (cursor > 0) this.remove(cursor - 1, cursor);
    } else if (key === 'delete' || key === 'ctrl+d') {
      if (cursor < length) this.remove(cursor, cursor + 1);
    } else if (key === 'left') this.state.draftCursor = Math.max(0, cursor - 1);
    else if (key === 'right')
      this.state.draftCursor = Math.min(length, cursor + 1);
    else if (key === 'home' || key === 'ctrl+a') this.state.draftCursor = 0;
    else if (key === 'end' || key === 'ctrl+e') this.state.draftCursor = length;
    else if (key === 'shift+enter' || key === 'ctrl+j') this.insert('\n');
    else if (key === 'ctrl+u') {
      // readline: delete back to the start of this line, not the whole draft.
      const chars = this.chars;
      let start = cursor;
      while (start > 0 && chars[start - 1] !== '\n') start--;
      this.cut(start, cursor);
      if (!this.state.draft) this.state.completion = undefined;
    } else if (WORD_LEFT.has(key))
      this.state.draftCursor = this.wordStart(cursor);
    else if (WORD_RIGHT.has(key)) this.state.draftCursor = this.wordEnd(cursor);
    else if (DELETE_WORD_BACK.has(key))
      this.cut(this.wordStart(cursor), cursor);
    else if (DELETE_WORD_FORWARD.has(key))
      this.cut(cursor, this.wordEnd(cursor));
    else if (key === 'ctrl+k') this.cut(cursor, length);
    else if (key === 'ctrl+y') {
      if (this.killed) {
        for (const [token, value] of this.killedPastes) {
          const id = Number(token);
          if (!this.pastes.has(id)) {
            this.pastes.set(id, value);
            this.nextPaste = Math.max(this.nextPaste, id + 1);
          }
        }
        this.insert(this.killed);
        this.host.flash('');
        this.host.onRestorePastes?.(this.killedPastes);
      }
    } else if (
      char &&
      !key.startsWith('ctrl+') &&
      !key.startsWith('alt+') &&
      !/^[\x00-\x1f\x7f]$/.test(char)
    )
      this.insert(char);
    else return false;
    return true;
  }
  /** A key for the input box once the session's own keys have had their turn. */
  key(key: string, char: string): boolean {
    const host = this.host;
    const empty = !this.state.draft;
    // With an empty box the scroll keys scroll the conversation
    if (empty && ['pageup', 'pagedown', 'home', 'end'].includes(key)) {
      if (key === 'home') host.scroll('top');
      else if (key === 'end') host.scroll('bottom');
      else {
        const half = Math.max(1, Math.floor(host.viewRows() / 2));
        host.scroll(key === 'pageup' ? half : -half);
      }
      return true;
    }
    if (key === 'pageup' || key === 'pagedown') return true;
    if (
      key === 'up' ||
      key === 'down' ||
      key === 'ctrl+p' ||
      key === 'ctrl+n'
    ) {
      // A draft of several rows: ↑ ↓ move between them first (while browsing the
      // history they keep browsing). ctrl+p / ctrl+n are the readline history keys.
      const upward = key === 'up' || key === 'ctrl+p';
      const history = host.history;
      if (!history.browsing && this.moveVertical(upward ? -1 : 1)) return true;
      if (upward && empty && !history.canGoUp()) host.scroll(3);
      else if (!upward && empty && !history.canGoDown()) host.scroll(-3);
      else {
        const value = upward ? history.up(this.state.draft) : history.down();
        if (value !== undefined) this.set(value);
      }
      return true;
    }
    if (key === 'tab') {
      this.tab();
      return true;
    }
    if (empty && (char === '?' || key === '?')) {
      host.command('hotkeys');
      return true;
    }
    if (key === 'enter') {
      if (this.cursor > 0 && this.chars[this.cursor - 1] === '\\') {
        // \ then enter is a line break, for terminals where shift+enter is enter
        this.remove(this.cursor - 1, this.cursor);
        this.insert('\n');
        this.update();
      } else if (this.state.draft.trim()) host.send('steer');
      else host.watchLease?.();
      return true;
    }
    if (!this.edit(key, char)) return false;
    this.update();
    return true;
  }
  /** The files an `@` word that starts at `start` can mean. Typed on or cut shorter, it is the same word. */
  private files(word: string, start: number, limit: number): string[] {
    const last = this.lookup;
    const same =
      last?.start === start &&
      (word.startsWith(last.word) || last.word.startsWith(word));
    const walk = same ? last.walk : new FileWalk();
    this.lookup = { start, word, walk };
    return this.host.files(word.slice(1), limit, walk);
  }
  /** After an edit: what `/part` can still become, or the files `@part` can mean. */
  update(): void {
    const value = this.state.draft;
    const chars = this.chars;
    const cursor = this.cursor;
    const word = lastWord(chars.slice(0, cursor).join(''));
    if (!word.startsWith('@')) this.lookup = undefined;
    let next: Completion | undefined;
    const folder = /^\/cd\s+(.*)$/s.exec(value);
    if (value === this.dismissed) next = undefined;
    else if (folder && cursor === chars.length) {
      const typed = folder[1]!;
      const paths = this.host.folders?.(typed, 50) ?? [];
      if (paths.length && !(paths.length === 1 && paths[0] === typed))
        next = {
          kind: 'folder',
          start: chars.length - Array.from(typed).length,
          items: paths.map((path) => ({ value: path, label: path, meta: '' })),
          focus: 0,
          value,
          cursor,
        };
    } else if (
      value.startsWith('/') &&
      cursor === chars.length &&
      !/\s/.test(value)
    ) {
      const typed = value.slice(1).toLowerCase();
      const described = this.host.commands();
      const names = [...described.keys()]
        .sort()
        .filter((name) => name.toLowerCase().startsWith(typed));
      if (names.length && !(names.length === 1 && names[0] === typed))
        next = {
          kind: 'command',
          start: 0,
          items: names.map((name) => ({
            value: '/' + name,
            label: '/' + name,
            meta: (described.get(name) ?? '').split('\n')[0]!.slice(0, 70),
          })),
          focus: 0,
          value,
          cursor,
        };
    } else if (word.startsWith('@')) {
      const start = cursor - Array.from(word).length;
      const paths = this.files(word, start, 50);
      if (paths.length && !(paths.length === 1 && paths[0] === word.slice(1)))
        next = {
          kind: 'file',
          start,
          items: paths.map((path) => ({
            value: '@' + path,
            label: path,
            meta: '',
          })),
          focus: 0,
          value,
          cursor,
        };
    }
    const kept = this.state.completion?.items[this.state.completion.focus];
    if (next && kept)
      next.focus = Math.max(
        0,
        next.items.findIndex((item) => item.value === kept.value),
      );
    this.state.completion = next;
  }
  /**
   * With the list open: ↑ ↓ move in it, tab takes the marked entry, enter takes it (and
   * runs a command), esc closes it until the text changes. Other keys go to the box.
   */
  completionKey(key: string): boolean {
    let list = this.state.completion;
    if (!list) return false;
    if (list.value !== this.state.draft || list.cursor !== this.cursor) {
      // The box changed without a key (a draft put back): list it again
      this.update();
      list = this.state.completion;
      if (!list) return false;
    }
    if (key === 'up' || key === 'down') {
      list.focus =
        (list.focus + (key === 'up' ? -1 : 1) + list.items.length) %
        list.items.length;
      return true;
    }
    if (key === 'escape') {
      this.dismissed = this.state.draft;
      this.state.completion = undefined;
      return true;
    }
    if (key !== 'tab' && key !== 'enter') return false;
    // A folder is complete as typed, however many lie in it: enter goes there, tab goes on
    if (key === 'enter' && list.kind === 'folder') {
      this.state.completion = undefined;
      return false;
    }
    const chosen = list.items[list.focus]!.value;
    this.state.completion = undefined;
    if (list.kind === 'command') {
      if (key === 'tab') this.set(chosen + ' ');
      else {
        // enter on a command runs it, as in pi
        this.set(chosen);
        this.host.send('steer');
      }
      return true;
    }
    const chars = this.chars;
    const after = chars.slice(this.cursor).join('');
    const head =
      chars.slice(0, list.start).join('') +
      chosen +
      (chosen.endsWith('/') || /^[\s\n]/.test(after) ? '' : ' ');
    this.set(head + after, Array.from(head).length);
    this.update(); // a folder lists what is in it
    return true;
  }
  /** tab with the list closed: complete a `/command` or an `@path` as far as it goes. */
  private tab(): void {
    if (this.completeMention()) return;
    const value = this.state.draft;
    if (!value.startsWith('/') || value.includes(' ')) return;
    const prefix = value.slice(1).toLowerCase();
    const matches = [...this.host.commands().keys()]
      .sort()
      .filter((name) => name.startsWith(prefix));
    if (!matches.length) {
      this.host.flash(`No command starts with /${prefix}`);
      return;
    }
    if (matches.length === 1) {
      this.set(`/${matches[0]} `);
      return;
    }
    this.host.flash(
      matches
        .slice(0, 8)
        .map((name) => '/' + name)
        .join('  ') + (matches.length > 8 ? '  …' : ''),
    );
    const shared = commonPrefix(matches);
    if (shared.length > prefix.length) this.set('/' + shared);
  }
  private completeMention(): boolean {
    const chars = this.chars;
    const before = chars.slice(0, this.cursor).join('');
    const after = chars.slice(this.cursor).join('');
    const word = lastWord(before);
    if (!word.startsWith('@')) return false;
    const start = this.cursor - Array.from(word).length;
    const matches = this.files(word, start, 20);
    if (!matches.length) {
      this.host.flash(`No file matches ${word}`);
      return true;
    }
    let chosen: string;
    if (matches.length === 1)
      chosen =
        matches[0]! +
        (matches[0]!.endsWith('/') || /^[\s\n]/.test(after) ? '' : ' ');
    else {
      chosen = commonPrefix(matches);
      this.host.flash(
        matches.slice(0, 8).join('  ') + (matches.length > 8 ? '  …' : ''),
      );
      // Found by name elsewhere, the shared start need not contain what was typed
      if (chosen.length <= word.length - 1 || !chosen.startsWith(word.slice(1)))
        return true;
    }
    const head = before.slice(0, before.length - word.length) + '@' + chosen;
    this.set(head + after, Array.from(head).length);
    return true;
  }
}

import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, posix, relative, sep } from 'node:path';
import { AUTO_MEMORY_FOLDER } from './paths.js';
import {
  filesUnder,
  partNote,
  SearchClock,
  WALK_LIMITS,
} from './folder_walk.js';
import { isNamedFolder, type Sandbox } from './sandbox.js';
import type { ToolContext } from './types.js';
import { MAX_LINE_CHARS } from './file_read.js';
import { MAX_SECRET, shownPart, wholeUpTo } from './secrets.js';

export const GREP_DEFAULT_MAX_COUNT = 1000;
const GREP_WINDOW_CHARS = 240;
const GREP_WINDOWS = 5;
const lowSurrogate = (text: string, at: number): boolean =>
  /[\uDC00-\uDFFF]/.test(text[at] ?? '');
export function matchedLine(
  line: string,
  patterns: string | readonly string[],
  /** A text as the model may read it, for a line of which it gets a part. */
  shown: (text: string) => string = (text) => text,
): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const length = Array.from(line).length;
  if (length <= MAX_LINE_CHARS) return line;
  const found = new Map<number, number>();
  for (const pattern of [patterns].flat())
    for (
      let at = line.indexOf(pattern);
      at >= 0;
      at = line.indexOf(pattern, at + Math.max(1, pattern.length))
    )
      found.set(at, Math.max(pattern.length, found.get(at) ?? 0));
  const hits = found.size;
  const windows: string[] = [];
  for (const [at, size] of [...found]
    .sort(([one], [other]) => one - other)
    .slice(0, GREP_WINDOWS)) {
    let start = Math.max(0, at - GREP_WINDOW_CHARS);
    if (lowSurrogate(line, start)) start--;
    let end = Math.min(line.length, at + size + GREP_WINDOW_CHARS);
    if (lowSurrogate(line, end)) end++;
    const offset = Array.from(line.slice(0, start)).length;
    windows.push(
      `    char_offset ${offset}: ${start > 0 ? '…' : ''}${shownPart(line, start, end, shown)}${end < line.length ? '…' : ''}`,
    );
  }
  return `[line of ${length} characters with ${hits} match${hits === 1 ? '' : 'es'}${hits > windows.length ? `, the first ${windows.length} shown` : ''}; read_file with char_offset and char_limit reads more of it]\n${windows.join('\n')}`;
}
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** What an answer may come to with its notes. A longer one is put aside, and the model is sent its two ends alone. */
const RESULT_LIMIT = 20000 * 4;
const TRUNCATION_GUIDANCE =
  '... [results truncated, try being more specific with your parameters]';
export const GREP_TRUNCATION_NOTE =
  'Note: the search stopped early at the maximum match count. ' +
  'The matches above are valid but incomplete. Narrow the search (a more specific pattern or a ' +
  'narrower path), or raise max_count, to see the rest.';
const SKIP_REASONS = ['too_big', 'not_utf8', 'unreadable'] as const;
type SkipReason = (typeof SKIP_REASONS)[number];
const SKIP_LABELS: Record<SkipReason, string> = {
  too_big: `over the ${MAX_FILE_BYTES / (1024 * 1024)} MB limit`,
  not_utf8: 'not UTF-8 text',
  unreadable: 'not readable',
};
function notSearchedNote(counts: Record<SkipReason, number>): string {
  const missed = SKIP_REASONS.reduce((sum, reason) => sum + counts[reason], 0);
  if (!missed) return '';
  const parts = SKIP_REASONS.filter((reason) => counts[reason] > 0).map(
    (reason) => `${counts[reason]} ${SKIP_LABELS[reason]}`,
  );
  return (
    `Note: ${missed} ${missed === 1 ? 'file was' : 'files were'} not searched ` +
    `(${parts.join(', ')}). A match could be in one of them: narrow the path or glob, ` +
    'or open the file with read_file.'
  );
}
/** The answer about the one file a search names, when it was not looked in: nothing is known of what it holds. */
const notSearched = (file: string, why: string): string =>
  `Not searched: ${file} ${why}.`;
const REGEX_HINT =
  'Note: grep matches literal text; of regex syntax it reads only `|` and ' +
  '`.*`, so this pattern was searched verbatim. Search for the literal ' +
  'text you need instead.';
/**
 * What a pattern written as a regex asks for, where `|` and `.*` are all it uses: the alternatives, each as the pieces a line holds in this
 * order. Undefined for any other regex, which stays refused by a note. Plain text search does this without a regex engine, so no line can stall it.
 */
export function plainAlternatives(pattern: string): string[][] | undefined {
  const alternatives: string[][] = [['']];
  const last = (): string[] => alternatives.at(-1)!;
  for (let at = 0; at < pattern.length; at++) {
    const char = pattern[at]!;
    const next = pattern[at + 1];
    if (char === '|' || (char === '\\' && next === '|')) {
      if (char === '\\') at++;
      alternatives.push(['']);
    } else if (char === '.' && (next === '*' || next === '+')) {
      at++;
      last().push('');
    } else if (char === '\\') {
      if (next === undefined || /[A-Za-z0-9]/.test(next)) return undefined;
      at++;
      last()[last().length - 1] += next;
    } else if (/[()[\]{}^$*+?]/.test(char)) return undefined;
    else last()[last().length - 1] += char;
  }
  const pieces = alternatives.map((parts) => parts.filter(Boolean));
  if (pieces.some((parts) => parts.length === 0)) return undefined;
  return pieces.length === 1 &&
    pieces[0]!.length === 1 &&
    pieces[0]![0] === pattern
    ? undefined
    : pieces;
}
function alternativesNote(alternatives: string[][]): string {
  return (
    'Note: no line holds the pattern as literal text, so it was searched as ' +
    alternatives.map((parts) => `\`${parts.join('.*')}\``).join(' or ') +
    '. Only `|` and `.*` are read this way; other regex syntax is not.'
  );
}
/** How a line writes the first alternative that it holds when case does not count: its own spelling, with `.*` between the pieces. */
function spelledIn(line: string, folded: string[][]): string | undefined {
  let lower = line.toLowerCase();
  // A letter that gets longer in lower case would move all that stands after it: it stays
  if (lower.length !== line.length)
    lower = Array.from(line, (char) => {
      const small = char.toLowerCase();
      return small.length === char.length ? small : char;
    }).join('');
  for (const parts of folded) {
    const found: string[] = [];
    let from = 0;
    for (const part of parts) {
      const at = lower.indexOf(part, from);
      if (at < 0) break;
      from = at + part.length;
      found.push(line.slice(at, from));
    }
    if (found.length === parts.length) return found.join('.*');
  }
  return undefined;
}
const SPELLINGS = 3;
/** How long a search that found nothing looks for the text in another case. */
const OTHER_CASE_MS = 1000;
function otherCaseNote(
  lines: number,
  files: number,
  as: Set<string>,
  whole: boolean,
): string {
  const many = (count: number, one: string): string =>
    `${count} ${one}${count === 1 ? '' : 's'}`;
  const shown = [...as].slice(0, SPELLINGS).map((text) => `\`${text}\``);
  const more = as.size - shown.length;
  return (
    `Note: the search is case-sensitive. Ignoring case, ${whole ? '' : 'at least '}${many(lines, 'line')} in ` +
    `${many(files, 'file')} would match, written ${shown.join(', ')}` +
    `${more > 0 ? ` and ${many(more, 'other way')}` : ''}.`
  );
}
/** The first piece of each alternative that a line holds. */
function heldPieces(line: string, alternatives: string[][]): string[] {
  return alternatives
    .filter((parts) => {
      let from = 0;
      return parts.every((part) => {
        const at = line.indexOf(part, from);
        from = at + part.length;
        return at >= 0;
      });
    })
    .map((parts) => parts[0]!);
}
const OUTPUT_MODES = ['files_with_matches', 'content', 'count'] as const;
type OutputMode = (typeof OUTPUT_MODES)[number];

export const GREP_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    pattern: {
      type: 'string',
      description:
        'Literal text to search for, case-sensitive; `|` and `.*` also work, no other regex.',
    },
    path: {
      type: 'string',
      description:
        'File or directory to search in. Defaults to the current working directory.',
    },
    glob: {
      type: 'string',
      description:
        "File filter, not a regex and not the glob tool. No '/' matches the file name at any depth; '/' matches the path from the search root. Brace expansion is not reliable.",
    },
    output_mode: {
      type: 'string',
      enum: [...OUTPUT_MODES],
      default: 'files_with_matches',
      description:
        "files_with_matches (default): file paths. content: matching lines as '<line>: <text>'. count: '<path>: <n>'.",
    },
    max_count: {
      type: 'integer',
      minimum: 1,
      description: `Cap on matches across all files, ${GREP_DEFAULT_MAX_COUNT} unless set. A hit cap truncates and says so.`,
    },
  },
  required: ['pattern'],
  additionalProperties: false,
};

function includeMatcher(pattern: string): (rel: string) => boolean {
  if (pattern.replaceAll('\\', '/').split('/').includes('..'))
    throw new Error(`Path traversal not allowed in glob pattern '${pattern}'`);
  const anchored = pattern.includes('/');
  const compiled = pattern.replace(/^\/+/, '');
  return (rel) =>
    posix.matchesGlob(anchored ? rel : posix.basename(rel), compiled);
}

function looksLikeRegex(pattern: string): boolean {
  return /\||\.\*|\.\+|\\[.wWdDsSbB(){}[\]|+*?^$]/.test(pattern);
}

function truncate(
  text: string,
  limit: number,
  shown: (text: string) => string = (text) => text,
): string {
  // As the model reads it: a name can be longer than its value
  if (Math.max(text.length, shown(text).length) <= limit) return text;
  const room = Math.max(0, limit - TRUNCATION_GUIDANCE.length - 1);
  let kept = room;
  for (;;) {
    const { length } = shown(text.slice(0, kept));
    if (length <= room) break;
    kept = Math.min(kept - 1, Math.floor((kept * room) / length));
  }
  return `${text.slice(0, wholeUpTo(text, kept, shown))}\n${TRUNCATION_GUIDANCE}`;
}

function inside(root: string, path: string): string | undefined {
  const rel = relative(root, path);
  return rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)
    ? undefined
    : rel;
}

function pathShower(sandbox: Sandbox): (path: string) => string {
  const real = (root: string): string => {
    try {
      return realpathSync(root);
    } catch {
      return root;
    }
  };
  const workspace = real(sandbox.workspace);
  const roots = sandbox.offloadRoot
    ? [real(sandbox.offloadRoot), workspace]
    : [workspace];
  const memory = sandbox.memoryRoot && real(sandbox.memoryRoot);
  return (path) => {
    // The model's own memory, by the name the model has for it
    const kept = memory ? inside(memory, path) : undefined;
    if (kept !== undefined)
      return `/${AUTO_MEMORY_FOLDER}/${kept.split(sep).join('/')}`;
    for (const root of roots) {
      const rel = inside(root, path)?.split(sep);
      // A leading slash means the computer's root to every file tool, but for Circle's own folders.
      // What lies beside those, as the temporary folder of a run, has only its full path.
      if (rel && (root === workspace || isNamedFolder(rel[0])))
        return (root === workspace ? '' : '/') + rel.join('/');
    }
    return path.split(sep).join('/');
  };
}

type Read =
  | { data: Buffer }
  | { skip: SkipReason }
  /** Left out by rule. `as` says what it is, where that and not its absence is why. */
  | { excluded: true; as?: 'a credential file' | 'a binary file' };

// Resolve symlinks only for symlink entries: on Windows per-file realpathSync dominates tree scan time.
export function readSearchableFile(
  sandbox: Sandbox,
  file: string,
  root: string,
  directory: boolean,
): Read {
  try {
    const info = lstatSync(file);
    if (sandbox.isCredentialPath(file))
      return { excluded: true, as: 'a credential file' };
    let data: Buffer;
    if (info.isSymbolicLink()) {
      const real = realpathSync(file);
      if (directory && inside(root, real) === undefined)
        return { excluded: true };
      if (sandbox.isCredentialPath(real))
        return { excluded: true, as: 'a credential file' };
      const target = statSync(real);
      if (target.isDirectory()) return { excluded: true };
      // A pipe would be waited on for good
      if (!target.isFile()) return { skip: 'unreadable' };
      if (target.size > MAX_FILE_BYTES) return { skip: 'too_big' };
      data = readFileSync(real);
    } else {
      if (!info.isFile() && !info.isDirectory()) return { skip: 'unreadable' };
      if (info.size > MAX_FILE_BYTES) return { skip: 'too_big' };
      data = readFileSync(file);
    }
    if (data.includes(0)) return { excluded: true, as: 'a binary file' };
    return { data };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { excluded: true };
    return { skip: 'unreadable' };
  }
}

function decoded(data: Buffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
}

export async function grepSearch(
  sandbox: Sandbox,
  args: Record<string, unknown>,
  signal: AbortSignal,
  shownText?: (text: string) => string,
  named?: ToolContext['named'],
): Promise<string> {
  if (typeof args.pattern !== 'string')
    throw new Error('missing string parameter: pattern');
  const pattern = args.pattern;
  /** The pattern as it is read for `|` and `.*`: one in a secret's value is text. */
  const written = named ? String(named.args.pattern) : pattern;
  const mode = (args.output_mode ?? 'files_with_matches') as OutputMode;
  if (!OUTPUT_MODES.includes(mode))
    throw new Error(
      `output_mode must be one of ${OUTPUT_MODES.join(', ')}, not ${String(mode)}`,
    );
  const cap =
    args.max_count === undefined || args.max_count === null
      ? GREP_DEFAULT_MAX_COUNT
      : Number(args.max_count);
  if (!Number.isInteger(cap) || cap < 1)
    throw new Error('max_count must be a positive integer');
  const matcher =
    typeof args.glob === 'string' && args.glob
      ? includeMatcher(args.glob)
      : undefined;
  const base = sandbox.resolvePath(
    typeof args.path === 'string' && args.path ? args.path : '.',
  );
  const clock = new SearchClock(WALK_LIMITS, signal);
  let files: string[] = [];
  /** The folder holds more than the search went through. */
  let part = false;
  let root = base;
  let directory = false;
  try {
    if (statSync(base).isDirectory()) {
      directory = true;
      root = realpathSync(base);
      ({ files, stopped: part } = await filesUnder(
        '**/*',
        root,
        clock,
        signal,
        true,
      ));
      const kept: string[] = [];
      for (const rel of files) {
        await clock.pause();
        if (!matcher || matcher(rel)) kept.push(join(root, rel));
      }
      files = kept;
    } else files = [base];
  } catch (error) {
    signal.throwIfAborted();
    const code = (error as NodeJS.ErrnoException).code ?? '';
    return notSearched(
      String(args.path || '.'),
      ['ENOENT', 'ENOTDIR'].includes(code)
        ? 'does not exist'
        : 'is not readable',
    );
  }
  const show = pathShower(sandbox);
  /** The lines that match, by file: the number of each and, where they are shown, how. */
  const results = new Map<string, [number, string][]>();
  const counts: Record<SkipReason, number> = {
    too_big: 0,
    not_utf8: 0,
    unreadable: 0,
  };
  let total = 0;
  let room = RESULT_LIMIT + 2 * MAX_SECRET;
  let truncated = false;
  let excluded: string | undefined;
  const search = async (alternatives: string[][]): Promise<void> => {
    // Raw byte pre-filter only works for ASCII patterns because non-ASCII encodings (e.g. GBK) differ from UTF-8 bytes.
    const needles = alternatives.map((parts) => Buffer.from(parts[0]!, 'utf8'));
    const bytesFirst = needles.every((needle) =>
      needle.every((byte) => byte < 0x80),
    );
    for (const reason of SKIP_REASONS) counts[reason] = 0;
    for (const file of files) {
      await clock.pause();
      if (clock.over) {
        part = true;
        return;
      }
      const read = readSearchableFile(sandbox, file, root, directory);
      if ('excluded' in read) {
        excluded = read.as;
        continue;
      }
      if ('skip' in read) {
        counts[read.skip]++;
        continue;
      }
      if (bytesFirst && !needles.some((needle) => read.data.includes(needle)))
        continue;
      const text = decoded(read.data);
      if (text === undefined) {
        counts.not_utf8++;
        continue;
      }
      if (
        !bytesFirst &&
        !alternatives.some((parts) => text.includes(parts[0]!))
      )
        continue;
      const lines = text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      const shown = show(file);
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index]!.replace(/\r$/, '');
        const held = heldPieces(line, alternatives);
        if (!held.length) continue;
        if (total >= cap) {
          truncated = true;
          return;
        }
        if (!results.has(shown)) results.set(shown, []);
        // A copy: a part of a text keeps the whole of it in memory. No more of them than fit
        // into the answer, which has the files in this order
        const row =
          mode === 'content' && room >= 0
            ? Buffer.from(matchedLine(line, held, shownText)).toString()
            : '';
        room -= row.length;
        results.get(shown)!.push([index + 1, row]);
        total++;
      }
    }
  };
  await search([[pattern]]);
  const alternatives = results.size
    ? undefined
    : plainAlternatives(written)?.map((parts) =>
        named ? parts.map(named.fill) : parts,
      );
  if (alternatives) await search(alternatives);
  /** What the search would find if case did not count. */
  const inOtherCase = async (): Promise<string | undefined> => {
    const folded = (alternatives ?? [[pattern]]).map((parts) =>
      parts.map((part) => part.toLowerCase()),
    );
    let lines = 0;
    let found = 0;
    const as = new Set<string>();
    // It reads every file once more
    const until = Date.now() + OTHER_CASE_MS;
    let whole = true;
    for (const file of files) {
      await clock.pause();
      if (Date.now() > until || clock.over) {
        whole = false;
        break;
      }
      const read = readSearchableFile(sandbox, file, root, directory);
      if (!('data' in read)) continue;
      const text = decoded(read.data);
      const lower = text?.toLowerCase();
      if (!text || !lower || !folded.some((parts) => lower.includes(parts[0]!)))
        continue;
      const before = lines;
      for (const line of text.split('\n')) {
        const spelled = spelledIn(line, folded);
        if (spelled === undefined) continue;
        lines++;
        as.add(spelled);
      }
      if (lines > before) found++;
    }
    return lines ? otherCaseNote(lines, found, as, whole) : undefined;
  };
  if (!directory && !results.size) {
    const reason = SKIP_REASONS.find((reason) => counts[reason] > 0);
    if (reason || excluded)
      return (
        notSearched(
          show(base),
          `is ${reason ? SKIP_LABELS[reason] : excluded}`,
        ) +
        (reason === 'too_big'
          ? ' Read the part you need with read_file (offset and limit).'
          : '')
      );
  }
  let body: string;
  const paths = [...results.keys()].sort();
  if (!paths.length) body = 'No matches found';
  else if (mode === 'files_with_matches') body = paths.join('\n');
  else if (mode === 'count')
    body = paths
      .map((path) => `${path}: ${results.get(path)!.length}`)
      .join('\n');
  else {
    const rows: string[] = [];
    // No further than the cut below looks
    let room = RESULT_LIMIT + 2 * MAX_SECRET;
    const add = (row: string) => {
      rows.push(row);
      room -= row.length + 1;
    };
    for (const path of paths) {
      if (room < 0) break;
      add(`${path}:`);
      for (const [line, row] of results.get(path)!) {
        if (room < 0) break;
        add(`  ${line}: ${row}`);
      }
    }
    body = rows.join('\n');
  }
  const notes: string[] = [];
  if (part) notes.push(partNote(clock));
  const missed = notSearchedNote(counts);
  if (missed) notes.push(missed);
  if (truncated) notes.push(GREP_TRUNCATION_NOTE);
  if (alternatives) notes.push(alternativesNote(alternatives));
  else if (!paths.length && looksLikeRegex(written)) notes.push(REGEX_HINT);
  // How a file writes a secret in another case is nearly the secret
  if (
    !paths.length &&
    !named &&
    pattern.toLowerCase() !== pattern.toUpperCase()
  ) {
    const other = await inOtherCase();
    if (other) notes.push(other);
  }
  const after = notes.length ? `\n\n${notes.join('\n\n')}` : '';
  return truncate(body, RESULT_LIMIT - after.length, shownText) + after;
}

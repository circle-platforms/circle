// Matching a file's path against a glob, for the settings and hooks that name files by pattern.
// No import but the path module's: what reads instruction files uses it as well as the hooks.
import { posix, win32 } from 'node:path';

/** Forward slashes, no trailing slash. Windows paths are compared case-insensitively. */
export function normalizeGlobPath(
  path: string,
  platform: NodeJS.Platform,
): string {
  const api = platform === 'win32' ? win32 : posix;
  let text = api.normalize(path).replace(/\\/g, '/');
  if (platform === 'win32') text = text.toLowerCase();
  if (text.length > 1) text = text.replace(/\/+$/, '');
  return text;
}

/** `*` stays inside one segment, `**` crosses segments, `?` is one character of a segment; the whole path has to match. */
export function globRegExp(pattern: string): RegExp {
  let source = '^';
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        source += '(?:.*/)?';
        i += 2;
      } else {
        source += '.*';
        i += 1;
      }
      continue;
    }
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}

/** What a rule's whole list of patterns may come to once its braces are written out. */
export const RULE_PATTERN_BUDGET = { patterns: 1000, bytes: 4 * 1024 * 1024 };

/**
 * The first group of braces that holds a choice: where it starts and ends, and its parts. Read
 * in one pass over the pattern, whatever it is: a brace that nothing closes is a character.
 */
function braceGroup(
  pattern: string,
): { start: number; end: number; parts: string[] } | undefined {
  // The groups that are open at a place, each with the commas of its own level
  const open: { start: number; commas: number[] }[] = [];
  let first: { start: number; end: number; commas: number[] } | undefined;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === '\\') i++;
    else if (char === '{') open.push({ start: i, commas: [] });
    else if (char === ',' && open.length) open.at(-1)!.commas.push(i);
    else if (char === '}' && open.length) {
      const group = open.pop()!;
      // `{a}` is no choice: the braces are the name's own. Of the choices, the one that
      // begins first is written out first
      if (group.commas.length && (!first || group.start < first.start))
        first = { ...group, end: i };
    }
  }
  if (!first) return undefined;
  const parts: string[] = [];
  let from = first.start + 1;
  for (const comma of [...first.commas, first.end]) {
    parts.push(pattern.slice(from, comma));
    from = comma + 1;
  }
  return { start: first.start, end: first.end, parts };
}

/**
 * A pattern with each choice in braces written out: `src/*.{ts,tsx}` is two patterns, and
 * `{a,b}/{c,d}` four. Nothing when that would be more than `room` patterns or bytes: the caller
 * keeps the pattern as it is written.
 */
export function expandBraces(
  pattern: string,
  room: { patterns: number; bytes: number } = RULE_PATTERN_BUDGET,
): string[] | undefined {
  const done: string[] = [];
  const open = [pattern];
  let bytes = 0;
  while (open.length) {
    const next = open.pop()!;
    const group = braceGroup(next);
    if (!group) {
      bytes += Buffer.byteLength(next);
      done.push(next);
      if (done.length > room.patterns || bytes > room.bytes) return undefined;
      continue;
    }
    // Last first, so that what is taken from the end comes out in the order written
    for (let i = group.parts.length - 1; i >= 0; i--)
      open.push(
        next.slice(0, group.start) +
          group.parts[i]! +
          next.slice(group.end + 1),
      );
    if (open.length + done.length > room.patterns) return undefined;
  }
  return done;
}

/**
 * A rule's patterns with their braces written out, within the one budget the whole list shares.
 * A pattern without braces takes nothing of it; one that would go over it stays as it is
 * written, and its braces then stand for themselves, in the name of no file.
 */
export function expandRulePatterns(patterns: readonly string[]): string[] {
  const room = { ...RULE_PATTERN_BUDGET };
  const out: string[] = [];
  // Writing out a pattern that does not fit is work done for nothing, as much as the budget
  // allows each time: after a few such patterns the rest are taken as written
  let misfits = 0;
  for (const pattern of patterns) {
    if (misfits >= 4 || !braceGroup(pattern)) {
      out.push(pattern);
      continue;
    }
    const expanded = expandBraces(pattern, room);
    if (!expanded) {
      misfits++;
      out.push(pattern);
      continue;
    }
    room.patterns -= expanded.length;
    room.bytes -= expanded.reduce(
      (sum, item) => sum + Buffer.byteLength(item),
      0,
    );
    out.push(...expanded);
  }
  return out;
}

/** One place in a name: a character, any one character, one of a set, or any run of characters. */
type Atom =
  | { kind: 'char'; value: string }
  | { kind: 'any' }
  | { kind: 'star' }
  | { kind: 'set'; negated: boolean; items: (string | [string, string])[] };

/** One name of a pattern, between two slashes: its places, or `**` for any folders. */
type Segment = Atom[] | 'folders';

/**
 * The places of one name of a pattern. `*` is any run of characters, `?` one, `[abc]` one of
 * those, `[a-z]` one of a range, `[!a]` one that is not; a backslash makes the next character
 * itself. Nothing for a name that cannot be read: a `[` that no `]` closes, a range that runs
 * backwards, a backslash at the end.
 */
function nameAtoms(
  text: string,
  fold: (char: string) => string,
): Atom[] | undefined {
  const chars = Array.from(text);
  const atoms: Atom[] = [];
  for (let i = 0; i < chars.length;) {
    const char = chars[i]!;
    if (char === '\\') {
      if (i + 1 >= chars.length) return undefined;
      atoms.push({ kind: 'char', value: fold(chars[i + 1]!) });
      i += 2;
    } else if (char === '*') {
      // A run of them inside a name is one
      while (chars[i] === '*') i++;
      atoms.push({ kind: 'star' });
    } else if (char === '?') {
      atoms.push({ kind: 'any' });
      i++;
    } else if (char === '[') {
      let at = i + 1;
      const negated = chars[at] === '!' || chars[at] === '^';
      if (negated) at++;
      const items: (string | [string, string])[] = [];
      let closed = false;
      // `]` first in the brackets is one of the characters
      for (let first = true; at < chars.length; first = false) {
        let item = chars[at]!;
        if (item === ']' && !first) {
          closed = true;
          at++;
          break;
        }
        if (item === '\\') {
          if (at + 1 >= chars.length) return undefined;
          item = chars[++at]!;
        }
        at++;
        // Between two characters a dash makes a range of them
        if (
          chars[at] === '-' &&
          at + 1 < chars.length &&
          chars[at + 1] !== ']'
        ) {
          let last = chars[at + 1]!;
          at += 2;
          if (last === '\\') {
            if (at >= chars.length) return undefined;
            last = chars[at++]!;
          }
          const from = fold(item),
            to = fold(last);
          if (from.codePointAt(0)! > to.codePointAt(0)!) return undefined;
          items.push([from, to]);
        } else items.push(fold(item));
      }
      if (!closed) return undefined;
      atoms.push({ kind: 'set', negated, items });
      i = at;
    } else {
      atoms.push({ kind: 'char', value: fold(char) });
      i++;
    }
  }
  return atoms;
}

function atomTakes(atom: Atom, char: string): boolean {
  if (atom.kind === 'any') return true;
  if (atom.kind === 'char') return atom.value === char;
  if (atom.kind !== 'set') return false;
  const code = char.codePointAt(0)!;
  const found = atom.items.some((item) =>
    typeof item === 'string'
      ? item === char
      : item[0].codePointAt(0)! <= code && code <= item[1].codePointAt(0)!,
  );
  return found !== atom.negated;
}

/**
 * Whether a name is one the places of a pattern's name describe. Each run of characters takes
 * as few as it can and gives more when what follows does not fit: the work grows with the name
 * times the pattern, never faster, whatever the pattern is.
 */
function nameMatches(atoms: readonly Atom[], name: readonly string[]): boolean {
  let atom = 0,
    char = 0,
    star = -1,
    taken = 0;
  while (char < name.length) {
    const here = atoms[atom];
    if (here && here.kind !== 'star' && atomTakes(here, name[char]!)) {
      atom++;
      char++;
    } else if (here?.kind === 'star') {
      star = atom++;
      taken = char;
    } else if (star >= 0) {
      atom = star + 1;
      char = ++taken;
    } else return false;
  }
  while (atoms[atom]?.kind === 'star') atom++;
  return atom === atoms.length;
}

/** One pattern of a rule, read once: its names in order, and whether it names only folders. */
interface RulePattern {
  segments: Segment[];
  folder: boolean;
}

/**
 * One pattern of a rule over a path below the rule's folder. A pattern with no slash but a
 * last one holds at any depth, as `*.md` does; one with a slash, or that begins with one, is
 * from the folder, as `/*.md` and `src/*.ts` are. A name that is `**` stands for any folders,
 * or none before another name. Nothing for a pattern that cannot be read.
 */
function rulePattern(
  pattern: string,
  fold: (char: string) => string,
): RulePattern | undefined {
  let text = pattern.trim();
  let anchored = text.startsWith('/');
  if (anchored) text = text.replace(/^\/+/, '');
  const folder = text.endsWith('/');
  if (folder) text = text.replace(/\/+$/, '');
  if (!text) return undefined;
  // A slash a backslash stands before is still where two names part: no name holds one
  const names = text.split('/').filter(Boolean);
  if (names.length > 1) anchored = true;
  const segments: Segment[] = anchored ? [] : ['folders'];
  for (const name of names) {
    if (/^\*{2,}$/.test(name)) {
      // Several in a row say no more than one
      if (segments.at(-1) !== 'folders') segments.push('folders');
      continue;
    }
    const atoms = nameAtoms(name, fold);
    if (!atoms) return undefined;
    segments.push(atoms);
  }
  return { segments, folder };
}

/**
 * Whether a pattern's names describe a path or a folder above it: a folder the pattern names
 * holds everything under it, and a pattern that names only folders does not name the file.
 */
function pathMatches(
  { segments, folder }: RulePattern,
  names: readonly (readonly string[])[],
): boolean {
  // Each pair of places is looked at once: what was found for it is kept
  const known = new Map<number, boolean>();
  const from = (segment: number, name: number): boolean => {
    // Every name of the pattern is used: on the path itself, or on a folder above it
    if (segment === segments.length)
      return name === names.length ? !folder : name > 0;
    const key = segment * (names.length + 1) + name;
    const kept = known.get(key);
    if (kept !== undefined) return kept;
    const here = segments[segment]!;
    const found =
      here === 'folders'
        ? segment === segments.length - 1
          ? // The last name of a pattern: everything inside, which is at least one name
            name < names.length
          : // No folder here, or one more
            from(segment + 1, name) ||
            (name < names.length && from(segment, name + 1))
        : name < names.length &&
          nameMatches(here, names[name]!) &&
          from(segment + 1, name + 1);
    known.set(key, found);
    return found;
  };
  return from(0, 0);
}

/**
 * Whether a path below a rule's folder is one the rule's `paths` name. The path is relative to
 * that folder, with forward slashes. A pattern that names a folder holds for every file under
 * it; one that cannot be read matches nothing, and the others still hold. File names differ by
 * case only where the system says so: not on Windows or macOS. No pattern, whoever wrote it,
 * makes this slow: nothing here is an expression that tries every way to match.
 */
export function ruleMatcher(
  patterns: readonly string[],
  platform: NodeJS.Platform = process.platform,
): (relative: string) => boolean {
  const insensitive = platform === 'win32' || platform === 'darwin';
  const fold = (char: string): string =>
    insensitive ? char.toLowerCase() : char;
  const tests = expandRulePatterns(patterns)
    .map((pattern) => rulePattern(pattern, fold))
    .filter((test) => test !== undefined);
  return (relative) => {
    const parts = relative.split('/').filter(Boolean);
    if (!parts.length || parts.includes('..')) return false;
    const names = parts.map((part) => Array.from(part, fold));
    return tests.some((test) => pathMatches(test, names));
  };
}

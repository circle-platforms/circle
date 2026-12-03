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

/** The first group of braces that holds a choice, at its outermost level: where it starts and ends, and its parts. */
function braceGroup(
  pattern: string,
): { start: number; end: number; parts: string[] } | undefined {
  for (let start = 0; start < pattern.length; start++) {
    if (pattern[start] === '\\') {
      start++;
      continue;
    }
    if (pattern[start] !== '{') continue;
    const parts: string[] = [];
    let depth = 0;
    let part = '';
    for (let i = start + 1; i < pattern.length; i++) {
      const char = pattern[i]!;
      if (char === '\\' && i + 1 < pattern.length) {
        part += char + pattern[++i];
      } else if (char === '{') {
        depth++;
        part += char;
      } else if (char === '}' && depth > 0) {
        depth--;
        part += char;
      } else if (char === '}') {
        parts.push(part);
        // `{a}` is no choice: the braces are the name's own
        if (parts.length > 1) return { start, end: i, parts };
        break;
      } else if (char === ',' && depth === 0) {
        parts.push(part);
        part = '';
      } else part += char;
    }
  }
  return undefined;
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
  for (const pattern of patterns) {
    if (!braceGroup(pattern)) {
      out.push(pattern);
      continue;
    }
    const expanded = expandBraces(pattern, room);
    if (!expanded) {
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

const literal = (char: string): string =>
  char.replace(/[.+^${}()|[\]\\*?/-]/g, '\\$&');
/** A character as itself inside brackets. */
const classLiteral = (char: string): string =>
  /[\\\][^-]/.test(char) ? '\\' + char : char;

/**
 * One pattern of a rule as an expression over a path below the rule's folder, written with
 * forward slashes: the path itself, or a folder above it. A pattern with no slash but a last
 * one holds at any depth, as `*.md` does; one with a slash, or that begins with one, is from
 * the folder, as `/*.md` and `src/*.ts` are. `*` stays within a name, `**` crosses folders, `?`
 * is one character, `[abc]` one of those. Nothing for a pattern that cannot be read: a `[` that
 * no `]` of the same name closes.
 */
function rulePattern(
  pattern: string,
  insensitive: boolean,
): { test: RegExp; folder: boolean } | undefined {
  let text = pattern.trim();
  let anchored = text.startsWith('/');
  if (anchored) text = text.replace(/^\/+/, '');
  const folder = text.endsWith('/');
  if (folder) text = text.replace(/\/+$/, '');
  if (!text) return undefined;
  if (text.includes('/')) anchored = true;
  let source = '';
  for (let i = 0; i < text.length;) {
    const char = text[i]!;
    if (char === '\\') {
      if (i + 1 >= text.length) return undefined;
      source += literal(text[i + 1]!);
      i += 2;
    } else if (char === '*') {
      let end = i;
      while (text[end] === '*') end++;
      const whole =
        end - i > 1 &&
        (i === 0 || text[i - 1] === '/') &&
        (end === text.length || text[end] === '/');
      if (!whole) {
        source += '[^/]*';
        i = end;
      } else if (end === text.length) {
        source += '.*';
        i = end;
      } else {
        // `**/`: any folders, or none
        source += '(?:.*/)?';
        i = end + 1;
      }
    } else if (char === '?') {
      source += '[^/]';
      i++;
    } else if (char === '[') {
      // `]` first in the brackets is one of the characters, as is whatever follows a backslash
      let end = i + 1;
      if (text[end] === '!' || text[end] === '^') end++;
      if (text[end] === ']') end++;
      while (end < text.length && text[end] !== ']' && text[end] !== '/') {
        if (text[end] === '\\') end++;
        end++;
      }
      if (text[end] !== ']') return undefined;
      let body = text.slice(i + 1, end);
      const negated = body.startsWith('!') || body.startsWith('^');
      if (negated) body = body.slice(1);
      let set = '';
      for (let at = 0; at < body.length; at++) {
        const item = body[at]!;
        if (item === '\\' && at + 1 < body.length)
          set += classLiteral(body[++at]!);
        // Between two characters it makes a range of them
        else if (item === '-' && at > 0 && at < body.length - 1) set += '-';
        else set += classLiteral(item);
      }
      source += `(?!/)[${negated ? '^' : ''}${set}]`;
      i = end + 1;
    } else {
      source += literal(char);
      i++;
    }
  }
  try {
    return {
      test: new RegExp(
        `^${anchored ? '' : '(?:.*/)?'}${source}$`,
        insensitive ? 'i' : '',
      ),
      folder,
    };
  } catch {
    // A range that runs backwards, as `[z-a]`: no bracket expression
    return undefined;
  }
}

/**
 * Whether a path below a rule's folder is one the rule's `paths` name. The path is relative to
 * that folder, with forward slashes. A pattern that names a folder holds for every file under
 * it; one that cannot be read matches nothing, and the others still hold. File names differ by
 * case only where the system says so: not on Windows or macOS.
 */
export function ruleMatcher(
  patterns: readonly string[],
  platform: NodeJS.Platform = process.platform,
): (relative: string) => boolean {
  const insensitive = platform === 'win32' || platform === 'darwin';
  const tests = expandRulePatterns(patterns)
    .map((pattern) => rulePattern(pattern, insensitive))
    .filter((test) => test !== undefined);
  return (relative) => {
    const names = relative.split('/').filter(Boolean);
    if (!names.length || names.includes('..')) return false;
    const whole = names.join('/');
    return tests.some(({ test, folder }) => {
      if (!folder && test.test(whole)) return true;
      // A folder the pattern names holds everything under it
      for (let depth = names.length - 1; depth > 0; depth--)
        if (test.test(names.slice(0, depth).join('/'))) return true;
      return false;
    });
  };
}

import { join } from 'node:path';
import { displayed, stringWidth } from './ink/string_width.js';
import { circleHome } from './paths.js';
import type { Message } from './types.js';
import {
  isRecord,
  readJson,
  VARIABLE_NAME,
  writePrivateJson,
} from './settings.js';

export const SECRETS_FILE = 'secrets.json';
export const secretsPath = (home = circleHome()): string =>
  join(home, SECRETS_FILE);

export function loadSecrets(home = circleHome()): Record<string, string> {
  let raw: unknown;
  try {
    raw = readJson(secretsPath(home));
  } catch {
    return {};
  }
  const entries = isRecord(raw) && isRecord(raw.secrets) ? raw.secrets : {};
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([name, value]) =>
        VARIABLE_NAME.test(name) &&
        typeof value === 'string' &&
        value.length > 0,
    ),
  ) as Record<string, string>;
}
export const secretNames = (home = circleHome()): string[] =>
  Object.keys(loadSecrets(home)).sort();

export function saveSecret(home: string, name: string, value: string): void {
  if (!VARIABLE_NAME.test(name))
    throw new Error(
      'a secret name is capital letters, digits and _, starting with a letter',
    );
  if (!value) throw new Error('enter the value');
  writePrivateJson(secretsPath(home), {
    secrets: { ...loadSecrets(home), [name]: value },
  });
}
export function removeSecret(home: string, name: string): boolean {
  const secrets = loadSecrets(home);
  if (!(name in secrets)) return false;
  delete secrets[name];
  writePrivateJson(secretsPath(home), { secrets });
  return true;
}

const reference = (names: string[]): RegExp | undefined => {
  if (!names.length) return undefined;
  const alt = [...names].sort((a, b) => b.length - a.length).join('|');
  return new RegExp(`(?:%(${alt})%|\\$\\{(?:secret:)?(${alt})\\})`, 'g');
};
export function expandVariables<T>(
  value: T,
  values: Record<string, string>,
  used = new Set<string>(),
  pattern = reference(
    Object.keys(values).filter((name) => values[name]!.length > 0),
  ),
): T {
  if (!pattern) return value;
  if (typeof value === 'string')
    return value.replace(
      pattern,
      (_whole, percentName?: string, braceName?: string) => {
        const name = percentName ?? braceName!;
        used.add(name);
        return values[name]!;
      },
    ) as T;
  if (Array.isArray(value))
    return value.map((item) =>
      expandVariables(item, values, used, pattern),
    ) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        expandVariables(item, values, used, pattern),
      ]),
    ) as T;
  return value;
}
/**
 * The names among `names` that a value refers to, as `%NAME%`, `${NAME}` or `${secret:NAME}` anywhere in it: the
 * secrets `expandVariables` would put a value in for, found without any value.
 */
export function secretsNamedIn(
  value: unknown,
  names: readonly string[],
): string[] {
  const used = new Set<string>();
  expandVariables(
    value,
    Object.fromEntries(names.map((name) => [name, name])),
    used,
  );
  return [...used];
}
/**
 * The names among `names` that the values of `args` refer to, leaving out the arguments called `except`: where else than in
 * those a call puts a secret in.
 */
export function secretsNamedOutside(
  args: Record<string, unknown>,
  except: readonly string[],
  names: readonly string[],
): string[] {
  return secretsNamedIn(
    Object.fromEntries(
      Object.entries(args).filter(([key]) => !except.includes(key)),
    ),
    names,
  );
}
export function replaceLongest(
  text: string,
  pairs: Iterable<readonly [string, string]>,
  replaced?: (needle: string, replacement: string) => void,
): string {
  const needles = [...pairs]
    .filter(([needle]) => needle && text.includes(needle))
    .sort(([a], [b]) => b.length - a.length);
  if (!needles.length) return text;
  const taken = new Uint8Array(text.length);
  const found: [number, number, string][] = [];
  for (const [needle, replacement] of needles)
    for (let at = text.indexOf(needle); at !== -1;) {
      const end = at + needle.length;
      if (taken.subarray(at, end).includes(1)) {
        at = text.indexOf(needle, at + 1);
        continue;
      }
      taken.fill(1, at, end);
      found.push([at, end, replacement]);
      replaced?.(needle, replacement);
      at = text.indexOf(needle, end);
    }
  found.sort(([a], [b]) => a - b);
  let shown = '';
  let from = 0;
  for (const [start, end, replacement] of found) {
    shown += text.slice(from, start) + replacement;
    from = end;
  }
  return shown + text.slice(from);
}
/** A text as it stands in a JSON string. */
const inJson = (text: string): string => JSON.stringify(text).slice(1, -1);
/**
 * A value as it stands in a text: without the blanks at its ends, which hide nothing and which a
 * text often does not have, with its tabs and line ends as a screen gives them, and each as JSON
 * writes it.
 */
function forms(saved: string): string[] {
  const value = saved.trim();
  if (!value) return [];
  const seen = [
    value,
    value.replaceAll('\t', '    '),
    value.replace(/\r?\n/g, '\r\n'),
  ];
  return [...new Set([...seen, ...seen.map(inJson)])];
}
export function redactSecrets(
  text: string,
  secrets: Record<string, string> | [string, string][],
  /** How a value can stand there. */
  as = forms,
): string {
  return replaceLongest(
    text,
    (Array.isArray(secrets) ? secrets : Object.entries(secrets)).flatMap(
      ([name, value]) => as(value).map((form) => [form, `%${name}%`] as const),
    ),
  );
}
/**
 * As `redactSecrets`, for a text whose names are given their values back: only a value just as it
 * was saved reads as its name, since that is what the name is given.
 */
export const redactWhole = (
  text: string,
  secrets: Record<string, string>,
): string => redactSecrets(text, secrets, (value) => [value]);
/** Minimum boundary lookahead used when slicing text around a secret redaction (not a secret length cap). */
export const SECRET_BOUNDARY_LOOKAHEAD = 4096;
const secretCharLookahead = new WeakMap<
  (...args: any[]) => string,
  () => number | undefined
>();
const secretByteLookahead = new WeakMap<
  (...args: any[]) => string,
  () => number | undefined
>();
/** Registers dynamic secret lookahead callbacks on a redaction function. */
export function withSecretLookahead<T extends (...args: any[]) => string>(
  shown: T,
  charLength: () => number | undefined,
  byteLength: () => number | undefined = () => {
    const chars = charLength();
    return chars === undefined ? undefined : chars * 3;
  },
): T {
  secretCharLookahead.set(shown, charLength);
  secretByteLookahead.set(shown, byteLength);
  return shown;
}
/** Dynamic UTF-16 length lookahead for a redaction function, or undefined when unknown. */
export const secretLookahead = (
  shown: (...args: any[]) => string,
): number | undefined => secretCharLookahead.get(shown)?.();
/** Dynamic UTF-8 byte length lookahead for a redaction function, or undefined when unknown. */
export const secretByteLookaheadOf = (
  shown: (...args: any[]) => string,
): number | undefined => secretByteLookahead.get(shown)?.();
/** Identity redactor annotated with zero secret lookahead. */
export const identityShown = withSecretLookahead(
  (text: string): string => text,
  () => 0,
  () => 0,
);
/** Longest redacted form length across all given secret values, in UTF-16 code units. */
export function maxSecretValueLength(
  secrets: Record<string, string> | readonly (readonly [string, string])[],
): number {
  let max = 0;
  const entries = Array.isArray(secrets) ? secrets : Object.entries(secrets);
  for (const [, value] of entries) {
    if (value.length > max) max = value.length;
    for (const form of forms(value)) if (form.length > max) max = form.length;
  }
  return max;
}
/** Longest redacted form length across all given secret values, in UTF-8 bytes. */
export function maxSecretByteLength(
  secrets: Record<string, string> | readonly (readonly [string, string])[],
): number {
  let max = 0;
  const entries = Array.isArray(secrets) ? secrets : Object.entries(secrets);
  for (const [, value] of entries) {
    const rawBytes = Buffer.byteLength(value, 'utf8');
    if (rawBytes > max) max = rawBytes;
    for (const form of forms(value)) {
      const bytes = Buffer.byteLength(form, 'utf8');
      if (bytes > max) max = bytes;
    }
  }
  return max;
}
function reachFor(shown: (text: string) => string, textLength: number): number {
  const maxLen = secretLookahead(shown);
  if (maxLen === undefined) return textLength;
  return Math.max(SECRET_BOUNDARY_LOOKAHEAD, maxLen);
}
/**
 * `text` from `start` to `end` as `shown` gives it. A value that reaches over an end is found
 * whole, and its name stands there: cut first, a part of it would be read.
 */
export function shownPart(
  text: string,
  start: number,
  end: number,
  shown: (text: string) => string,
): string {
  const reach = reachFor(shown, text.length);
  const from = Math.max(0, start - reach);
  const to = Math.min(text.length, end + reach);
  const around = text.slice(from, to);
  if (shown(around) === around) return text.slice(start, end);
  const read = (text: string) => displayed(shown(text));
  const all = read(around);
  const first = read(text.slice(from, wholeUpTo(text, start, shown))).length;
  for (let at = end; ;) {
    const after = read(text.slice(at, to));
    let same = 0;
    while (same < after.length && after.at(-1 - same) === all.at(-1 - same))
      same++;
    if (same === after.length)
      return all.slice(first, Math.max(first, all.length - same));
    at = Math.min(to, at + after.length - same);
  }
}
/** The last place up to `at` where `text` can be cut without cutting a value in two. */
export function wholeUpTo(
  text: string,
  at: number,
  shown: (text: string) => string,
): number {
  if (at >= text.length) return text.length;
  const reach = reachFor(shown, text.length);
  const from = Math.max(0, at - reach);
  const near = text.slice(from, at + reach);
  if (shown(near) === near) return at;
  const read = (text: string) => displayed(shown(text));
  const around = read(near);
  // Until what is before it reads alone as it does in the whole: a shorter value can stand in a longer one that is cut
  for (;;) {
    const before = read(text.slice(from, at));
    let same = 0;
    while (same < before.length && before[same] === around[same]) same++;
    if (same === before.length) return at;
    at = Math.max(from, at - (before.length - same));
  }
}
/**
 * Each text as `shown` gives it alone, asked for all of them at once: every call looks first
 * whether the secrets have changed, which for many short texts is most of the work.
 */
export function shownEach(
  texts: readonly string[],
  shown: (text: string) => string,
): string[] {
  // One with control codes can be shown without them all, and the texts are told apart by a NUL
  const alone = (text: string) => /[\0\x08\x1b]/.test(text);
  const plain = texts.filter((text) => !alone(text));
  const parts = plain.length ? shown(plain.join('\0')).split('\0') : [];
  // A value with a NUL in it was found over the end of a text
  if (parts.length !== plain.length) return texts.map((text) => shown(text));
  let at = 0;
  return texts.map((text) => (alone(text) ? shown(text) : parts[at++]!));
}
/** What a redactor has put a name in the place of: the text that stood there, and the value it stood for. */
export interface Redacted {
  name: string;
  text: string;
  value: string;
}
/** `text` with what was redacted put back: as JSON writes it where the whole of the text is JSON. */
export function restoreRedacted(
  text: string,
  redacted: ReadonlyMap<string, Redacted>,
): string {
  let json = true;
  try {
    JSON.parse(text);
  } catch {
    json = false;
  }
  return restoreSecrets(
    text,
    Object.fromEntries(
      [...redacted].map(([name, { text, value }]) => {
        const plain = text === inJson(value) ? value : text;
        return [name, json ? inJson(plain) : plain];
      }),
    ),
  );
}
/**
 * The values put back where a redactor wrote names: `%NAME%` alone, since `${NAME}` in a
 * person's own command is the shell's. A value typed as it is stays, also with a name in it.
 */
export function restoreSecrets(
  text: string,
  secrets: Record<string, string>,
): string {
  return replaceLongest(
    text,
    Object.entries(secrets).flatMap(
      ([name, value]) =>
        [
          [`%${name}%`, value],
          [value, value],
        ] as const,
    ),
  );
}
const WORD = /[\p{L}\p{N}\p{M}_]/u;
export function standsIn(text: string, value: string): boolean {
  if (!value) return false;
  for (
    let at = text.indexOf(value);
    at !== -1;
    at = text.indexOf(value, at + 1)
  ) {
    const before = [...text.slice(Math.max(0, at - 2), at)].at(-1) ?? '';
    const after = [...text.slice(at + value.length, at + value.length + 2)][0];
    if (!WORD.test(before) && !WORD.test(after ?? '')) return true;
  }
  return false;
}
function strings(value: unknown, into: string[]): void {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, into);
  else if (value && typeof value === 'object')
    for (const item of Object.values(value)) strings(item, into);
}
// Circle sends a goal's and a loop's prompt, but the person wrote it
const OWN_WORDS = new Set([undefined, 'goal', 'loop', 'goal-note']);
/** What the person wrote of a message: of a note on the goal its text, and not why it is paused. */
function ownWords({ internal, content }: Message): string {
  if (internal !== 'goal-note') return content;
  return content.slice(
    content.lastIndexOf('<goal>\n') + '<goal>\n'.length,
    content.lastIndexOf('\n</goal>'),
  );
}
export function written(messages: readonly Message[]): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    if (!OWN_WORDS.has(message.internal) || message.shell) continue;
    if (message.role === 'user') lines.push(ownWords(message));
    else if (message.role === 'assistant') {
      lines.push(message.content);
      for (const call of message.tool_calls ?? []) strings(call.args, lines);
    }
  }
  return lines;
}
/**
 * Where `value` ends that begins at `at`: it may go on in the next row after any character, and
 * a blank at the edge is in no row. -1 where it does not stand there.
 */
function endInRows(text: string, at: number, value: string): number {
  for (const char of value)
    if (text.startsWith(char, at)) at += char.length;
    else if (text[at] === '\n' && text.startsWith(char, at + 1))
      at += 1 + char.length;
    else if (char !== ' ' || text[at] !== '\n') return -1;
  return at;
}
/** A shorter value can stand over two rows by chance, as the numbers of a table do. */
const CHANCE = 8;
/** A row this wide can end where the screen's edge was before its size changed. */
const LONG_ROW = 40;
/** Whether what stands at the end of a row may go on in the next one: the row reached the screen's edge. */
function reachedEdge(
  text: string,
  end: number,
  cols: number,
  value: string,
): boolean {
  const start = text.lastIndexOf('\n', end - 1) + 1;
  const width = stringWidth(text.slice(start, end));
  // One column short where a wide character did not fit
  if (width >= cols - 1) return true;
  if (value.length < CHANCE) return false;
  // Drawn by the shell on a wider or a narrower screen; made narrower, the screen has wrapped the row again
  const above = text.slice(0, Math.max(0, start - 1));
  return (
    width >= LONG_ROW ||
    stringWidth(above.slice(above.lastIndexOf('\n') + 1)) >= cols - 1
  );
}
/** A place in a text that reads as a secret's name. */
interface Part {
  at: number;
  end: number;
  put: string;
}
/** Where the edge of the screen broke `values` over the rows of a text, value by value. */
function brokenParts(
  text: string,
  values: [name: string, value: string][],
  cols: number,
): Part[] {
  const found: Part[] = [];
  for (const [name, value] of values) {
    const first = Array.from(value)[0]!;
    for (
      let at = text.indexOf(first);
      at !== -1;
      at = text.indexOf(first, at + 1)
    ) {
      const end = endInRows(text, at, value);
      if (end < 0) continue;
      const edge = text.indexOf('\n', at);
      if (edge !== -1 && edge < end && reachedEdge(text, edge, cols, value))
        found.push({ at, end, put: `%${name}%` });
    }
  }
  return found;
}
/** What each row that `parts` stand in has of them, by the row's own text. */
function partsOfRows(text: string, parts: Part[]): Map<string, Part[]> {
  const rows = new Map<string, Part[]>();
  for (const { at, end } of parts)
    for (let from = text.lastIndexOf('\n', at) + 1; from < end;) {
      const next = text.indexOf('\n', from);
      const to = next === -1 ? text.length : next;
      const row = text.slice(from, to).trim();
      const start = to - text.slice(from, to).trimStart().length;
      // A few characters are a line by themselves too easily, such as a count
      if (row.length > 3)
        rows.set(
          row,
          parts
            .filter((part) => part.at < to && part.end > from)
            .map((part) => ({
              at: Math.max(start, part.at) - start,
              end: Math.min(to, part.end) - start,
              put: part.put,
            })),
        );
      from = to + 1;
    }
  return rows;
}
/** `text` with its parts put in. One that lies in another is a part of that, which is given first where they begin together. */
function putIn(text: string, parts: Part[]): string {
  let out = '';
  let from = 0;
  for (const { at, end, put } of parts.toSorted((a, b) => a.at - b.at))
    if (end > from) {
      out += text.slice(from, Math.max(from, at)) + put;
      from = end;
    }
  return out + text.slice(from);
}
/** What a console's result shows of its screen, whose edge can break a value over several rows. */
export interface ScreenRows {
  cols: number;
  /** The rows shown and the ones above them: a value can begin there. */
  rows: string;
}
/** Before the row a wait on a console ended on, in its result. */
export const ENDED_ON = ' on the line: ';
export type Redactor = ReturnType<typeof secretRedactor>;
export function secretRedactor(
  secrets: () => Record<string, string>,
  variables: () => Record<string, string> = () => ({}),
) {
  let seenMaxChars = 0;
  let seenMaxBytes = 0;
  const redact = (
    text: string,
    used: Record<string, string> = {},
    known?: () => readonly string[],
    /** The text shows this screen. */
    screen?: ScreenRows,
    redacted?: (one: Redacted) => void,
  ): string => {
    const usedChars = maxSecretValueLength(used);
    if (usedChars > seenMaxChars) seenMaxChars = usedChars;
    const usedBytes = maxSecretByteLength(used);
    if (usedBytes > seenMaxBytes) seenMaxBytes = usedBytes;
    // Only redact secret values that this call actually substituted; never turn
    // unrelated case material or execution records into %NAME%.
    const active: [string, string][] = [];
    for (const [name, saved] of Object.entries(used)) {
      const value = saved.trim();
      if (value && !active.some(([n, v]) => n === name && v === value))
        active.push([name, value]);
    }
    if (!active.length) return text;
    const now = secrets();
    const plain = new Set(
      Object.values(variables()).map((value) => value.trim()),
    );
    // Of two names for one value, the one that has it now comes first
    const old = ([name, value]: [string, string]) =>
      +(now[name]?.trim() !== value);
    const hidden = (within: (value: string) => boolean) => {
      const found = active
        .filter(([, value]) => !plain.has(value) && within(value))
        .sort((a, b) => old(a) - old(b));
      if (!found.length || !known) return found;
      const lines = known();
      return found.filter(
        ([, value]) => !lines.some((line) => standsIn(line, value)),
      );
    };
    const hide = (text: string): string => {
      const found = hidden((value) =>
        forms(value).some((form) => text.includes(form)),
      );
      if (!found.length) return text;
      return replaceLongest(
        text,
        [
          ...found.flatMap(([name, value]) =>
            forms(value).map((form) => [form, `%${name}%`] as const),
          ),
          // A name that stands there stays whole: a value can be a part of it
          ...active.map(([name]) => [`%${name}%`, `%${name}%`] as const),
        ],
        redacted &&
          ((text, put) => {
            const one = found.find(
              ([name, value]) =>
                put === `%${name}%` && forms(value).includes(text),
            );
            if (one) redacted({ name: one[0], text, value: one[1] });
          }),
      );
    };
    if (screen) {
      const bare = (text: string) => text.replace(/\s/g, '');
      const flat = bare(`${screen.rows}\n${text}`);
      // The longest first: a shorter one can be a part of it
      const broken = hidden((value) => flat.includes(bare(value))).sort(
        ([, a], [, b]) => b.length - a.length,
      );
      const parts = brokenParts(text, broken, screen.cols);
      // One row of a value can stand alone: the first one shown, the one at the cursor, or one a wait ended on
      const rows = partsOfRows(
        screen.rows,
        brokenParts(screen.rows, broken, screen.cols),
      );
      let passed = 0;
      for (const line of text.split('\n')) {
        const ended = line.lastIndexOf(ENDED_ON);
        const row = ended < 0 ? line : line.slice(ended + ENDED_ON.length);
        const start = passed + line.length - row.trimStart().length;
        for (const { at, end, put } of rows.get(row.trim()) ?? [])
          parts.push({ at: start + at, end: start + end, put });
        passed += line.length + 1;
      }
      text = putIn(text, parts);
    }
    const shown = hide(text);
    if (!/[\x1b\x08]/.test(text)) return shown;
    // A pager and a marked match write codes in the middle of a value: then the text goes without
    // them. Read from the text itself, where a longer value still stands whole
    const again = hide(displayed(text));
    return again === displayed(shown) ? shown : again;
  };
  return withSecretLookahead(
    redact,
    () => Math.max(seenMaxChars, maxSecretValueLength(secrets())),
    () => Math.max(seenMaxBytes, maxSecretByteLength(secrets())),
  );
}
export const onlyReferences = (text: string, names: string[]): boolean => {
  const pattern = reference(names);
  return !!text && !!pattern && text.replace(pattern, '') === '';
};

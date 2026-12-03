// The files an instruction file brings in with `@path`: found in its text outside code, read
// with it, and the files they bring in after them.
import {
  closeSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { DEFAULT_CREDENTIAL_FILES, matchPattern } from './file_patterns.js';
import { fileIdentity, readCapped, type CappedText } from './memory_sources.js';
import { canonicalPath } from './paths.js';

/** An imported file may import others, this many times over: the file itself is not counted. */
export const IMPORT_DEPTH = 4;

/**
 * A line with its code spans blanked: a run of backticks up to the next run of the same length.
 * A run that nothing closes is text. Read from left to right, once: a line of nothing but
 * backticks is no more work than any other.
 */
function withoutCodeSpans(line: string): string {
  if (!line.includes('`')) return line;
  let out = '';
  for (let i = 0; i < line.length;) {
    if (line[i] !== '`') {
      out += line[i++];
      continue;
    }
    let open = i;
    while (line[open] === '`') open++;
    const ticks = open - i;
    let close = -1;
    for (let at = open; at < line.length;) {
      if (line[at] !== '`') {
        at++;
        continue;
      }
      let end = at;
      while (line[end] === '`') end++;
      if (end - at === ticks) {
        close = end;
        break;
      }
      at = end;
    }
    if (close < 0) {
      out += line.slice(i, open);
      i = open;
    } else {
      out += ' '.repeat(close - i);
      i = close;
    }
  }
  return out;
}

/**
 * The paths a text imports, as they are written: `@path` where it begins a word, outside fenced
 * code and code spans. A path ends at the first space; a space that belongs to it is written
 * with a backslash before it. One in quotes is not an import.
 */
export function importPaths(text: string): string[] {
  const paths: string[] = [];
  let fence: { mark: string; length: number } | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    const fenced = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (
        fenced &&
        fenced[1]![0] === fence.mark &&
        fenced[1]!.length >= fence.length &&
        !fenced[2]!.trim()
      )
        fence = undefined;
      continue;
    }
    if (fenced) {
      fence = { mark: fenced[1]![0]!, length: fenced[1]!.length };
      continue;
    }
    for (const match of withoutCodeSpans(line).matchAll(
      /(?<!\S)@((?:\\ |[^\s`"'])+)/g,
    ))
      paths.push(match[1]!.replace(/\\ /g, ' '));
  }
  return paths;
}

/**
 * Whether a file's name is one Circle keeps the model from reading whatever names it: a
 * credential file, by Circle's own list. A runtime gives its sandbox's check in place of this
 * one, which also knows the names the person added.
 */
export function credentialFileName(
  path: string,
  platform: string = process.platform,
): boolean {
  const name = path.replace(/\\/g, '/').split('/').at(-1)!;
  return DEFAULT_CREDENTIAL_FILES.some((pattern) =>
    matchPattern(pattern, name, platform === 'win32'),
  );
}

/**
 * Whether a path is written as one on another machine: on Windows a share (`\\\\server\\share`),
 * elsewhere a path under `/net` or `/Network`. Looking at such a path already reaches out to the
 * machine it names, with the person's name, so no import and no link is followed there. What
 * Windows keeps on this machine under two slashes is not such a path: a device, a drive by its
 * long name, the files of its Linux subsystem. Neither is a relative path inside a share the
 * person works in: it is not written that way.
 */
export function networkPath(
  written: string,
  platform: string = process.platform,
): boolean {
  if (platform === 'win32')
    return (
      /^[\\/]{2}/.test(written) &&
      !/^[\\/]{2}(?:wsl\$|wsl\.localhost)(?:[\\/]|$)/i.test(written) &&
      (!/^[\\/]{2}[?.](?:[\\/]|$)/.test(written) ||
        /^[\\/]{2}[?.][\\/]UNC(?:[\\/]|$)/i.test(written))
    );
  return /^\/(?:net|Network)(?:\/|$)/.test(written);
}

/** Whether a path is a link that leads to another machine, through other links or by itself. */
export function linkToNetwork(
  path: string,
  platform: string = process.platform,
): boolean {
  let at = path;
  for (let hop = 0; hop < 8; hop++) {
    let target: string;
    try {
      if (!lstatSync(at).isSymbolicLink()) return false;
      target = readlinkSync(at);
    } catch {
      return false;
    }
    if (networkPath(target, platform)) return true;
    at = resolve(dirname(at), target);
  }
  return false;
}

/** Whether a file is text by its start: one with a zero byte in it is not read into a prompt. */
function looksLikeText(path: string): boolean {
  try {
    const file = openSync(path, 'r');
    try {
      const start = Buffer.alloc(4096);
      const read = readSync(file, start, 0, start.length, 0);
      return !start.subarray(0, read).includes(0);
    } finally {
      closeSync(file);
    }
  } catch {
    return false;
  }
}

function within(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export interface ImportRules {
  /** The folder a session works in: an import a project's file makes to a place outside it is an external one. */
  workspace: string;
  /** In place of the machine's home, for `@~/…`. */
  userHome?: string;
  /** The files the prompt already has: none is taken again, and the ones read are added. */
  seen: Set<string>;
  /** The files the settings leave out. */
  excluded?: (path: string) => boolean;
  /** Whether a path is a credential file by its name: the sandbox's check, or Circle's own list without one. */
  credential?: (path: string) => boolean;
  /** Whether a project's files may import from outside the workspace: the person's answer for this project. */
  external: boolean;
  /** Told of each import outside the workspace that was not read for want of that answer. */
  held?: (path: string) => void;
  /** The line a cut file ends with, in place of the usual one. */
  cut?: string;
}

/** A file an instruction file imports, with the file that names it. */
export interface ImportedFile {
  path: string;
  file: CappedText;
  parent: string;
}

/**
 * The files `text`, the text of the instruction file at `path`, imports, each followed by the ones
 * it imports itself. A relative path is from the folder of the file that writes it. `own` is true
 * for a file of the person's own, whose imports may lead anywhere; a project's file imports from
 * outside the workspace only when the person agreed to that for the project. A file that is
 * already in the prompt, is left out by the settings, has a credential file's name or is not text
 * is not imported, and neither is anything that is not a file.
 */
export function readImports(
  path: string,
  text: string,
  own: boolean,
  rules: ImportRules,
  depth = 1,
): ImportedFile[] {
  if (depth > IMPORT_DEPTH) return [];
  const home = rules.userHome ?? homedir();
  const credential = rules.credential ?? credentialFileName;
  let workspace: string;
  try {
    workspace = canonicalPath(rules.workspace);
  } catch {
    workspace = resolve(rules.workspace);
  }
  const found: ImportedFile[] = [];
  for (const written of importPaths(text)) {
    // As written, or without the punctuation of the sentence it ends
    for (const candidate of new Set([
      written,
      written.replace(/[.,;:!?)\]}]+$/, ''),
    ])) {
      if (!candidate || networkPath(candidate)) continue;
      const target =
        candidate === '~'
          ? home
          : candidate.startsWith('~/') || candidate.startsWith('~\\')
            ? join(home, candidate.slice(2))
            : resolve(dirname(path), candidate);
      if (linkToNetwork(target)) continue;
      const identity = fileIdentity(target);
      if (!identity) continue;
      if (rules.seen.has(identity)) break;
      if (rules.excluded?.(target)) {
        rules.seen.add(identity);
        break;
      }
      let real: string;
      try {
        real = canonicalPath(target);
      } catch {
        break;
      }
      // By the name it is written under and by the name of the file a link leads to
      if (credential(target) || credential(real) || !looksLikeText(target))
        break;
      if (!own && !within(workspace, real) && !rules.external) {
        rules.held?.(target);
        break;
      }
      let file: CappedText;
      try {
        file = readCapped(
          target,
          undefined,
          rules.cut ? { cut: rules.cut } : {},
        );
      } catch {
        break;
      }
      rules.seen.add(identity);
      found.push({ path: target, file, parent: path });
      found.push(...readImports(target, file.text, own, rules, depth + 1));
      break;
    }
  }
  return found;
}

// The files an instruction file brings in with `@path`: found in its text outside code, read
// with it, and the files they bring in after them.
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  admitFile,
  insideOf,
  networkPath,
  type Gate,
  type Owner,
} from './instruction_access.js';
import { readCapped, type CappedText } from './memory_sources.js';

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

export interface ImportRules {
  /** What decides whether a file is read: see instruction_access.ts. */
  gate: Gate;
  /** In place of the machine's home, for `@~/…`. */
  userHome?: string;
  /** The files the prompt already has: none is taken again, and the ones read are added. */
  seen: Set<string>;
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
 * it imports itself. A relative path is from the folder of the file that writes it. `owner` says
 * whose the importing file is: a file of the person's own imports from anywhere, a project's
 * file from the workspace, and from outside it only when the person agreed to that for the
 * project. A file
 * that is already in the prompt, is left out by the settings, has a credential file's name or is
 * not text is not imported, and neither is anything that is not a file or is on another machine.
 */
export function readImports(
  path: string,
  text: string,
  owner: Owner,
  rules: ImportRules,
  depth = 1,
): ImportedFile[] {
  if (depth > IMPORT_DEPTH) return [];
  const home = rules.userHome ?? homedir();
  const found: ImportedFile[] = [];
  for (const written of importPaths(text)) {
    // As written, or without the punctuation of the sentence it ends
    for (const candidate of new Set([
      written,
      written.replace(/[.,;:!?)\]}]+$/, ''),
    ])) {
      // A path written as one on another machine is not looked at, whatever is there
      if (!candidate || networkPath(candidate, rules.gate.platform)) continue;
      const target =
        candidate === '~'
          ? home
          : candidate.startsWith('~/') || candidate.startsWith('~\\')
            ? join(home, candidate.slice(2))
            : resolve(dirname(path), candidate);
      const admitted = admitFile(target, rules.gate, { own: owner.own });
      if (!admitted.ok) {
        // Nothing of that name: the same without the sentence's punctuation may be a file
        if (admitted.why === 'missing' || admitted.why === 'kind') continue;
        // Left out under this name, it is not read under another either
        if (admitted.why === 'excluded' && admitted.identity)
          rules.seen.add(admitted.identity);
        break;
      }
      if (rules.seen.has(admitted.identity)) break;
      let file: CappedText;
      try {
        file = readCapped(
          admitted.real,
          undefined,
          rules.cut ? { cut: rules.cut } : {},
        );
      } catch {
        break;
      }
      rules.seen.add(admitted.identity);
      found.push({ path: target, file, parent: path });
      // A file of the project is the project's whoever named it: what it imports in turn is
      // judged as a project's import, also when a file of the person's own brought it in
      const next: Owner =
        owner.own && insideOf(rules.gate.workspace)(admitted.real)
          ? { own: false }
          : { own: owner.own };
      found.push(...readImports(target, file.text, next, rules, depth + 1));
      break;
    }
  }
  return found;
}

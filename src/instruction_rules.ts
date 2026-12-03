// Rule files: the markdown files under a `.claude/rules` folder. One without `paths` in its
// frontmatter holds for every session; one with `paths` waits until a file it names is worked on.
import { lstatSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { linkToNetwork } from './instruction_imports.js';
import { readCapped, type CappedText } from './memory_sources.js';
import { canonicalPath } from './paths.js';
import { isRecord } from './settings.js';
import { splitFrontmatter } from './skills.js';

/** The folder of a folder's rules, under the folder itself. */
export const RULES_FOLDER = join('.claude', 'rules');

/** One rules folder is read this far down and to this many files: a tree that goes on is not a set of rules. */
const RULE_DEPTH = 12;
const RULE_FILES = 500;

/** A rule file as it was found: by the name it has under its rules folder, whatever links lead to it. */
export interface RuleFile {
  path: string;
  /** A link on the way to it leads out of the folder the session works in. */
  outside: boolean;
}

/**
 * Every `.md` file under a rules folder, in the order of their names. A link is followed to the
 * file or the folder it leads to, a folder reached twice is read once, and nothing is followed
 * to another machine. `inside` says whether a place is in the folder the session works in.
 */
export function listRuleFiles(
  folder: string,
  inside?: (real: string) => boolean,
): RuleFile[] {
  const found: RuleFile[] = [];
  const visited = new Set<string>();
  // Whether what a name leads to is out of the workspace, when the name or one above it is a link
  const outsideAt = (path: string, already: boolean): boolean | undefined => {
    if (already || !inside) return already;
    try {
      return !inside(canonicalPath(path));
    } catch {
      return undefined;
    }
  };
  const walk = (dir: string, outside: boolean, depth: number): void => {
    if (depth > RULE_DEPTH) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (found.length >= RULE_FILES) return;
      const path = join(dir, name);
      let link: boolean;
      try {
        link = lstatSync(path).isSymbolicLink();
      } catch {
        continue;
      }
      if (link && linkToNetwork(path)) continue;
      let stat;
      try {
        stat = statSync(path, { bigint: true });
      } catch {
        // A link to nothing
        continue;
      }
      const out = link ? outsideAt(path, outside) : outside;
      if (out === undefined) continue;
      if (stat.isDirectory()) {
        const identity = `${stat.dev}:${stat.ino}`;
        if (visited.has(identity)) continue;
        visited.add(identity);
        walk(path, out, depth + 1);
      } else if (stat.isFile() && /\.md$/i.test(name))
        found.push({ path, outside: out });
    }
  };
  // The rules folder itself, or the folder it is in, may be a link. Where neither is, the
  // rules are where the folder's name says, and nothing has led out of anywhere: a folder
  // above the workspace has rules of its own.
  const above = [dirname(folder), folder];
  if (above.some((path) => linkToNetwork(path))) return [];
  let top;
  try {
    top = statSync(folder, { bigint: true });
  } catch {
    return [];
  }
  if (!top.isDirectory()) return [];
  const linked = above.some((path) => {
    try {
      return lstatSync(path).isSymbolicLink();
    } catch {
      return false;
    }
  });
  const out = linked ? outsideAt(folder, false) : false;
  if (out === undefined) return [];
  visited.add(`${top.dev}:${top.ino}`);
  walk(folder, out, 0);
  return found;
}

/** A comma-separated list of patterns, where a comma inside braces is the pattern's own. */
function splitPatterns(text: string): string[] {
  const parts: string[] = [];
  let part = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (char === '\\' && i + 1 < text.length) {
      part += char + text[++i];
      continue;
    }
    if (char === '{') depth++;
    else if (char === '}' && depth > 0) depth--;
    if (char === ',' && depth === 0) {
      parts.push(part);
      part = '';
    } else part += char;
  }
  parts.push(part);
  return parts;
}

/**
 * The patterns a rule's frontmatter gives under `paths`, as a list or as one line with commas
 * between them, or nothing when it gives none: the rule then holds everywhere. Frontmatter that
 * cannot be read gives none.
 */
export function rulePaths(block: string | undefined): string[] | undefined {
  if (block === undefined) return undefined;
  let value: unknown;
  try {
    value = parseYaml(block);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const raw = value.paths;
  const list =
    typeof raw === 'string'
      ? splitPatterns(raw)
      : Array.isArray(raw)
        ? raw.filter((item): item is string => typeof item === 'string')
        : [];
  const globs = list.map((item) => item.trim()).filter(Boolean);
  return globs.length ? globs : undefined;
}

/** A rule file's text as it goes into the prompt, without its frontmatter, and the patterns it holds for. */
export function readRule(
  path: string,
  cut?: string,
): { file: CappedText; globs?: string[] } {
  let block: string | undefined;
  const file = readCapped(path, undefined, {
    body: (text) => {
      const split = splitFrontmatter(text);
      block = split.block;
      return split.body;
    },
    ...(cut ? { cut } : {}),
  });
  const globs = rulePaths(block);
  return { file, ...(globs ? { globs } : {}) };
}

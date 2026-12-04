// Rule files: the markdown files under a `.claude/rules` folder. One without `paths` in its
// frontmatter holds for every session; one with `paths` waits until a file it names is worked on.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  localRealPath,
  type LinkReader,
  type WalkOptions,
} from './instruction_access.js';
import { readCapped, type CappedText } from './memory_sources.js';
import { isRecord } from './settings.js';
import { splitFrontmatter } from './skills.js';

/** The folder of a folder's rules, under the folder itself. */
export const RULES_FOLDER = join('.claude', 'rules');

/**
 * How far one rules folder is read: this deep, to this many rule files, and through this many
 * names in all. A tree that goes on is not a set of rules, and a link can lead to any tree.
 */
export const RULE_DEPTH = 12;
export const RULE_FILES = 500;
export const RULE_ENTRIES = 4000;

/**
 * How much of a rule's `paths` is read: this many patterns, each this long, from frontmatter
 * of this size at most. Frontmatter that goes on is not read as frontmatter at all.
 */
export const RULE_PATTERNS = 1000;
export const RULE_PATTERN_LENGTH = 1024;
export const RULE_FRONTMATTER = 64 * 1024;

/** A rule file as it was found: by the name it has under its rules folder, and where that leads. */
export interface RuleFile {
  path: string;
  real: string;
  /** A link on the way to it leads out of the place its rules folder belongs to. */
  outside: boolean;
}

/** A folder of rules that a link leads out to, and that was not looked into. */
export interface RuleFolderLink {
  path: string;
  real: string;
}

export interface RuleWalk extends Pick<
  WalkOptions,
  'from' | 'trusted' | 'platform'
> {
  fs?: LinkReader;
  /**
   * Whether a place is in the folder the session works in. A rule that a link leads out of it
   * to is marked. Without it no place is outside.
   */
  inside?: (real: string) => boolean;
  /**
   * Whether a folder a link leads out of that place to is looked into. Not before the person
   * has said that the project may read from outside it: such a folder is named instead.
   */
  walkOutside?: boolean;
}

/**
 * Every `.md` file under a rules folder, in the order of their names. A link is followed to the
 * file or the folder it leads to, a folder reached twice is read once, and nothing is followed
 * to another machine. A folder that a link leads out of the project to is named and not looked
 * into unless `walkOutside` says so.
 */
export function listRuleFiles(
  folder: string,
  walk: RuleWalk = {},
): { files: RuleFile[]; folders: RuleFolderLink[] } {
  const files: RuleFile[] = [];
  const folders: RuleFolderLink[] = [];
  const visited = new Set<string>();
  let entries = 0;
  const leadsTo = (
    path: string,
    from: string | undefined,
  ):
    | {
        real: string;
        kind: 'file' | 'folder';
        identity: string;
        linked: boolean;
      }
    | undefined => {
    const where = localRealPath(path, {
      ...(from ? { from } : {}),
      ...(walk.trusted ? { trusted: walk.trusted } : {}),
      ...(walk.platform ? { platform: walk.platform } : {}),
      ...(walk.fs ? { fs: walk.fs } : {}),
    });
    if (!('real' in where)) return undefined;
    try {
      const stat = statSync(where.real, { bigint: true });
      const kind = stat.isDirectory()
        ? 'folder'
        : stat.isFile()
          ? 'file'
          : undefined;
      return kind
        ? {
            real: where.real,
            kind,
            identity: `${stat.dev}:${stat.ino}`,
            linked: where.linked,
          }
        : undefined;
    } catch {
      return undefined;
    }
  };
  const outsideOf = (real: string): boolean =>
    walk.inside ? !walk.inside(real) : false;
  const read = (
    dir: string,
    real: string,
    outside: boolean,
    depth: number,
  ): void => {
    if (depth > RULE_DEPTH) return;
    let names: string[];
    try {
      names = readdirSync(real).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (files.length >= RULE_FILES || ++entries > RULE_ENTRIES) return;
      const path = join(dir, name);
      // From the folder as it was found: only the name itself can be a link here
      const found = leadsTo(join(real, name), real);
      if (!found) continue;
      // Out of the project only where a link leads out of it: a rules folder above the
      // workspace is where its name says
      const out = outside || (found.linked && outsideOf(found.real));
      if (found.kind === 'folder') {
        if (visited.has(found.identity)) continue;
        visited.add(found.identity);
        if (out && !walk.walkOutside) {
          folders.push({ path, real: found.real });
          continue;
        }
        read(path, found.real, out, depth + 1);
      } else if (/\.md$/i.test(name))
        files.push({ path, real: found.real, outside: out });
    }
  };
  // The rules folder itself, or the folder it is in, may be a link
  const top = leadsTo(folder, walk.from);
  if (!top || top.kind !== 'folder') return { files, folders };
  visited.add(top.identity);
  const out = top.linked && outsideOf(top.real);
  if (out && !walk.walkOutside) {
    folders.push({ path: folder, real: top.real });
    return { files, folders };
  }
  read(folder, top.real, out, 0);
  return { files, folders };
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
 * cannot be read gives none. A pattern longer than a path can be is no pattern, and of a list
 * that goes on only the first thousand are read.
 */
export function rulePaths(block: string | undefined): string[] | undefined {
  if (block === undefined || block.length > RULE_FRONTMATTER) return undefined;
  let value: unknown;
  try {
    // A key written twice is read as it stands: looking for such keys takes time that grows
    // with the square of the block
    value = parseYaml(block, { uniqueKeys: false });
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
  const globs = list
    .map((item) => item.trim())
    .filter((item) => item && item.length <= RULE_PATTERN_LENGTH)
    .slice(0, RULE_PATTERNS);
  return globs.length ? globs : undefined;
}

/** A rule file's text as it goes into the prompt, without its frontmatter, and the patterns it holds for. */
export function readRule(
  path: string,
  cut?: string,
): { file: CappedText; globs?: string[] } {
  let block: string | undefined;
  const file = readCapped(path, undefined, {
    body: (text, partial) => {
      const split = splitFrontmatter(text, partial);
      block = split.block;
      return split.body;
    },
    ...(cut ? { cut } : {}),
  });
  const globs = rulePaths(block);
  return { file, ...(globs ? { globs } : {}) };
}

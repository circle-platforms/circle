// The memory the model keeps for itself between sessions: a folder of markdown files in
// Circle's data folder, one folder for each repository. `MEMORY.md` there is an index with a
// line for each memory, whose start every session's prompt has; each memory is a file of its
// own, which the model reads when a line of the index bears on the work. The model writes
// them with its ordinary file tools.
import { readFileSync, statSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { admitFile } from './instruction_access.js';
import { requireClean } from './knowledge/verification.js';
import { stripBlockComments } from './memory_sources.js';
import {
  AUTO_MEMORY_FOLDER,
  canonicalPath,
  expandUser,
  projectDataDir,
} from './paths.js';

export { AUTO_MEMORY_FOLDER };
import { splitFrontmatter } from './skills.js';

/** The index of the folder. */
export const AUTO_MEMORY_INDEX = 'MEMORY.md';
/** How much of the index a session's prompt has: this many lines or this many bytes, whichever ends first. */
export const INDEX_LINES = 200;
export const INDEX_BYTES = 25_000;
/** From this share of either limit on, a write to the index is answered with a word about its length. */
const INDEX_NEAR = 0.8;

function realFolder(folder: string): string {
  try {
    return canonicalPath(folder);
  } catch {
    return resolve(folder);
  }
}

const inside = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('..' + sep) &&
    !isAbsolute(rel)
  );
};

/**
 * The folder a workspace's memory is kept for: the main checkout of the repository it is in,
 * so that every checkout and every folder of one repository has the same memory; outside a
 * repository, the workspace itself. Found from the files git keeps, without starting git.
 *
 * A linked checkout names its repository in its `.git` file, and anybody can write such a
 * file. It is believed only when the repository names the checkout back, as git links the
 * two: a folder that merely claims to be a checkout of another repository keeps a memory of
 * its own.
 */
export function repositoryRoot(workspace: string): string {
  const start = realFolder(workspace);
  for (let folder = start; ; folder = dirname(folder)) {
    const marker = join(folder, '.git');
    let kind: 'folder' | 'file' | undefined;
    try {
      const stat = statSync(marker);
      kind = stat.isDirectory() ? 'folder' : stat.isFile() ? 'file' : undefined;
    } catch {
      /* No repository begins here. */
    }
    if (kind === 'folder') return folder;
    if (kind === 'file') {
      try {
        const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(
          readFileSync(marker, 'utf8'),
        );
        if (!pointer) return folder;
        const record = canonicalPath(resolve(folder, pointer[1]!));
        const common = canonicalPath(
          resolve(
            record,
            readFileSync(join(record, 'commondir'), 'utf8').trim(),
          ),
        );
        const back = readFileSync(join(record, 'gitdir'), 'utf8').trim();
        if (
          inside(join(common, 'worktrees'), record) &&
          canonicalPath(resolve(record, back)) === canonicalPath(marker) &&
          basename(common) === '.git'
        )
          return dirname(common);
      } catch {
        /* A submodule, or a file that leads nowhere: the folder is its own. */
      }
      return folder;
    }
    if (dirname(folder) === folder) return start;
  }
}

/**
 * Where a workspace's memory is: `memory` in the data folder's place for the repository, or
 * the folder the person's own settings name. A folder named there is taken only as an absolute
 * path or one from their home.
 */
export function autoMemoryDir(
  workspace: string,
  home: string,
  custom?: string,
): string {
  const named = custom?.trim();
  if (named && (isAbsolute(named) || /^~[\\/]/.test(named)))
    return resolve(expandUser(named));
  return join(projectDataDir(repositoryRoot(workspace), home), 'memory');
}

/**
 * Whether a session keeps a memory. `CIRCLE_DISABLE_AUTO_MEMORY` decides when it is set: `1`
 * turns it off and `0` on, whatever else says. Otherwise a session a command of another
 * Circle session started keeps none: it works for that session. Otherwise the setting, and
 * without one what the place the session runs in says: a terminal or a window with a person
 * at it keeps one, a run nobody attends does not.
 */
export function autoMemoryOn(options: {
  setting?: boolean;
  fallback: boolean;
  env?: Record<string, string | undefined>;
}): boolean {
  const env = options.env ?? process.env;
  const off = env.CIRCLE_DISABLE_AUTO_MEMORY?.trim().toLowerCase();
  if (off === '1' || off === 'true') return false;
  if (off === '0' || off === 'false') return true;
  if (env.CIRCLE_SESSION_ID) return false;
  return options.setting ?? options.fallback;
}

/** Names that open or close a part of a prompt Circle writes: none of them is taken from a file as it stands. */
const MARKERS =
  'system-reminder|auto_memory|memory|memory_file|project_context|project_instructions|session_preferences|subagent_context';

/**
 * A memory file's text as a prompt can carry it: no character that cannot be seen, and nothing
 * that reads as one of the marks Circle itself puts around the parts of a prompt.
 */
export function plainMemoryText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n\t]/gu, ' ')
    .replace(/[\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, '')
    .replace(new RegExp(`<(/?(?:${MARKERS})\\b)`, 'gi'), '&lt;$1');
}

/** The index as a session's prompt has it. */
export interface MemoryIndex {
  /** Where the index is, as the system names it. */
  path: string;
  /** Its start, up to the limits. */
  text: string;
  /** The index is longer than what is here. */
  truncated: boolean;
  /** What is here is the file as it is on disk: nothing was left out or changed. */
  whole: boolean;
}

/** The first lines of a text up to the limits of the index, and whether that is all of it. */
function indexStart(text: string): { text: string; truncated: boolean } {
  const lines = text.split('\n');
  let kept = lines.slice(0, INDEX_LINES);
  let truncated = lines.length > INDEX_LINES;
  let out = kept.join('\n');
  if (Buffer.byteLength(out) > INDEX_BYTES) {
    truncated = true;
    kept = [];
    let bytes = 0;
    for (const line of lines.slice(0, INDEX_LINES)) {
      bytes += Buffer.byteLength(line) + 1;
      if (bytes > INDEX_BYTES) break;
      kept.push(line);
    }
    out = kept.join('\n');
  }
  return { text: out.trim(), truncated };
}

/**
 * The index of a memory folder as a prompt carries it, or nothing when there is none: without
 * its frontmatter and the comments that begin a line, made plain, and cut to its first lines.
 * `credential` is the sandbox's check of a file's name.
 */
export function readMemoryIndex(
  dir: string,
  credential?: (path: string) => boolean,
): MemoryIndex | undefined {
  const admitted = admitFile(
    join(dir, AUTO_MEMORY_INDEX),
    {
      workspace: dir,
      external: true,
      ...(credential ? { credential } : {}),
    },
    { own: true },
  );
  if (!admitted.ok) return undefined;
  let raw: string;
  try {
    // More than the limits by far, so that what is left out for being a comment does not
    // shorten what goes in; never a file of any size whole
    const bytes = readFileSync(admitted.real).subarray(0, 8 * INDEX_BYTES);
    raw = bytes.toString('utf8');
  } catch {
    return undefined;
  }
  const body = plainMemoryText(stripBlockComments(splitFrontmatter(raw).body));
  const start = indexStart(body);
  if (!start.text) return undefined;
  return {
    path: admitted.real,
    text: start.text,
    truncated: start.truncated,
    whole: !start.truncated && start.text === raw.trim(),
  };
}

/**
 * What the model is told after it wrote the index: nothing while the index is short, a word to
 * shorten it when it nears a limit, and past a limit that what lies beyond is not read by the
 * next session. The write stands either way.
 */
export function indexNotice(text: string): string | undefined {
  const lines = text.split('\n').length;
  const bytes = Buffer.byteLength(text);
  const how =
    'Keep one line for each memory, move detail into the memory files, and merge or delete entries that are stale.';
  if (lines > INDEX_LINES || bytes > INDEX_BYTES)
    return `The index is now ${lines} lines and ${bytes.toLocaleString('en-US')} bytes. A session reads its first ${INDEX_LINES} lines or ${INDEX_BYTES.toLocaleString('en-US')} bytes, so what lies beyond is lost to the next one: rewrite the index now. ${how}`;
  if (lines > INDEX_LINES * INDEX_NEAR || bytes > INDEX_BYTES * INDEX_NEAR)
    return `The index is ${lines} lines and ${bytes.toLocaleString('en-US')} bytes, near the ${INDEX_LINES} lines or ${INDEX_BYTES.toLocaleString('en-US')} bytes a session reads. ${how}`;
  return undefined;
}

/**
 * A memory file's text as it is written: refused when it holds a credential, and with the time
 * of this write in its frontmatter when it has one, so that whoever reads the memory later
 * sees how current it is.
 */
export function memoryFileText(text: string, now: Date = new Date()): string {
  try {
    requireClean(Buffer.from(text));
  } catch (error) {
    throw new Error(
      `a memory is no place for a credential: ${error instanceof Error ? error.message : String(error)}. Leave the secret out and write again`,
    );
  }
  const match =
    /^(﻿?---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[^\r\n]*(?:\r?\n|$))/.exec(text);
  if (!match) return text;
  const eol = match[1]!.endsWith('\r\n') ? '\r\n' : '\n';
  const stamp = `modified: ${now.toISOString()}`;
  const lines = match[2]!.split(/\r?\n/);
  const at = lines.findIndex((line) => /^modified\s*:/.test(line));
  if (at >= 0) lines[at] = stamp;
  else lines.push(stamp);
  return match[1]! + lines.join(eol) + match[3]! + text.slice(match[0].length);
}

/**
 * Why the setting does not decide whether this session keeps a memory, when it does not: the
 * environment says, or another session started this one. For the word `/memory` has on it.
 */
export function autoMemoryPinned(
  env: Record<string, string | undefined> = process.env,
): { on: boolean; why: string } | undefined {
  const off = env.CIRCLE_DISABLE_AUTO_MEMORY?.trim().toLowerCase();
  if (off === '1' || off === 'true')
    return { on: false, why: 'CIRCLE_DISABLE_AUTO_MEMORY is set' };
  if (off === '0' || off === 'false')
    return { on: true, why: 'CIRCLE_DISABLE_AUTO_MEMORY=0 keeps it on' };
  if (env.CIRCLE_SESSION_ID)
    return { on: false, why: 'another session started this one' };
  return undefined;
}

/**
 * The line a turn leaves when the model wrote or read memories of its own in it, or nothing
 * when it did neither: `saved 2 memories · recalled 1 memory`. `chinese` is the desktop with
 * its interface in Chinese (locale.ts).
 */
export function memoryUseNotice(
  saved: number,
  recalled: number,
  chinese = false,
): string | undefined {
  const parts: string[] = [];
  if (saved)
    parts.push(
      chinese
        ? `保存了 ${saved} 条记忆`
        : `saved ${saved} ${saved === 1 ? 'memory' : 'memories'}`,
    );
  if (recalled)
    parts.push(
      chinese
        ? `读取了 ${recalled} 条记忆`
        : `recalled ${recalled} ${recalled === 1 ? 'memory' : 'memories'}`,
    );
  return parts.length ? parts.join(' · ') : undefined;
}

// The instruction files a conversation is given while it works: those of a folder below the
// workspace, when a tool works on a file in that folder, and the rules whose `paths` name a file
// a tool works on. They go into the conversation after the tool's result, not into the system
// prompt, so the start of every request stays what it was.
import { statSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path';
import { admitFile, type Gate, type Owner } from './instruction_access.js';
import {
  holdsInstructions,
  projectScope,
  readFolder,
  readRuleFile,
  type FolderReading,
  type InstructionSnapshot,
  type ReadFile,
  type RuleListing,
  type ScopedRule,
} from './instruction_files.js';
import { readImports, type ImportRules } from './instruction_imports.js';
import { CONTEXT_FILE_CAP } from './memory_sources.js';
import { ruleMatcher } from './path_glob.js';
import { canonicalPath } from './paths.js';
import type { InstructionLoad, Message } from './types.js';

/** What a file cut at the cap ends with: the rest is the model's to read when the work needs it. */
export const DEMAND_CUT = `[truncated: this file is longer than ${CONTEXT_FILE_CAP} bytes; read the rest with read_file when the work needs it]`;

/** One message carries this much text of the files it gives: the rest are named, and left to read_file. */
export const DEMAND_MESSAGE_CAP = 2 * CONTEXT_FILE_CAP;

/** How many of a rule's patterns the message and the conversation's record name, each this long at most. */
const SHOWN_GLOBS = 12;
const SHOWN_GLOB_LENGTH = 120;

/**
 * Folders whose files are other people's packages or the repository's own records: a file
 * there is worked on without the folder's instruction files being taken for the project's.
 */
const NOT_THE_PROJECT = new Set(['node_modules', 'site-packages', '.git']);

/** Whether the first three folders below the workspace are a checkout kept under `.claude/worktrees`. */
function checkoutRoot(folders: readonly string[]): boolean {
  return (
    folders[0]?.toLowerCase() === '.claude' &&
    folders[1]?.toLowerCase() === 'worktrees'
  );
}

/** A file a tool worked on: where it is as the system names it, and as the model named it when that differs. */
export interface Touched {
  path: string;
  named?: string;
}

/** A file to give, with its text, and for a rule all its patterns. */
export interface DemandFile extends InstructionLoad {
  text: string;
  allGlobs?: string[];
}

export interface DemandSource {
  /** The folder the session works in. */
  workspace: string;
  /** The conversation's copy of its files: what its prompt has, and the rules that wait. */
  snapshot: Pick<InstructionSnapshot, 'seen' | 'rules'>;
  /**
   * The files given after earlier tool calls whose messages the conversation still has. Asked
   * only when there is something to give.
   */
  given: () => Iterable<string>;
  /** What decides whether a file is read: the same gate the copy was read through. */
  gate: Gate;
  /** In place of the machine's home, for `@~/…`. */
  userHome?: string;
  /** The rules folders below the workspace that this copy of the files has listed. */
  listed?: Map<string, RuleListing>;
  platform?: NodeJS.Platform;
}

const matchers = new WeakMap<ScopedRule, (relative: string) => boolean>();

/** Whether a rule's patterns name a file, by the name it was given or the one the system has for it. */
function ruleNames(
  rule: ScopedRule,
  paths: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  let matcher = matchers.get(rule);
  if (!matcher) {
    matcher = ruleMatcher(rule.globs, platform);
    matchers.set(rule, matcher);
  }
  const bases = new Set([resolve(rule.base)]);
  try {
    bases.add(canonicalPath(rule.base));
  } catch {
    /* A folder that is gone has only its name. */
  }
  for (const base of bases)
    for (const path of paths) {
      const rel = relative(base, path);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      if (matcher(rel.split(/[\\/]/).join('/'))) return true;
    }
  return false;
}

/** A path as the system names it, for a file that may be gone: its folder's name, then its own. */
function realPath(path: string): string {
  try {
    return canonicalPath(path);
  } catch {
    try {
      return join(canonicalPath(dirname(path)), basename(path));
    } catch {
      return resolve(path);
    }
  }
}

/**
 * What a conversation is given for the files a tool just worked on, in the order it reads them:
 * for each file, the instruction files of the folders between the workspace and the file, the
 * outermost first, and then the rules whose patterns name it. Nothing the prompt has, nothing
 * already given, and nothing for a file outside every folder a rule is written from.
 */
export function instructionsFor(
  touched: readonly Touched[],
  source: DemandSource,
): DemandFile[] {
  const platform = source.platform ?? process.platform;
  const root = realPath(source.workspace);
  const gate: Gate = { ...source.gate, workspace: root };
  const out: DemandFile[] = [];
  let seen: Set<string> | undefined;
  // What the conversation has: asked once, and only when a folder or a rule has something
  const have = (): Set<string> => {
    if (seen) return seen;
    seen = new Set(source.snapshot.seen);
    for (const path of source.given()) {
      const admitted = admitFile(path, { ...gate, external: true }, ANYONE);
      if (admitted.identity) seen.add(admitted.identity);
    }
    return seen;
  };
  // The files worked on are not given back as instructions for themselves
  const own = new Set<string>();
  for (const file of touched) {
    const admitted = admitFile(file.path, { ...gate, external: true }, ANYONE);
    if (admitted.identity) own.add(admitted.identity);
  }
  const reading = (): FolderReading => {
    const rules: ImportRules = {
      gate,
      ...(source.userHome ? { userHome: source.userHome } : {}),
      seen: have(),
      cut: DEMAND_CUT,
    };
    return {
      seen: have(),
      gate,
      ...(gate.excluded ? { excluded: gate.excluded } : {}),
      imports: (path: string, text: string, owner: Owner) =>
        readImports(path, text, owner, rules),
      cut: DEMAND_CUT,
      ...(source.listed ? { listed: source.listed } : {}),
    };
  };
  const scopes = new Map<string, InstructionLoad['scope']>();
  const give = (
    read: readonly ReadFile[],
    trigger: string,
    first: Pick<DemandFile, 'reason' | 'scope' | 'allGlobs'> | undefined,
  ): void => {
    for (const [index, [path, file, parent]] of read.entries()) {
      const rule = index === 0 ? first : undefined;
      const scope =
        (parent && scopes.get(parent)) || rule?.scope || projectScope(path);
      scopes.set(path, scope);
      const all = rule?.allGlobs;
      out.push({
        path,
        text: file.text,
        scope,
        reason: parent ? 'include' : (rule?.reason ?? 'nested_traversal'),
        trigger,
        ...(parent ? { parent } : {}),
        ...(all
          ? {
              globs: all
                .slice(0, SHOWN_GLOBS)
                .map((glob) =>
                  Array.from(glob).slice(0, SHOWN_GLOB_LENGTH).join(''),
                ),
              ...(all.length > SHOWN_GLOBS
                ? { moreGlobs: all.length - SHOWN_GLOBS }
                : {}),
              allGlobs: all,
            }
          : {}),
        bytes: file.bytes,
        truncated: file.truncated,
      });
    }
  };
  for (const file of touched) {
    const real = realPath(file.path);
    try {
      if (statSync(real).isDirectory()) continue;
    } catch {
      /* Written and gone, or deleted by the call: the folder it was in was still worked in. */
    }
    const waiting = [...source.snapshot.rules];
    const rel = relative(root, real);
    const folders =
      rel && !rel.startsWith('..') && !isAbsolute(rel)
        ? rel.split(/[\\/]/).slice(0, -1)
        : [];
    // Held back while this file is seen to, and no longer: another file brings them
    let withheld: string[] = [];
    const hold = (known: Set<string>): void => {
      withheld = [...own].filter((identity) => !known.has(identity));
      for (const identity of withheld) known.add(identity);
    };
    const release = (): void => {
      for (const identity of withheld) seen?.delete(identity);
      withheld = [];
    };
    if (!folders.some((name) => NOT_THE_PROJECT.has(name))) {
      let folder = root;
      for (const [depth, name] of folders.entries()) {
        folder = join(folder, name);
        // Another checkout of the repository kept in the workspace has the files the workspace
        // has, as they are on its branch: the conversation goes by its own
        if (depth === 2 && checkoutRoot(folders)) continue;
        if (!holdsInstructions(folder)) continue;
        hold(have());
        const found = readFolder(folder, reading());
        release();
        // Each file of the folder with what it imports after it
        let from = 0;
        for (let at = 1; at <= found.files.length; at++)
          if (at === found.files.length || !found.files[at]![2]) {
            give(found.files.slice(from, at), file.path, undefined);
            from = at;
          }
        waiting.push(...found.rules);
      }
    }
    const names = [resolve(file.named ?? file.path), resolve(file.path), real];
    for (const rule of waiting) {
      if (!ruleNames(rule, names, platform)) continue;
      hold(have());
      const read = readRuleFile(rule.path, rule.base, rule.scope, reading());
      release();
      give(read, file.path, {
        reason: 'path_glob_match',
        scope: rule.scope,
        allGlobs: rule.globs,
      });
    }
  }
  // What is too much for one message is named: the model reads it when the work needs it
  let room = DEMAND_MESSAGE_CAP;
  return out.map((file, index) => {
    const size = Buffer.byteLength(file.text);
    if (index > 0 && size > room) return { ...file, text: '', omitted: true };
    room -= size;
    return file;
  });
}

/** For finding which file a name is, where whose it is does not matter. */
const ANYONE: Owner = { own: true };

/** A value inside an attribute: nothing of it reads as markup. */
const attribute = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/[\r\n]+/g, ' ');

/** A text that cannot close the reminder it is in. */
const contained = (text: string): string =>
  text.replace(/<(\/?)system-reminder/gi, '<$1system_reminder');

/**
 * The message that gives those files to the model: a reminder of Circle's own after the tool
 * results, which no transcript shows. Each file is in the section the system prompt has its
 * kind in, so that the model reads a nested file as it reads the project's others. Nothing a
 * file says, and nothing in a file's name or a rule's patterns, can end the reminder.
 */
export function instructionsMessage(
  id: string,
  files: readonly DemandFile[],
): Message {
  const shown = files.filter((file) => !file.omitted);
  const named = files.filter((file) => file.omitted);
  const sections = shown.map((file) => {
    const tag = file.scope === 'user' ? 'memory_file' : 'project_instructions';
    const globs = file.globs?.length
      ? ` paths="${attribute(
          file.globs.join(', ') +
            (file.moreGlobs ? ` and ${file.moreGlobs} more` : ''),
        )}"`
      : '';
    return `<${tag} path="${attribute(file.path)}"${globs}>\n${file.text}\n</${tag}>`;
  });
  const body = [
    "The files you just worked on come with instructions of their own. They hold from here on, as the instructions in the system prompt do: a folder's for the work in that folder, a rule's for the files its paths name.",
    ...(sections.length ? ['', sections.join('\n\n')] : []),
    ...(named.length
      ? [
          '',
          'More of them hold for these files and are not shown here for their size. Read each with read_file before you change what it holds for:',
          ...named.map((file) => `- ${file.path.replace(/[\r\n]+/g, ' ')}`),
        ]
      : []),
  ].join('\n');
  return {
    id,
    role: 'user',
    internal: 'instructions',
    content: `<system-reminder data-source="circle-instructions">\n${contained(body)}\n</system-reminder>`,
    instructions: files.map(
      ({ text: _text, allGlobs: _allGlobs, ...load }) => load,
    ),
  };
}

/**
 * The mark after which the files given before no longer count as given: the person asked for
 * the files to be read again, or agreed to files from outside the project. It says nothing to
 * the model; each file comes again when the model next works where it holds.
 */
export function instructionsReset(id: string): Message {
  return {
    id,
    role: 'user',
    internal: 'instructions',
    content: '',
    instructions: [],
    instructionsReset: true,
  };
}

/** The files a conversation's messages gave it and that still count: those since the last such mark. */
export function givenInstructions(
  messages: readonly Message[],
): InstructionLoad[] {
  let given: InstructionLoad[] = [];
  for (const message of messages) {
    if (message.internal !== 'instructions') continue;
    if (message.instructionsReset) given = [];
    // A record written by hand or by another version may hold anything here: only what names a file counts
    else if (Array.isArray(message.instructions))
      given.push(
        ...message.instructions.filter(
          (file) => file && typeof file.path === 'string',
        ),
      );
  }
  return given;
}

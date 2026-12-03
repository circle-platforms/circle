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
import {
  holdsInstructions,
  insideOf,
  projectScope,
  readFolder,
  type FolderReading,
  type InstructionSnapshot,
  type ScopedRule,
} from './instruction_files.js';
import { readImports, type ImportRules } from './instruction_imports.js';
import { readRule } from './instruction_rules.js';
import { CONTEXT_FILE_CAP, fileIdentity } from './memory_sources.js';
import { ruleMatcher } from './path_glob.js';
import { canonicalPath } from './paths.js';
import type { InstructionLoad, Message } from './types.js';

/** What a file cut at the cap ends with: the rest is the model's to read when the work needs it. */
export const DEMAND_CUT = `[truncated: this file is longer than ${CONTEXT_FILE_CAP} bytes; read the rest with read_file when the work needs it]`;

/** One message carries this much text of the files it gives: the rest are named, and left to read_file. */
export const DEMAND_MESSAGE_CAP = 2 * CONTEXT_FILE_CAP;

/**
 * Folders whose files are other people's packages or the repository's own records: a file
 * there is worked on without the folder's instruction files being taken for the project's.
 */
const NOT_THE_PROJECT = new Set(['node_modules', '.git']);

/** Whether the first three folders below the workspace are a checkout kept under `.claude/worktrees`. */
function checkoutRoot(folders: readonly string[]): boolean {
  return (
    folders[0]?.toLowerCase() === '.claude' &&
    folders[1]?.toLowerCase() === 'worktrees'
  );
}

/** A file to give, with its text. */
export interface DemandFile extends InstructionLoad {
  text: string;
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
  /** The files the settings leave out. */
  excluded?: (path: string) => boolean;
  /** Whether a path is a credential file by its name. */
  credential?: (path: string) => boolean;
  /** The person's yes for imports from outside the project. */
  externalImports: boolean;
  /** Told of each file that was not read for want of that yes. */
  held?: (path: string) => void;
  /** In place of the machine's home, for `@~/…`. */
  userHome?: string;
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
  touched: readonly string[],
  source: DemandSource,
): DemandFile[] {
  const platform = source.platform ?? process.platform;
  const root = realPath(source.workspace);
  const out: DemandFile[] = [];
  let seen: Set<string> | undefined;
  // What the conversation has: asked once, and only when a folder or a rule has something
  const have = (): Set<string> => {
    if (seen) return seen;
    seen = new Set(source.snapshot.seen);
    for (const path of source.given()) {
      const identity = fileIdentity(path);
      if (identity) seen.add(identity);
    }
    return seen;
  };
  // The files worked on are not given back as instructions for themselves
  const own = new Set<string>();
  for (const path of touched) {
    const identity = fileIdentity(path);
    if (identity) own.add(identity);
  }
  const imports = (isOwn: boolean): NonNullable<FolderReading['imports']> => {
    const rules: ImportRules = {
      workspace: source.workspace,
      ...(source.userHome ? { userHome: source.userHome } : {}),
      seen: have(),
      ...(source.excluded ? { excluded: source.excluded } : {}),
      ...(source.credential ? { credential: source.credential } : {}),
      external: source.externalImports,
      ...(source.held ? { held: source.held } : {}),
      cut: DEMAND_CUT,
    };
    return (path, text) => readImports(path, text, isOwn, rules);
  };
  const scopes = new Map<string, InstructionLoad['scope']>();
  const give = (
    file: Omit<DemandFile, 'scope'> & { scope?: InstructionLoad['scope'] },
  ): void => {
    const scope =
      (file.parent && scopes.get(file.parent)) ||
      file.scope ||
      projectScope(file.path);
    scopes.set(file.path, scope);
    out.push({ ...file, scope });
  };
  for (const file of touched) {
    const real = realPath(file);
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
    if (!folders.some((name) => NOT_THE_PROJECT.has(name))) {
      let folder = root;
      for (const [depth, name] of folders.entries()) {
        folder = join(folder, name);
        // Another checkout of the repository kept in the workspace has the files the workspace
        // has, as they are on its branch: the conversation goes by its own
        if (depth === 2 && checkoutRoot(folders)) continue;
        if (!holdsInstructions(folder)) continue;
        const known = have();
        // Held back from this reading, and no more: another file brings them
        const withheld = [...own].filter((identity) => !known.has(identity));
        for (const identity of withheld) known.add(identity);
        const found = readFolder(folder, {
          seen: known,
          ...(source.excluded ? { excluded: source.excluded } : {}),
          imports: imports(false),
          inside: insideOf(source.workspace),
          external: source.externalImports,
          ...(source.held ? { held: source.held } : {}),
          cut: DEMAND_CUT,
        });
        for (const identity of withheld) known.delete(identity);
        for (const [path, read, parent] of found.files)
          give({
            path,
            text: read.text,
            reason: parent ? 'include' : 'nested_traversal',
            trigger: file,
            ...(parent ? { parent } : {}),
            bytes: read.bytes,
            truncated: read.truncated,
          });
        waiting.push(...found.rules);
      }
    }
    for (const rule of waiting) {
      if (!ruleNames(rule, [resolve(file), real], platform)) continue;
      const identity = fileIdentity(rule.path);
      if (!identity || own.has(identity) || have().has(identity)) continue;
      if (source.excluded?.(rule.path)) continue;
      let read;
      try {
        read = readRule(rule.path, DEMAND_CUT).file;
      } catch {
        continue;
      }
      have().add(identity);
      give({
        path: rule.path,
        text: read.text,
        scope: rule.scope,
        reason: 'path_glob_match',
        trigger: file,
        globs: [...rule.globs],
        bytes: read.bytes,
        truncated: read.truncated,
      });
      for (const imported of imports(rule.scope === 'user')(
        rule.path,
        read.text,
      ))
        give({
          path: imported.path,
          text: imported.file.text,
          reason: 'include',
          trigger: file,
          parent: imported.parent!,
          bytes: imported.file.bytes,
          truncated: imported.file.truncated,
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

const attribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;');

/** A text that cannot close the reminder it is in. */
const contained = (text: string): string =>
  text.replace(/<(\/?)system-reminder/gi, '<$1system_reminder');

/**
 * The message that gives those files to the model: a reminder of Circle's own after the tool
 * results, which no transcript shows. Each file is in the section the system prompt has its
 * kind in, so that the model reads a nested file as it reads the project's others.
 */
export function instructionsMessage(
  id: string,
  files: readonly DemandFile[],
): Message {
  const shown = files.filter((file) => !file.omitted);
  const named = files.filter((file) => file.omitted);
  const sections = shown.map((file) => {
    const tag = file.scope === 'user' ? 'memory_file' : 'project_instructions';
    const paths = file.globs?.length
      ? ` paths="${attribute(file.globs.join(', '))}"`
      : '';
    return `<${tag} path="${attribute(file.path)}"${paths}>\n${contained(file.text)}\n</${tag}>`;
  });
  const lines = [
    '<system-reminder data-source="circle-instructions">',
    "The files you just worked on come with instructions of their own. They hold from here on, as the instructions in the system prompt do: a folder's for the work in that folder, a rule's for the files its paths name.",
    ...(sections.length ? ['', sections.join('\n\n')] : []),
    ...(named.length
      ? [
          '',
          'More of them hold for these files and are not shown here for their size. Read each with read_file before you change what it holds for:',
          ...named.map((file) => `- ${file.path}`),
        ]
      : []),
    '</system-reminder>',
  ];
  return {
    id,
    role: 'user',
    internal: 'instructions',
    content: lines.join('\n'),
    instructions: files.map(({ text: _text, ...load }) => load),
  };
}

/** The files a conversation's messages gave it, as it has them now. */
export function givenInstructions(
  messages: readonly Message[],
): InstructionLoad[] {
  return messages.flatMap((message) =>
    message.internal === 'instructions' ? (message.instructions ?? []) : [],
  );
}

/** Whether a message is one that gives instruction files after a tool call. */
export function isInstructionsNote(message: Message | undefined): boolean {
  return message?.role === 'user' && message.internal === 'instructions';
}

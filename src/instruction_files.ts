import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import {
  admitFile,
  insideOf,
  localRealPath,
  type Gate,
  type Owner,
} from './instruction_access.js';
import { readMemoryIndex, type MemoryIndex } from './auto_memory.js';
import { readImports, type ImportRules } from './instruction_imports.js';
import {
  listRuleFiles,
  readRule,
  RULES_FOLDER,
  type RuleFolderLink,
} from './instruction_rules.js';
import {
  CONTEXT_FILE_CAP,
  formatMemoryFiles,
  personalSources,
  readCapped,
  workspaceSources,
  type CappedText,
  type MemoryBlock,
} from './memory_sources.js';
import { canonicalPath, expandUser } from './paths.js';
import { globRegExp, normalizeGlobPath } from './path_glob.js';

/** A project instruction file as it goes into the prompt: where it is, and its text up to the cap. */
export type InstructionFile = [path: string, text: string];

/**
 * The instruction and memory files of one conversation, as they were when it read them. Every
 * prompt of the conversation is built from this copy: a file changed in between reaches the model
 * when the conversation reads its files again (a new conversation, a summary taking the place of
 * the earlier messages, a reload the person asks for), and never in the middle of a turn, where it
 * would also cost the endpoint's cache of everything sent so far.
 */
export interface InstructionSnapshot {
  /** Your own files, which hold in every folder: the first of the three in the prompt. */
  personal: string;
  /** The project's instruction files, from the outermost folder down to the workspace. */
  files: InstructionFile[];
  /** The workspace's own memory section, or nothing when it has no such file. */
  memory: string;
  /** Every file that went into the three, in the order the prompt has them. */
  loaded: LoadedInstruction[];
  /**
   * The files a project's instruction files import from outside the project, and those its
   * links lead out of it to, that were not read because the person has not said that this
   * project may: what there is to ask about.
   */
  held: HeldFile[];
  /** The rules that wait for a file: yours first, then each folder's from the outermost down. */
  rules: ScopedRule[];
  /** The files the prompt has, and those left out by the settings, as the system knows each. */
  seen: Set<string>;
  /** The start of the index of the model's own memory, when the session keeps one and it has entries. */
  autoMemory?: MemoryIndex;
}

/** A file that waits for the person's yes: the name it was reached by, and where that leads. */
export interface HeldFile {
  path: string;
  real: string;
}

/** One file the prompt has: where it is, whose it is, and how much of it went in. */
export interface LoadedInstruction {
  path: string;
  /** Yours whatever the folder, the project's, or the project's on this machine alone. */
  scope: 'user' | 'project' | 'local';
  /** The bytes of its text as a whole, without the comments left out. */
  bytes: number;
  /** Cut at the cap: the model has its first part only. */
  truncated: boolean;
  /** The instruction file that imports it, when it is in the prompt for that. */
  parent?: string;
  /**
   * For a file given after a tool call and not in the prompt: why it was, the file the tool
   * worked on, and for a rule its patterns.
   */
  reason?: 'nested_traversal' | 'path_glob_match' | 'include';
  trigger?: string;
  globs?: string[];
  /** How many more patterns the rule has than `globs` names. */
  moreGlobs?: number;
  /** Named to the model without its text. */
  omitted?: boolean;
}

/** More than this in instruction and memory files together is worth telling the person: every request carries them. */
export const INSTRUCTIONS_LARGE = 2 * CONTEXT_FILE_CAP;

/** What the files take of each request: a file cut at the cap counts as the cap. */
export function instructionBytes(loaded: readonly LoadedInstruction[]): number {
  return loaded.reduce(
    (sum, file) => sum + Math.min(file.bytes, CONTEXT_FILE_CAP),
    0,
  );
}

/**
 * What a person is told once of the files a conversation read, or nothing when there is nothing
 * to tell: which were cut at the cap, so that the model has only their first part, and how much
 * they are together when that is a lot to send with every request. `shown` writes a path as the
 * person reads it; `chinese` is the desktop with its interface in Chinese (locale.ts); `listed`
 * is false where no `/memory` lists the files, as in the desktop.
 */
export function instructionSizeNotice(
  loaded: readonly LoadedInstruction[],
  shown: (path: string) => string = (path) => path,
  chinese = false,
  listed = true,
): string | undefined {
  const count = (bytes: number) => bytes.toLocaleString('en-US');
  const cut = loaded.filter((file) => file.truncated);
  const total = instructionBytes(loaded);
  const parts: string[] = [];
  if (cut.length) {
    const names = cut.map((file) => shown(file.path)).join(', ');
    parts.push(
      chinese
        ? `指令文件在 ${count(CONTEXT_FILE_CAP)} 字节处截断：${names}`
        : `instruction file${cut.length === 1 ? '' : 's'} cut at ${count(CONTEXT_FILE_CAP)} bytes: ${names}`,
    );
  }
  if (total > INSTRUCTIONS_LARGE)
    parts.push(
      chinese
        ? `指令和记忆文件共 ${count(total)} 字节，每次请求都会带上`
        : `instruction and memory files are ${count(total)} bytes, sent with every request`,
    );
  if (!parts.length) return undefined;
  if (listed)
    parts.push(
      chinese ? '用 /memory 查看读入了什么' : '/memory lists what was read',
    );
  return parts.join(' · ');
}

/**
 * What a folder can hold, in the order it is read: the instruction files, those kept in the
 * folder of an agent, then the folder's rules, and last the one that stays on this machine.
 */
const SHARED_FILES = [
  'AGENTS.override.md',
  'AGENTS.md',
  'AGENTS.MD',
  'CLAUDE.md',
  'CLAUDE.MD',
  join('.claude', 'CLAUDE.md'),
  join('.claude', 'AGENTS.md'),
];
const LOCAL_FILES = ['CLAUDE.local.md'];

/**
 * Whether a folder has a file or a folder of those names at all: a quick look, for a folder
 * that is asked about every time a file in it is worked on. The name is looked at, not what a
 * link of that name leads to.
 */
export function holdsInstructions(folder: string): boolean {
  for (const name of new Set(
    [...SHARED_FILES, ...LOCAL_FILES].map((file) => file.split(sep)[0]!),
  ))
    try {
      lstatSync(join(folder, name));
      return true;
    } catch {
      /* Not this one. */
    }
  return false;
}

/** Whose a project's file is: the one that stays on this machine is known by its name. */
export function projectScope(path: string): 'project' | 'local' {
  return /(^|[\\/])claude\.local\.md$/i.test(path) ? 'local' : 'project';
}

export interface InstructionWalk {
  /**
   * The outermost folder read. Without it the folders are read up to the top of the file system;
   * one that is not above the workspace changes nothing.
   */
  ceiling?: string;
  /** The files the prompt already has: none of them is taken again, and the ones found are added. */
  seen?: Set<string>;
  /** The files the settings leave out. */
  excluded?: (path: string) => boolean;
}

/**
 * Which instruction and memory files the `instructionExcludes` setting leaves out. A pattern is
 * matched against the whole path of a file: `*` within one name, `**` across folders, `~` for your
 * home. A file a link leads to is left out when the link's path or its own matches.
 */
export function instructionExcluder(
  patterns: readonly string[],
  platform: NodeJS.Platform = process.platform,
): (path: string) => boolean {
  const globs = patterns
    .map((pattern) => pattern.trim())
    .filter(Boolean)
    .flatMap((pattern) => {
      const written = normalizeGlobPath(expandUser(pattern), platform);
      // A file is also known by where the links in its path lead, so the pattern is too: the
      // folders it names before its first wildcard, as the system resolves them. Not its last
      // name: a pattern that names a link leaves out the link, not the file it leads to.
      const wild = written.search(/[*?]/);
      const cut = written.lastIndexOf('/', wild < 0 ? written.length : wild);
      let resolved = written;
      if (cut > 0)
        try {
          resolved =
            normalizeGlobPath(canonicalPath(written.slice(0, cut)), platform) +
            written.slice(cut);
        } catch {
          /* Nothing there to resolve: the pattern as written is all there is. */
        }
      return [...new Set([written, resolved])].map(globRegExp);
    });
  if (!globs.length) return () => false;
  return (path) => {
    const names = [normalizeGlobPath(path, platform)];
    try {
      names.push(normalizeGlobPath(canonicalPath(path), platform));
    } catch {
      /* A link to nothing has only its own name. */
    }
    return globs.some((glob) => names.some((name) => glob.test(name)));
  };
}

/**
 * The folders whose instruction files hold for a workspace, outermost first: the workspace and
 * every folder above it. What a folder says of the work under it holds for a session opened
 * further down, in one package of a repository as in the repository; and the nearer a folder is,
 * the later the model reads it.
 */
export function instructionFolders(
  workspace: string,
  ceiling?: string,
): string[] {
  const top = ceiling === undefined ? undefined : resolve(ceiling);
  const folders = [resolve(workspace)];
  while (folders[0] !== top) {
    const above = dirname(folders[0]!);
    if (above === folders[0]) break;
    folders.unshift(above);
  }
  return folders;
}

/** A file read for the prompt, and after it the files it imports, each with the file that names it. */
export type ReadFile = [path: string, file: CappedText, parent?: string];

/** A rule that waits for a file: its text is read when a file its patterns name is worked on. */
export interface ScopedRule {
  path: string;
  /** The folder its patterns are written from. */
  base: string;
  globs: string[];
  scope: 'user' | 'project';
}

/** The rules of one rules folder, by kind: those that hold everywhere, and those that wait. */
export interface RuleListing {
  always: string[];
  waiting: ScopedRule[];
}

/** How the files of a folder are read: the same for the folders a session starts with and for one read later. */
export interface FolderReading extends InstructionWalk {
  /** What decides whether a file is read (instruction_access.ts). Without it only the workspace's own files are. */
  gate?: Gate;
  /** The files an instruction file brings in, for a file of that owner. */
  imports?: (path: string, text: string, owner: Owner) => MemoryBlock[];
  /** The line a cut file ends with, in place of the usual one. */
  cut?: string;
  /** The rules that wait, as the copy knows them: one that is there is not named a second time. */
  registered?: Set<string>;
  /**
   * The rules folders already listed for this copy of the files. A folder is listed once: what
   * it holds then is what the conversation has of it until it reads its files again.
   */
  listed?: Map<string, RuleListing>;
}

/** The gate a reading goes by: its own, or one that keeps to the folder asked about. */
function gateOf(reading: FolderReading, workspace: string): Gate {
  return {
    ...(reading.gate ?? { workspace, external: false }),
    ...(reading.excluded ? { excluded: reading.excluded } : {}),
  };
}

/**
 * The files of these names in a folder that may be read, each once however many names reach
 * it: the name it was found under, and the place to read.
 */
function folderFiles(
  folder: string,
  names: readonly string[],
  gate: Gate,
  seen: Set<string>,
): { path: string; real: string }[] {
  const found: { path: string; real: string }[] = [];
  for (const name of names) {
    const path = join(folder, name);
    const admitted = admitFile(path, gate, {
      own: false,
      named: true,
      from: folder,
    });
    if (!admitted.ok) {
      // Left out under this name, it is not read under another either
      if (admitted.why === 'excluded' && admitted.identity)
        seen.add(admitted.identity);
      continue;
    }
    if (seen.has(admitted.identity)) continue;
    seen.add(admitted.identity);
    found.push({ path, real: admitted.real });
  }
  return found;
}

/**
 * The instruction files of one folder and its rule files, in the order the folder is read: what
 * trusting the folder brings from it, whether a rule holds everywhere or waits for a file. A
 * folder of rules that a link leads out of the workspace to is named by its link and not looked
 * into: nothing has been agreed to yet. `workspace` is the folder the session works in, where
 * `folder` is one above it.
 */
export function folderInstructionPaths(
  folder: string,
  seen = new Set<string>(),
  workspace = folder,
): string[] {
  const names = (list: readonly string[]): string[] =>
    list.flatMap((name) => {
      const path = join(folder, name);
      // On the share the workspace is on, a folder is this machine's to the person
      const where = localRealPath(path, { from: folder, trusted: workspace });
      if (!('real' in where)) return [];
      const identity = identityOf(where.real);
      if (!identity || seen.has(identity)) return [];
      seen.add(identity);
      return [path];
    });
  const paths = names(SHARED_FILES);
  const rules = listRuleFiles(join(folder, RULES_FOLDER), {
    from: folder,
    inside: insideOf(workspace),
    trusted: workspace,
  });
  for (const rule of rules.files) {
    const identity = identityOf(rule.real);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    paths.push(rule.path);
  }
  for (const link of rules.folders) paths.push(link.path + sep);
  paths.push(...names(LOCAL_FILES));
  return paths;
}

/**
 * Marks your own rule files as found, for a list of what a folder brings: they are yours
 * whatever the folder, also where your home is a folder above it.
 */
export function ownRuleFiles(userHome: string, seen: Set<string>): void {
  for (const rule of listRuleFiles(join(userHome, RULES_FOLDER), {
    trusted: userHome,
  }).files) {
    const identity = identityOf(rule.real);
    if (identity) seen.add(identity);
  }
}

function identityOf(real: string): string | undefined {
  try {
    const stat = lstatSync(real, { bigint: true });
    return stat.isFile() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The rules of one rules folder, by kind. `base` is the folder their patterns are written from,
 * and for a project's rules the folder they belong to. A rule that a link leads out of the
 * project to waits for the person's yes like an import from outside it, and is then read only
 * when it holds everywhere; a folder of rules a link leads out to is not looked into before.
 */
export function listRules(
  folder: string,
  base: string,
  scope: ScopedRule['scope'],
  reading: FolderReading,
): RuleListing {
  const kept = reading.listed?.get(folder);
  if (kept) return kept;
  const gate = gateOf(reading, base);
  const own = scope === 'user';
  const seen = reading.seen ?? new Set<string>();
  const registered = reading.registered ?? new Set<string>();
  const found = listRuleFiles(folder, {
    ...(own ? {} : { from: base, inside: insideOf(gate.workspace) }),
    walkOutside: own || gate.external,
    trusted: [gate.workspace, ...(gate.places ?? [])],
    ...(gate.platform ? { platform: gate.platform } : {}),
    ...(gate.fs ? { fs: gate.fs } : {}),
  });
  const held = (link: RuleFolderLink): void =>
    gate.held?.(link.path + sep, link.real);
  found.folders.forEach(held);
  const listing: RuleListing = { always: [], waiting: [] };
  for (const rule of found.files) {
    const admitted = admitFile(rule.path, gate, {
      own,
      named: true,
      ...(own ? {} : { from: base }),
    });
    if (!admitted.ok) {
      if (admitted.why === 'excluded' && admitted.identity)
        seen.add(admitted.identity);
      continue;
    }
    // Not left out for being in the prompt or worked on just now: a listing is kept for the
    // conversation's whole copy, and what is read of it is decided when it is read
    if (registered.has(admitted.identity)) continue;
    let globs: string[] | undefined;
    try {
      globs = readRule(admitted.real).globs;
    } catch {
      continue;
    }
    if (!globs) {
      listing.always.push(rule.path);
      continue;
    }
    // One that came through a link from outside the project holds only when it holds everywhere
    if (rule.outside) continue;
    registered.add(admitted.identity);
    listing.waiting.push({ path: rule.path, base, globs, scope });
  }
  reading.listed?.set(folder, listing);
  return listing;
}

/**
 * One rule file read for the prompt, with what it imports, or nothing when it may not be read
 * now or the prompt has it. Asked again at the time it is read: what a name leads to can have
 * changed since the folder was listed.
 */
export function readRuleFile(
  path: string,
  base: string,
  scope: ScopedRule['scope'],
  reading: FolderReading,
): ReadFile[] {
  const gate = gateOf(reading, base);
  const own = scope === 'user';
  const seen = reading.seen ?? new Set<string>();
  const admitted = admitFile(path, gate, {
    own,
    named: true,
    ...(own ? {} : { from: base }),
  });
  if (!admitted.ok || seen.has(admitted.identity)) return [];
  let file: CappedText;
  try {
    file = readRule(admitted.real, reading.cut).file;
  } catch {
    return [];
  }
  seen.add(admitted.identity);
  const files: ReadFile[] = [[path, file]];
  for (const imported of reading.imports?.(path, file.text, { own }) ?? [])
    files.push([imported.path, imported.file, imported.parent]);
  return files;
}

/**
 * What one folder holds for the prompt, in the order it is read: its instruction files, its
 * rules that hold everywhere, the file that stays on this machine; and the rules that wait.
 */
export function readFolder(
  folder: string,
  reading: FolderReading,
): { files: ReadFile[]; rules: ScopedRule[] } {
  const seen = reading.seen ?? new Set<string>();
  const given = { ...reading, seen };
  const gate = gateOf(given, folder);
  const files: ReadFile[] = [];
  const take = (names: readonly string[]): void => {
    for (const { path, real } of folderFiles(folder, names, gate, seen))
      try {
        const file = readCapped(
          real,
          undefined,
          reading.cut ? { cut: reading.cut } : {},
        );
        files.push([path, file]);
        for (const imported of reading.imports?.(path, file.text, {
          own: false,
        }) ?? [])
          files.push([imported.path, imported.file, imported.parent]);
      } catch {
        /* Gone since it was found: no instruction file here. */
      }
  };
  take(SHARED_FILES);
  const rules = listRules(join(folder, RULES_FOLDER), folder, 'project', given);
  for (const path of rules.always)
    files.push(...readRuleFile(path, folder, 'project', given));
  take(LOCAL_FILES);
  return { files, rules: rules.waiting };
}

function readContextFiles(
  workspace: string,
  reading: FolderReading,
): { files: ReadFile[]; rules: ScopedRule[] } {
  const seen = reading.seen ?? new Set<string>();
  const registered = reading.registered ?? new Set<string>();
  const files: ReadFile[] = [];
  const rules: ScopedRule[] = [];
  for (const folder of instructionFolders(workspace, reading.ceiling)) {
    const found = readFolder(folder, { ...reading, seen, registered });
    files.push(...found.files);
    rules.push(...found.rules);
  }
  return { files, rules };
}

/** A folder as the system names it, or as it is written when it is not there. */
function realFolder(folder: string): string {
  try {
    return canonicalPath(folder);
  } catch {
    return resolve(folder);
  }
}

export function discoverContextFiles(
  workspace: string,
  walk: InstructionWalk = {},
): InstructionFile[] {
  const root = realFolder(workspace);
  return readContextFiles(root, {
    ...walk,
    ...(walk.ceiling ? { ceiling: realFolder(walk.ceiling) } : {}),
    gate: { workspace: root, external: false },
  }).files.map(([path, file]) => [path, file.text]);
}

export interface InstructionOptions {
  /** False keeps to the workspace's own folder, for a runtime held to it. */
  ancestors?: boolean;
  /** See InstructionWalk. */
  ceiling?: string;
  /** See InstructionWalk: your own files and the workspace's memory are left out by it too. */
  excluded?: (path: string) => boolean;
  /**
   * Whether the project's files may read from outside it: what the person said for this
   * project. Without a yes a file that an import or a link leads out of the project to is not
   * read, and is named in `held`.
   */
  externalImports?: boolean;
  /** Whether a path is a credential file by its name, as the sandbox says: no such file is read. */
  credential?: (path: string) => boolean;
  /** The folder of the model's own memory, where the session keeps one: the start of its index is read. */
  memoryDir?: string;
}

/** Reads the files from disk: what a conversation keeps until it reads them again. */
export function readInstructions(
  workspace: string,
  home: string | undefined,
  noContextFiles: boolean,
  userHome?: string,
  options: InstructionOptions = {},
): InstructionSnapshot {
  // The workspace as the system names it: every folder above it is then where its name says,
  // and a file's place can be told from its name
  const root = realFolder(workspace);
  // One record of what is in the prompt for the three: a file reached twice, as your own and as
  // a folder's above the workspace, is yours and goes in once
  const seen = new Set<string>();
  const registered = new Set<string>();
  const loaded: LoadedInstruction[] = [];
  // Whose a file is. One that another imports is whose the importing file is.
  const scopes = new Map<string, LoadedInstruction['scope']>();
  const note =
    (scope: (path: string) => LoadedInstruction['scope']) =>
    (path: string, file: CappedText, parent?: string) => {
      const whose = (parent && scopes.get(parent)) || scope(path);
      scopes.set(path, whose);
      loaded.push({
        path,
        scope: whose,
        bytes: file.bytes,
        truncated: file.truncated,
        ...(parent ? { parent } : {}),
      });
    };
  const held: HeldFile[] = [];
  const gate: Gate = {
    workspace: root,
    // Your home and Circle's data folder are yours wherever they are kept
    places: [userHome ?? homedir(), ...(home ? [home] : [])],
    external: options.externalImports === true,
    ...(options.credential ? { credential: options.credential } : {}),
    ...(options.excluded ? { excluded: options.excluded } : {}),
    // One place is asked about once, under the first name that led to it
    held: (path, real) => {
      if (!held.some((file) => file.real === real)) held.push({ path, real });
    },
  };
  const rules: ImportRules = {
    gate,
    ...(userHome ? { userHome } : {}),
    seen,
  };
  // What a file of your own imports is yours, wherever it is; what a project's file imports
  // from outside the project waits for your word
  const imports = noContextFiles
    ? undefined
    : (path: string, text: string, owner: Owner) =>
        readImports(path, text, owner, rules);
  const waiting: ScopedRule[] = [];
  const reading: FolderReading = {
    seen,
    registered,
    gate,
    ...(options.excluded ? { excluded: options.excluded } : {}),
    ...(imports ? { imports } : {}),
  };
  const mine: Owner = { own: true };
  // One that the settings leave out is in the record as if it were in the prompt: no other
  // name reads it
  const admitted = (owner: Owner) => (path: string) => {
    const found = admitFile(path, gate, owner);
    if (!found.ok && found.why === 'excluded' && found.identity)
      seen.add(found.identity);
    return found;
  };
  const personal = formatMemoryFiles(
    personalSources(home, userHome, undefined, undefined, admitted(mine)),
    seen,
    noContextFiles,
    {
      read: note(() => 'user'),
      ...(imports
        ? { imports: (path, text) => imports(path, text, mine) }
        : {}),
      // Your own rules after your own files, and before anything of the project. Nobody else
      // wrote them: where their links and imports lead is yours to say
      more: () => {
        if (noContextFiles) return [];
        const folder = join(userHome ?? homedir(), RULES_FOLDER);
        const own = listRules(folder, root, 'user', reading);
        waiting.push(...own.waiting);
        return own.always
          .flatMap((path) => readRuleFile(path, root, 'user', reading))
          .map(([path, file, parent]) => ({
            path,
            file,
            ...(parent ? { parent } : {}),
          }));
      },
    },
  );
  const found = noContextFiles
    ? { files: [], rules: [] }
    : readContextFiles(root, {
        ...reading,
        ceiling:
          options.ancestors === false
            ? root
            : options.ceiling === undefined
              ? undefined
              : realFolder(options.ceiling),
      });
  waiting.push(...found.rules);
  const project = note(projectScope);
  for (const [path, file, parent] of found.files) project(path, file, parent);
  const workspaceOwner: Owner = { own: false };
  const index = options.memoryDir
    ? readMemoryIndex(options.memoryDir, options.credential)
    : undefined;
  return {
    personal,
    files: found.files.map(([path, file]) => [path, file.text]),
    memory: formatMemoryFiles(
      workspaceSources(
        root,
        undefined,
        undefined,
        admitted({ own: false, named: true, from: root }),
      ),
      seen,
      noContextFiles,
      {
        read: note(() => 'project'),
        ...(imports
          ? { imports: (path, text) => imports(path, text, workspaceOwner) }
          : {}),
      },
    ),
    loaded,
    held,
    rules: waiting,
    seen,
    ...(index ? { autoMemory: index } : {}),
  };
}

export { insideOf };

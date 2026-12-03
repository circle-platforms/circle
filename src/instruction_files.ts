import { dirname, join, resolve } from 'node:path';
import {
  CONTEXT_FILE_CAP,
  fileIdentity,
  formatMemoryFiles,
  personalSourcePaths,
  readCapped,
  workspaceSourcePaths,
  type CappedText,
} from './memory_sources.js';
import { readImports, type ImportRules } from './instruction_imports.js';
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
   * The files a project's instruction files import from outside the workspace that were not
   * read, because the person has not said that this project may: what there is to ask about.
   */
  held: string[];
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
 * folder of an agent, and last the one that stays on this machine.
 */
const FOLDER_FILES = [
  'AGENTS.override.md',
  'AGENTS.md',
  'AGENTS.MD',
  'CLAUDE.md',
  'CLAUDE.MD',
  join('.claude', 'CLAUDE.md'),
  join('.claude', 'AGENTS.md'),
  'CLAUDE.local.md',
];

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

/** The instruction files of those folders that exist, each once however many names reach it. */
export function contextFilePaths(
  workspace: string,
  walk: InstructionWalk = {},
): string[] {
  const seen = walk.seen ?? new Set<string>();
  const paths: string[] = [];
  for (const folder of instructionFolders(workspace, walk.ceiling))
    for (const name of FOLDER_FILES) {
      const path = join(folder, name);
      const identity = fileIdentity(path);
      if (!identity || seen.has(identity)) continue;
      seen.add(identity);
      // Left out under this name, it is not read under another either
      if (!walk.excluded?.(path)) paths.push(path);
    }
  return paths;
}

/** A project's instruction file, and after it the files it imports, each with the file that names it. */
type ReadFile = [path: string, file: CappedText, parent?: string];

function readContextFiles(
  workspace: string,
  walk: InstructionWalk,
  imports?: (
    path: string,
    text: string,
  ) => { path: string; file: CappedText; parent: string }[],
): ReadFile[] {
  const files: ReadFile[] = [];
  for (const path of contextFilePaths(workspace, walk))
    try {
      const file = readCapped(path);
      files.push([path, file]);
      for (const imported of imports?.(path, file.text) ?? [])
        files.push([imported.path, imported.file, imported.parent]);
    } catch {
      /* Gone since it was found: no instruction file here. */
    }
  return files;
}

export function discoverContextFiles(
  workspace: string,
  walk: InstructionWalk = {},
): InstructionFile[] {
  return readContextFiles(workspace, walk).map(([path, file]) => [
    path,
    file.text,
  ]);
}

export interface InstructionOptions {
  /** False keeps to the workspace's own folder, for a runtime held to it. */
  ancestors?: boolean;
  /** See InstructionWalk. */
  ceiling?: string;
  /** See InstructionWalk: your own files and the workspace's memory are left out by it too. */
  excluded?: (path: string) => boolean;
  /**
   * Whether the project's files may import from outside the workspace: what the person said for
   * this project. Without a yes such an import is not read, and is named in `held`.
   */
  externalImports?: boolean;
  /** Whether a path is a credential file by its name, as the sandbox says: no import reads one. */
  credential?: (path: string) => boolean;
}

/** Reads the files from disk: what a conversation keeps until it reads them again. */
export function readInstructions(
  workspace: string,
  home: string | undefined,
  noContextFiles: boolean,
  userHome?: string,
  options: InstructionOptions = {},
): InstructionSnapshot {
  // One record of what is in the prompt for the three: a file reached twice, as your own and as
  // a folder's above the workspace, is yours and goes in once
  const seen = new Set<string>();
  // Asked of your own files and the workspace's memory by the name each was looked for under.
  // One that is left out is in the record as if it were in the prompt: no other name reads it.
  const excluded = options.excluded
    ? (path: string): boolean => {
        if (!options.excluded!(path)) return false;
        const identity = fileIdentity(path);
        if (identity) seen.add(identity);
        return true;
      }
    : undefined;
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
  const held: string[] = [];
  const rules: ImportRules = {
    workspace,
    ...(userHome ? { userHome } : {}),
    seen,
    ...(options.excluded ? { excluded: options.excluded } : {}),
    ...(options.credential ? { credential: options.credential } : {}),
    external: options.externalImports === true,
    held: (path) => {
      if (!held.includes(path)) held.push(path);
    },
  };
  // What a file of your own imports is yours, wherever it is; what a project's file imports
  // from outside the workspace waits for your word
  const imports = (own: boolean) =>
    noContextFiles
      ? undefined
      : (path: string, text: string) => readImports(path, text, own, rules);
  const personal = formatMemoryFiles(
    personalSourcePaths(home, userHome, undefined, excluded),
    seen,
    noContextFiles,
    note(() => 'user'),
    imports(true),
  );
  const found = noContextFiles
    ? []
    : readContextFiles(
        workspace,
        {
          ceiling: options.ancestors === false ? workspace : options.ceiling,
          seen,
          ...(options.excluded ? { excluded: options.excluded } : {}),
        },
        imports(false),
      );
  // The one file of a folder that stays on this machine, by its name
  const project = note((path) =>
    /(^|[\\/])claude\.local\.md$/i.test(path) ? 'local' : 'project',
  );
  for (const [path, file, parent] of found) project(path, file, parent);
  return {
    personal,
    files: found.map(([path, file]) => [path, file.text]),
    memory: formatMemoryFiles(
      workspaceSourcePaths(workspace, undefined, excluded),
      seen,
      noContextFiles,
      note(() => 'project'),
      imports(false),
    ),
    loaded,
    held,
  };
}

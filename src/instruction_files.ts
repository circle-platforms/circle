import { dirname, join, resolve } from 'node:path';
import {
  fileIdentity,
  formatMemoryFiles,
  personalSourcePaths,
  readCappedText,
  workspaceSourcePaths,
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
    .map((pattern) =>
      globRegExp(normalizeGlobPath(expandUser(pattern), platform)),
    );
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

export function discoverContextFiles(
  workspace: string,
  walk: InstructionWalk = {},
): InstructionFile[] {
  const files: InstructionFile[] = [];
  for (const path of contextFilePaths(workspace, walk))
    try {
      files.push([path, readCappedText(path)]);
    } catch {
      /* Gone since it was found: no instruction file here. */
    }
  return files;
}

export interface InstructionOptions {
  /** False keeps to the workspace's own folder, for a runtime held to it. */
  ancestors?: boolean;
  /** See InstructionWalk. */
  ceiling?: string;
  /** See InstructionWalk: your own files and the workspace's memory are left out by it too. */
  excluded?: (path: string) => boolean;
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
  const kept = (paths: string[]): string[] =>
    paths.filter((path) => {
      if (!options.excluded?.(path)) return true;
      const identity = fileIdentity(path);
      if (identity) seen.add(identity);
      return false;
    });
  const personal = formatMemoryFiles(
    kept(personalSourcePaths(home, userHome)),
    seen,
    noContextFiles,
  );
  const files = noContextFiles
    ? []
    : discoverContextFiles(workspace, {
        ceiling: options.ancestors === false ? workspace : options.ceiling,
        seen,
        ...(options.excluded ? { excluded: options.excluded } : {}),
      });
  return {
    personal,
    files,
    memory: formatMemoryFiles(
      kept(workspaceSourcePaths(workspace)),
      seen,
      noContextFiles,
    ),
  };
}

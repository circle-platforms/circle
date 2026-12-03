import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatMemorySources, readCappedText } from './memory_sources.js';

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
  /** The project's instruction files, in the order the prompt has them. */
  files: InstructionFile[];
  /** The memory section of the prompt, or nothing when there is no memory file. */
  memory: string;
}

export function discoverContextFiles(workspace: string): InstructionFile[] {
  const files: InstructionFile[] = [];
  const seen = new Set<string>();
  // This folder only. A parent checkout's AGENTS.md must not describe a
  // different repository to a session opened in a subdirectory.
  const directory = resolve(workspace);
  for (const name of [
    'AGENTS.override.md',
    'AGENTS.md',
    'AGENTS.MD',
    'CLAUDE.md',
    'CLAUDE.MD',
  ]) {
    const path = join(directory, name);
    try {
      // bigint: see fileIdentity in memory_sources.ts
      const stat = statSync(path, { bigint: true });
      const identity = `${stat.dev}:${stat.ino}`;
      if (!stat.isFile() || seen.has(identity)) continue;
      seen.add(identity);
      files.push([path, readCappedText(path)]);
    } catch {
      /* No instruction file here. */
    }
  }
  return files;
}

/** Reads the files from disk: what a conversation keeps until it reads them again. */
export function readInstructions(
  workspace: string,
  home: string | undefined,
  noContextFiles: boolean,
  userHome?: string,
): InstructionSnapshot {
  const files = noContextFiles ? [] : discoverContextFiles(workspace);
  return {
    files,
    memory: formatMemorySources(
      workspace,
      home,
      files.map(([path]) => path),
      noContextFiles,
      userHome,
    ),
  };
}

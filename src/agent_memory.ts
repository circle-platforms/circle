// A subagent's own memory: the folder its definition's `memory` key gives it, kept between the
// times it is started. It is laid out as the model's own memory is (auto_memory.ts): an index,
// `MEMORY.md`, whose start is in the subagent's prompt, and a markdown file for each memory,
// which the subagent writes with its ordinary file tools.
import { join, relative, resolve } from 'node:path';
import {
  AUTO_MEMORY_INDEX,
  folderCanBeMade,
  INDEX_BYTES,
  INDEX_LINES,
  plainMemoryText,
  readMemoryIndex,
  type MemoryIndex,
} from './auto_memory.js';
import { canonicalPath } from './paths.js';

/** Where a subagent's memory is kept, and with that who else reads it. */
export type AgentMemoryScope = 'user' | 'project' | 'local';

/** The folders under `.circle` in a workspace that hold the memories of its subagents. */
export const PROJECT_AGENT_MEMORY = 'agent-memory';
export const LOCAL_AGENT_MEMORY = 'agent-memory-local';

/**
 * The folder name of a subagent's memory. A pack's subagent is called `<pack>:<name>`, and a
 * colon is no part of a folder's name on Windows: `+` stands for it, which no name has.
 */
export function agentMemoryFolder(name: string): string {
  return name.replaceAll(':', '+');
}

/**
 * Where a subagent's memory is: for `user` in Circle's data folder, the same in every project;
 * for `project` under the workspace's `.circle`, where it can be shared with the repository;
 * for `local` beside that, for what stays on this machine.
 */
export function agentMemoryDir(
  scope: AgentMemoryScope,
  name: string,
  places: { home: string; workspace: string },
): string {
  const folder = agentMemoryFolder(name);
  return scope === 'user'
    ? join(places.home, 'agent-memory', folder)
    : join(
        places.workspace,
        '.circle',
        scope === 'project' ? PROJECT_AGENT_MEMORY : LOCAL_AGENT_MEMORY,
        folder,
      );
}

/**
 * Where a subagent's memory folder leads, or why it is not used: a folder that cannot be made
 * (a name under a file, a link to nothing), or for one in a workspace a folder that a link on
 * the way leads elsewhere. A repository can carry a link under any name, and a subagent's
 * writes to its memory are not asked about: a folder that leads out of its place is not one.
 * `workspace` is the workspace the folder is in; a folder of the person's own has none.
 */
export function agentMemoryProblem(
  dir: string,
  workspace?: string,
): { real: string } | { held: string } {
  if (!folderCanBeMade(dir)) return { held: 'its folder cannot be made' };
  let real: string;
  try {
    real = canonicalPath(dir);
  } catch {
    return { held: 'its folder cannot be made' };
  }
  if (workspace === undefined) return { real };
  let root: string;
  try {
    root = canonicalPath(workspace);
  } catch {
    return { held: 'its folder cannot be made' };
  }
  const expected = resolve(root, relative(resolve(workspace), resolve(dir)));
  const same =
    process.platform === 'win32' || process.platform === 'darwin'
      ? real.toLowerCase() === expected.toLowerCase()
      : real === expected;
  return same ? { real } : { held: 'its folder is a link' };
}

/**
 * The index of a subagent's memory as its prompt has it. A memory of the person's own (`user`)
 * is read wherever its links lead; one kept in the workspace is the project's, and is read
 * only where it stays in the workspace.
 */
export function readAgentMemoryIndex(
  dir: string,
  scope: AgentMemoryScope,
  workspace: string,
  credential?: (path: string) => boolean,
): MemoryIndex | undefined {
  return readMemoryIndex(
    dir,
    credential,
    scope === 'user' ? undefined : { workspace },
  );
}

const KEPT: Record<AgentMemoryScope, string> = {
  user: 'between the times you are started, in every project',
  project:
    'between the times you are started in this project, and shared with whoever works on it',
  local: 'between the times you are started in this project, on this machine',
};

/**
 * What a subagent's prompt says of its memory: the folder, the start of its index when it has
 * entries, and how memories are kept. `contract` is the paragraph every such prompt has
 * (prompts/session/agent-memory.md).
 */
export function agentMemorySection(
  dir: string,
  scope: AgentMemoryScope,
  index: MemoryIndex | undefined,
  contract: string,
): string {
  // A folder's name is the person's or a repository's: it cannot end the tag it is named in
  const folder = plainMemoryText(dir).replace(/["<>\n]/g, '_');
  const shown = index
    ? index.text +
      (index.truncated
        ? `\n[the index goes on: you are shown its first ${INDEX_LINES} lines or ${INDEX_BYTES.toLocaleString('en-US')} bytes. Shorten it]`
        : '')
    : `${AUTO_MEMORY_INDEX} has no entries yet.`;
  return (
    `<agent_memory folder="${folder}" kept="${KEPT[scope]}">\n${shown}\n</agent_memory>\n\n` +
    contract
  );
}

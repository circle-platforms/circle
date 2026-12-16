import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';

/** Why a workspace folder cannot be worked in now. */
export type FolderProblem = 'missing' | 'not-a-folder' | 'unreadable';

/**
 * What is wrong with a workspace folder at this moment, or undefined when it can be worked in.
 * A session outlives its folder: it can be deleted, renamed, replaced by a file or closed to
 * this user while the conversation is open, and it can come back.
 */
export function folderProblem(path: string): FolderProblem | undefined {
  try {
    if (!statSync(path).isDirectory()) return 'not-a-folder';
    // Entering it is what a command needs; on Windows this only asks whether it is there
    accessSync(path, constants.X_OK);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP'
      ? 'missing'
      : 'unreadable';
  }
}

/** One sentence that names the folder and what happened to it, for the person and the model. */
export function folderProblemText(
  path: string,
  problem: FolderProblem,
): string {
  if (problem === 'missing')
    return `The workspace folder ${path} no longer exists: it was deleted, renamed or moved.`;
  if (problem === 'not-a-folder')
    return `The workspace folder ${path} is not a folder any more: a file has its name.`;
  return `The workspace folder ${path} cannot be opened: permission denied.`;
}

/** A workspace folder that cannot be worked in, as an error that says so. */
export class WorkspaceFolderError extends Error {
  readonly code = 'WORKSPACE_FOLDER';
  constructor(
    readonly path: string,
    readonly problem: FolderProblem,
    consequence = '',
  ) {
    super(
      folderProblemText(path, problem) + (consequence ? ` ${consequence}` : ''),
    );
  }
}

/** Throws when the folder cannot be worked in. `consequence` says what did not happen. */
export function requireFolder(path: string, consequence = ''): void {
  const problem = folderProblem(path);
  if (problem) throw new WorkspaceFolderError(path, problem, consequence);
}

/**
 * The first of these folders a process can start in, else the user's home or the system's
 * temporary folder: what Circle starts for itself, a hook above all, must not depend on the
 * workspace still being there.
 */
export function startableFolder(...folders: (string | undefined)[]): string {
  for (const folder of [...folders, homedir(), tmpdir()])
    if (folder && existsSync(folder) && !folderProblem(folder)) return folder;
  return tmpdir();
}

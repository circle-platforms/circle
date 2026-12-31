import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';

/** Why a workspace folder cannot be worked in now. */
export type FolderProblem = 'missing' | 'not-a-folder' | 'unreadable';

/**
 * What is wrong with a workspace folder at this moment, or undefined when it can be worked in.
 * A session outlives its folder: it can be deleted, renamed, replaced by a file or closed to
 * this user while the conversation is open, and it can come back.
 */
export function folderProblem(
  path: string,
  detail?: { errno?: string },
): FolderProblem | undefined {
  try {
    if (!statSync(path).isDirectory()) return 'not-a-folder';
    // Entering it is what a command needs; on Windows this only asks whether it is there
    accessSync(path, constants.X_OK);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (detail) detail.errno = code;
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
  /** For the window, which says it in its own language. */
  readonly detail: string;
  readonly reason: FolderProblem;
  constructor(
    readonly path: string,
    readonly problem: FolderProblem,
    consequence = '',
  ) {
    super(
      folderProblemText(path, problem) + (consequence ? ` ${consequence}` : ''),
    );
    this.detail = path;
    this.reason = problem;
  }
}

/** What the model and the person are told about a command in a folder that cannot be worked in. */
export const COMMAND_NOT_RUN =
  'The command was not run. Writing a file inside a deleted folder creates it again, empty but for that file; otherwise commands work again once the folder is back.';

/** Added to the answer of a write that made the workspace folder again. */
export function folderMadeAgainText(path: string): string {
  return `The workspace folder ${path} no longer existed. This write created it again, and it holds nothing else of what was there.`;
}

/** What the model is told once when the folder goes away under an open conversation, and once when it is back. */
export function folderChangeForModel(
  path: string,
  problem: FolderProblem | undefined,
): string {
  if (!problem)
    return `[Circle system] The workspace folder ${path} is there again. It may not hold what it held before: read a file again before you rely on it.`;
  return (
    `[Circle system] ${folderProblemText(path, problem)} Commands cannot run and its files cannot be read until it is back. ` +
    (problem === 'missing'
      ? 'A write inside it makes the folder again, empty but for what is written. '
      : '') +
    'Say so to the user, and do not make it again unless they want that.'
  );
}

/** The same for the person, on one line. */
export function folderChangeForPerson(
  path: string,
  problem: FolderProblem | undefined,
  chinese = false,
): string {
  const words: Record<FolderProblem | 'back', [string, string]> = {
    back: ['workspace folder is back', '工作区文件夹已恢复'],
    missing: ['workspace folder is gone', '工作区文件夹已不存在'],
    'not-a-folder': [
      'workspace folder is now a file',
      '工作区文件夹已变成文件',
    ],
    unreadable: ['workspace folder cannot be opened', '工作区文件夹打不开'],
  };
  const parts = [words[problem ?? 'back'][chinese ? 1 : 0], path];
  if (problem)
    parts.push(
      chinese ? '恢复之前不能运行命令' : 'commands cannot run until it is back',
    );
  return parts.join(' · ');
}

/** What the model is told when its conversation went back from a deleted worktree to the project. */
export function lostWorktreeForModel(worktree: string, project: string) {
  return {
    // Read by the notice of a folder that goes away: this one is there
    id: `workspace-folder:there:${randomUUID()}`,
    role: 'user' as const,
    internal: 'workspace-folder',
    content: `[Circle system] The worktree ${worktree} this conversation worked in no longer exists. The conversation goes on in the project itself, ${project}, without a worktree of its own: what you change now is changed in the project. Uncommitted changes of the worktree are gone; read a file again before you rely on it.`,
  };
}
export function lostWorktreeForPerson(
  worktree: string,
  project: string,
  chinese = false,
): string {
  return chinese
    ? `工作树已不存在 · ${worktree} · 会话改在项目中继续 · ${project}`
    : `worktree is gone · ${worktree} · this conversation goes on in the project · ${project}`;
}

/** Throws when the folder cannot be worked in. `consequence` says what did not happen. */
export function requireFolder(path: string, consequence = ''): void {
  const problem = folderProblem(path);
  if (problem) throw new WorkspaceFolderError(path, problem, consequence);
}

/**
 * The folder Circle was started in. Asked only where it is needed: a shell can stand in a
 * folder another one deleted, and `circle --version` or a folder named in full need none.
 */
export function startedIn(): string {
  try {
    return process.cwd();
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    throw new Error(
      code === 'ENOENT'
        ? 'The current folder no longer exists (it was deleted or moved). Start Circle from a folder that exists.'
        : `The current folder cannot be read (${code ?? String(error)}). Start Circle from another folder.`,
    );
  }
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

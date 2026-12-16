import { t } from '../i18n';
import type { WorkspaceFolderState } from './types';

/** What is wrong with a conversation's folder, in the window's language. */
export function folderProblemText(
  state: WorkspaceFolderState,
  path: string,
): string {
  if (state === 'missing')
    return t('folder {path} is gone: it was deleted, renamed or moved', {
      path,
    });
  if (state === 'not-a-folder')
    return t('{path} is not a folder any more: a file has its name', { path });
  if (state === 'unreadable')
    return t('folder {path} cannot be opened: permission denied', { path });
  return t('{path} leads to another folder now', { path });
}

/** The same beside the folder's own path, which is not said again. */
export function folderStateText(state: WorkspaceFolderState): string {
  if (state === 'missing') return t('gone: deleted, renamed or moved');
  if (state === 'not-a-folder') return t('a file now, not a folder');
  if (state === 'unreadable') return t('cannot be opened: permission denied');
  return t('leads to another folder now');
}

/** What that means for the conversation: one line under the first. */
export function folderConsequenceText(state: WorkspaceFolderState): string {
  return state === 'elsewhere'
    ? t('this conversation does not go on there')
    : t('commands cannot run until the folder is back');
}

/** The runtime's own error about a folder, which it sends in English with the parts beside it. */
export function folderErrorText(
  code: string | undefined,
  state: string | undefined,
  path: string | undefined,
): string | undefined {
  if (
    code !== 'WORKSPACE_FOLDER' ||
    !path ||
    (state !== 'missing' && state !== 'not-a-folder' && state !== 'unreadable')
  )
    return undefined;
  return folderProblemText(state, path);
}

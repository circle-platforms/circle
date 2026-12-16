import { t } from '../i18n';

/** Why a conversation cannot move to another checkout or folder now, in the window's language. */
export function moveError(message: string): string {
  switch (message) {
    case 'restore this session before continuing':
      return t('restore this session before continuing');
    case 'task conversations use their own worktree':
      return t('task conversations use their own worktree');
    case "stop this session's native resources and tasks before moving it":
      return t(
        "stop this session's native resources and tasks before moving it",
      );
    case "stop this session's tasks before moving it":
      return t("stop this session's tasks before moving it");
    case 'stop this session before moving it':
      return t('stop this session before moving it');
    case 'finish or remove queued messages before switching checkouts':
      return t('finish or remove queued messages before switching checkouts');
    case 'execution location changed; reopen the worktree menu':
      return t('execution location changed; reopen the worktree menu');
    case 'execution branch changed; reopen the worktree menu':
      return t('execution branch changed; reopen the worktree menu');
    case 'destination branch changed; reopen the worktree menu':
      return t('destination branch changed; reopen the worktree menu');
    case 'wait for the worktree switch to finish':
      return t('wait for the worktree switch to finish');
    case 'wait for workspace actions to finish before moving this session':
      return t(
        'wait for workspace actions to finish before moving this session',
      );
    case 'the conversation is in this folder already':
      return t('the conversation is in this folder already');
    case 'this folder belongs to a task':
      return t('this folder belongs to a task');
    default:
      return message;
  }
}

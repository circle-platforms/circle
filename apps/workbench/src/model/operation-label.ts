import { t } from '../i18n';

/** Unknown protocol names stay in folded diagnostics, never become UI copy. */
export function operationLabel(service: string, method: string): string {
  const domains: Record<string, string> = {
    documents: t('files'),
    terminal: t('terminal'),
    git: t('git'),
    tasks: t('tasks'),
    delivery: t('github delivery'),
    operations: t('review records'),
    inputs: t('recovered inputs'),
    events: t('activity'),
  };
  const actions: Record<string, string> = {
    read: t('read file'),
    save: t('save file'),
    applyEdits: t('apply file edits'),
    refresh: t('refresh'),
    resolveSource: t('locate source'),
    readPlanFolder: t('read a plan folder file'),
    readImage: t('read a picture'),
    create: t('create'),
    restart: t('restart'),
    write: t('send terminal input'),
    resize: t('resize terminal'),
    signal: t('send signal to process'),
    close: t('close'),
    list: t('list items'),
    replay: t('read event history'),
    status: t('read status'),
    snapshot: t('read status'),
    diff: t('read differences'),
    push: t('push commits'),
    branches: t('list branches'),
    start: t('start'),
    enqueue: t('queue tasks'),
    cancel: t('cancel task'),
    retry: t('retry'),
    events: t('read event history'),
    settings: t('update settings'),
    review: t('record review'),
    artifacts: t('list task results'),
    readArtifact: t('read task result'),
    publish: t('publish pull request'),
    checks: t('read checks'),
    logs: t('read logs'),
    login: t('sign in to github'),
    ready: t('mark pull request ready'),
    resolve: t('resolve recovered input'),
  };
  return `${domains[service] ?? t('action')} · ${actions[method] ?? t('check the result')}`;
}

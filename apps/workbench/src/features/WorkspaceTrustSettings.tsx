import { FolderX } from 'lucide-react';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { SECTION_PARTS, SETTING_PARTS } from 'circle-design/components/section';
import { BASE } from 'circle-design/base';
import { useState } from 'react';
import { useRuntime } from '../app/context';
import {
  Button,
  ConfirmMain,
  Modal,
  Status,
  SECTION,
  SETTING,
} from '../components/common';
import {
  archiveStopsWork,
  removeWorkspace,
  trustListed,
  workspaceSessions,
} from '../model/session-management';
import { currentSession } from '../model/state';
import { workspaceLabel } from '../model/workspace-label';
import { folderProblemText } from '../model/folder-problem';
import type { Workspace } from '../model/types';
import { t, tn } from '../i18n';

/**
 * The folders this application has worked in. Trust decides whether Circle may
 * read a folder's own instructions, skills, commands and extensions. Removing one
 * takes that away and archives its sessions in one runtime step; nothing on disk
 * changes. The row goes with it: only a folder Circle trusts, works in, or still
 * has a conversation in view for is named here.
 */
export function WorkspaceTrustSettings({
  onReview,
  hidden,
}: {
  onReview: (workspaceId: string) => void;
  /** Workspaces that are not folders of their own, such as a task's isolated copy. */
  hidden?: ReadonlySet<string>;
}) {
  const { snapshot, runtime, perform, notify } = useRuntime();
  const [removing, setRemoving] = useState<Workspace | null>(null);
  const activeId = currentSession(snapshot).workspaceId;
  const remove = async (workspace: Workspace) => {
    // A refusal, such as a session waiting on an approval, changes nothing: the
    // dialog stays open and the error says why.
    const notice = await removeWorkspace(runtime, workspace);
    setRemoving(null);
    notify(notice);
  };
  const sessions = removing
    ? workspaceSessions(snapshot, removing.id).length
    : 0;
  const stops =
    !!removing && archiveStopsWork(workspaceSessions(snapshot, removing.id));
  return (
    <section className={`${SECTION} settings-block`}>
      <h2 className={SECTION_PARTS.title}>{t('workspace trust')}</h2>
      <p className={`${BASE.meta} panel-note`}>
        {t(
          'Circle reads a folder and runs in it only after you trust it. Trusting a folder lets Circle load the instructions, skills, commands and extensions that live in it.',
        )}
      </p>
      {snapshot.workspaces
        .filter(
          (workspace) =>
            !hidden?.has(workspace.id) &&
            trustListed(workspace, snapshot.sessions, activeId),
        )
        .map((workspace) => (
          <div className={SETTING} key={workspace.id}>
            <span className={SETTING_PARTS.text}>
              {workspaceLabel(workspace)}
              <small className={SETTING_PARTS.hint}>
                {workspace.folderProblem
                  ? folderProblemText(workspace.folderProblem, workspace.path)
                  : workspace.path}
              </small>
            </span>
            {!workspace.folderProblem && (
              <Status value={workspace.trusted ? 'trusted' : 'not trusted'} />
            )}
            <Button
              disabled={!!workspace.folderProblem}
              onClick={() => onReview(workspace.id)}
            >
              {t('review')}
            </Button>
            <Button
              className="danger"
              disabled={workspace.id === activeId}
              title={
                workspace.id === activeId
                  ? t('Circle is working in this folder now')
                  : undefined
              }
              onClick={() => setRemoving(workspace)}
            >
              {t('remove…')}
            </Button>
          </div>
        ))}
      <Modal
        open={!!removing}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title={t('remove {name}?', {
          name: removing ? workspaceLabel(removing) : '',
        })}
        confirm={{ tone: 'danger' }}
      >
        {removing && (
          <>
            <ConfirmMain icon={<FolderX size={18} />}>
              <p>{removing.path}</p>
              <p>
                {t(
                  'Circle stops trusting this folder and hides its conversations from the sidebar. The files stay where they are, and so does the history: archived sessions stay under all sessions, and opening the folder again trusts it once you confirm.',
                )}
              </p>
              {stops && (
                <p>
                  {t(
                    'Terminal tabs and tasks still running in these conversations stop.',
                  )}
                </p>
              )}
              <p className={BASE.meta}>
                {tn(sessions, '{n} conversation', '{n} conversations')}
              </p>
            </ConfirmMain>
            <div className={DIALOG_PARTS.foot}>
              <Button onClick={() => setRemoving(null)}>{t('cancel')}</Button>
              <Button
                className="danger"
                onClick={() => perform(() => remove(removing))}
              >
                {t('remove workspace')}
              </Button>
            </div>
          </>
        )}
      </Modal>
    </section>
  );
}

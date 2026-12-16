import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { KV_PARTS, kvClass } from 'circle-design/components/description-list';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { BASE } from 'circle-design/base';
import { useEffect, useRef, useState } from 'react';
import { useRuntime } from '../app/context';
import { Button } from '../components/common';
import { desktopHost, folderOpenMessage, openNativeWorkspace } from '../host';
import { t } from '../i18n';
import { folderStateText } from '../model/folder-problem';
import { moveError } from '../model/move-error';
import type { Session } from '../model/types';

/**
 * `/cd`: the conversation goes on in a folder chosen in the system's dialog, which opens at once.
 * A folder without trust is trusted with the move, and the dialog says what that means.
 */
export function MoveSession({
  session,
  onClose,
}: {
  session: Session;
  onClose: () => void;
}) {
  const { snapshot, runtime, notify } = useRuntime();
  const [chosen, setChosen] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const opened = useRef(false);
  const from =
    session.executionPath ??
    snapshot.workspaces.find((item) => item.id === session.workspaceId)?.path ??
    '';
  const target = snapshot.workspaces.find((item) => item.id === chosen);
  const choose = async () => {
    setError('');
    setBusy(true);
    try {
      const id = await openNativeWorkspace(runtime);
      if (id) setChosen(id);
      // The system's dialog was cancelled, and this one has nothing else to ask
      else if (!target) onClose();
    } catch (failure) {
      setError(folderOpenMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    if (desktopHost()) void choose();
    else setError(t('choosing a folder needs the desktop application'));
  }, []);
  const move = async () => {
    if (!target) return;
    setError('');
    setBusy(true);
    try {
      if (!target.trusted)
        await runtime.request('trust-workspace', {
          enabled: true,
          workspaceId: target.id,
        });
      await runtime.request('move-session', {
        id: session.id,
        workspaceId: target.id,
      });
      notify(t('conversation moved'));
      onClose();
    } catch (failure) {
      setError(moveError((failure as Error).message));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className={DIALOG_PARTS.body}>
        <dl className={`${kvClass()} checkout-locations`}>
          <dt>{t('current location')}</dt>
          <dd>
            <bdi dir="ltr">{from}</bdi>
            {session.folderProblem && (
              <small className={KV_PARTS.muted}>
                {folderStateText(session.folderProblem)}
              </small>
            )}
          </dd>
          <dt>{t('destination')}</dt>
          <dd>
            {target ? (
              <bdi dir="ltr">{target.path}</bdi>
            ) : (
              t('no folder chosen')
            )}
          </dd>
        </dl>
        {target && (
          <p className={`${BASE.meta} checkout-move-note`}>
            {t(
              'the history comes along; files and uncommitted changes stay where they are',
            )}
          </p>
        )}
        {target && !target.trusted && (
          <p className="checkout-move-note">
            {t(
              "Circle can load this workspace's instructions, skills, commands, settings, extensions and hooks after you trust it. Extensions and hooks run code.",
            )}
          </p>
        )}
        {error && (
          <p role="alert" className={`${FIELD_PARTS.error} checkout-move-note`}>
            {error}
          </p>
        )}
      </div>
      <div className={DIALOG_PARTS.foot}>
        <Button onClick={onClose} disabled={busy}>
          {t('cancel')}
        </Button>
        <Button
          onClick={() => void choose()}
          disabled={busy || !desktopHost()}
          className={target ? undefined : 'primary'}
        >
          {target ? t('choose another folder…') : t('choose folder…')}
        </Button>
        {target && (
          <Button
            className="primary"
            disabled={busy}
            onClick={() => void move()}
          >
            {target.trusted ? t('move here') : t('trust and move here')}
          </Button>
        )}
      </div>
    </>
  );
}

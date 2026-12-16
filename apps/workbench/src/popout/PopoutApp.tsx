import { EMPTY_PARTS } from 'circle-design/components/empty-state';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { toastClass, TOAST_PARTS } from 'circle-design/components/toast';
import { Tooltip } from 'radix-ui';
import { useEffect, useState } from 'react';
import { useRuntime } from '../app/context';
import { EMPTY_STATE } from '../components/common';
import { ModeChromeProvider } from '../features/mode-chrome';
import { NativeBrowser } from '../features/NativeBrowser';
import { TerminalMode } from '../features/TerminalMode';
import { desktopHost } from '../host';
import { t } from '../i18n';
import { DraftProvider } from '../app/draft';
import type { AddToDraft } from '../model/draft-attachments';
import { TOOLTIP_DELAY_MS } from '../model/tooltip';
import { connectWorkspaceStreams } from '../model/workspace-client';
import { applyTheme } from '../theme';
import type { PopoutKind } from '../../../desktop/src/contracts';
import '../styles/popout.css';

// What a mode adds to a message box goes to the main window, which keeps the drafts: a
// page screenshot or a terminal selection, and nothing else.
const toMainWindow: AddToDraft = async (sessionId, attachment) => {
  const host = desktopHost();
  const { id, name, kind, mime, size, content } = attachment;
  if (
    !host?.popoutAttach ||
    (kind !== 'image' && kind !== 'file') ||
    mime === undefined ||
    size === undefined
  )
    throw Error(t('action failed'));
  try {
    return await host.popoutAttach(sessionId, {
      id,
      name,
      kind,
      mime,
      size,
      content,
    });
  } catch (error) {
    // The main process says so in English; the window says it in its language.
    if (
      error instanceof Error &&
      error.message === 'the main window did not answer'
    )
      throw Error(t('the main window did not answer'));
    throw error;
  }
};

/**
 * The page of a window a mode of the drawer was popped out into: that one mode of that
 * conversation across the whole window, and the way back into the drawer. It shows the
 * same browser and the same terminals as the drawer would; nothing of the conversation
 * is on it. What it adds to the message box goes to the main window's.
 */
export function PopoutApp({
  kind,
  sessionId,
}: {
  kind: PopoutKind;
  sessionId: string;
}) {
  const { snapshot, notice, notify } = useRuntime();
  const session = snapshot.sessions.find((item) => item.id === sessionId);
  const dock = () => void desktopHost()?.popoutDock(kind, sessionId);
  const workspaceId = session?.executionWorkspaceId ?? session?.workspaceId;
  useEffect(() => {
    if (!workspaceId) return;
    return connectWorkspaceStreams(workspaceId, sessionId, (error) =>
      notify(String(error)),
    );
  }, [sessionId, workspaceId]);
  // The theme and the text size the main window has, and the system's light or dark
  // while the theme follows it.
  const { theme, textSize } = snapshot.settings;
  useEffect(() => {
    const apply = () => applyTheme(theme, textSize);
    apply();
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [theme, textSize]);
  // The main window can open a page or select a new shell here, as in the drawer.
  const [address, setAddress] = useState<{ url: string; request: number }>();
  const [requestedTerminal, setRequestedTerminal] = useState<string>();
  useEffect(() => {
    const host = desktopHost();
    const read =
      kind === 'browser' ? host?.popoutAddress : host?.popoutTerminal;
    const listen =
      kind === 'browser' ? host?.onPopoutAddress : host?.onPopoutTerminal;
    if (!read) return;
    const take = () =>
      void read().then(
        (target) => {
          if (!target) return;
          if (kind === 'terminal') setRequestedTerminal(target);
          else
            setAddress((last) => ({
              url: target,
              request: (last?.request ?? 0) + 1,
            }));
        },
        () => {},
      );
    const stop = listen?.(take);
    take();
    return stop;
  }, [kind]);
  // The conversation was deleted: there is nothing left for this window to show.
  const gone = !session && snapshot.sessions.length > 0;
  useEffect(() => {
    if (gone) dock();
  }, [gone]);
  if (!session)
    return (
      <div className={`${EMPTY_STATE} empty-state popout-empty`}>
        <p className={EMPTY_PARTS.text} role="status">
          {t('this conversation is gone')}
        </p>
      </div>
    );
  return (
    <Tooltip.Provider delayDuration={TOOLTIP_DELAY_MS}>
      <DraftProvider value={toMainWindow}>
        <ModeChromeProvider
          value={{
            canBeWhole: false,
            whole: false,
            onWhole: () => {},
            onDock: dock,
          }}
        >
          {/* The drawer's own markup, so the mode looks as it does there. */}
          <aside
            className={`${WB_PARTS.drawer} inspector work-drawer popout`}
            data-inspector-panel={kind}
            aria-label={t('work drawer')}
          >
            <div className="inspector-body flush">
              <div
                className="inspector-resource-view"
                data-inspector-resource={kind}
              >
                {kind === 'browser' ? (
                  <NativeBrowser
                    sessionId={sessionId}
                    target={address?.url}
                    targetRequest={address?.request}
                  />
                ) : (
                  <TerminalMode
                    sessionId={sessionId}
                    requestedTerminal={requestedTerminal}
                    visible
                  />
                )}
              </div>
            </div>
          </aside>
        </ModeChromeProvider>
      </DraftProvider>
      {/* Notices, as the main window shows them */}
      {notice && (
        <div
          className={`${toastClass()} toast`}
          data-tone="neutral"
          role="status"
        >
          <div className={TOAST_PARTS.body}>
            <p className={TOAST_PARTS.text}>{notice}</p>
          </div>
        </div>
      )}
    </Tooltip.Provider>
  );
}

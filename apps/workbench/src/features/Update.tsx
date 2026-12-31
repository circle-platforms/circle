import {
  BANNER_PARTS,
  bannerActionClass,
  bannerClass,
} from 'circle-design/components/banner';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { SECTION_PARTS } from 'circle-design/components/section';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import {
  PROGRESS_PARTS,
  progressClass,
} from 'circle-design/components/progress';
import { BASE } from 'circle-design/base';
import { pickNoticeLine } from '../model/indexed-line';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { ArrowDownToLine, RotateCw } from 'lucide-react';
import type { UpdateAction, UpdateState } from '../../../desktop/src/contracts';
import { formatDesktopError } from '../model/desktop-error-text';
import { desktopHost } from '../host';
import { useRuntime } from '../app/context';
import {
  Button,
  ConfirmMain,
  CopyableText,
  Modal,
  TechDetails,
} from '../components/common';
import { t } from '../i18n';
import { updateActions } from './update-actions';

export { updateActions };

/** The application's own update, from the desktop host; null in the browser preview. */
export function useUpdate(): {
  state: UpdateState | null;
  act: (action: UpdateAction) => void;
} {
  const host = desktopHost();
  const { perform } = useRuntime();
  const [state, setState] = useState<UpdateState | null>(null);
  useEffect(() => {
    if (!host?.updateState) return;
    let live = true;
    void host.updateState().then((value) => live && setState(value));
    const stop = host.onUpdate((value) => setState(value));
    return () => {
      live = false;
      stop();
    };
  }, [host]);
  return {
    state: host?.updateState ? state : null,
    act: (action) =>
      perform(async () => {
        setState(await host!.update(action));
      }),
  };
}

const UNUSED_MS = 5 * 60_000;
/** Whether the person has used the window within the last minutes: they are there, and a restart would come under their hands. */
function useRecentUse(): boolean {
  const [recent, setRecent] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const use = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setRecent(false), UNUSED_MS);
      setRecent(true);
    };
    const kinds = ['pointerdown', 'keydown', 'wheel'] as const;
    for (const kind of kinds)
      window.addEventListener(kind, use, { capture: true, passive: true });
    return () => {
      clearTimeout(timer);
      for (const kind of kinds)
        window.removeEventListener(kind, use, { capture: true });
    };
  }, []);
  return recent;
}
/** Displays minimum Circle version requirements from Hub/packs and triggers desktop Updater according to mode. */
export function VersionRequirementBanner() {
  const { snapshot, runtime } = useRuntime();
  const { state, act } = useUpdate();
  const recentUse = useRecentUse();
  const requirement = snapshot.versionRequirement;
  const active = Boolean(requirement && requirement.status !== 'dismissed');
  const autoTrigger = Boolean(
    active &&
    requirement &&
    (requirement.mode === 'auto' || requirement.status === 'updating'),
  );
  // Nobody has said that the restart may cut what is at work: it waits, or the person presses the button
  const held =
    requirement?.mode === 'auto' && (snapshot.working === true || recentUse);
  const checkedRef = useRef<string | undefined>(undefined);
  const downloadedRef = useRef<string | undefined>(undefined);
  const installedRef = useRef<string | undefined>(undefined);
  const actRef = useRef(act);
  actRef.current = act;
  useEffect(() => {
    if (!autoTrigger || !requirement || !state) return;
    if (
      checkedRef.current !== requirement.requiredVersion &&
      ['idle', 'current', 'failed'].includes(state.phase)
    ) {
      checkedRef.current = requirement.requiredVersion;
      actRef.current('check');
      return;
    }
    if (
      state.phase === 'available' &&
      !state.page &&
      downloadedRef.current !== state.version
    ) {
      downloadedRef.current = state.version;
      actRef.current('download');
      return;
    }
    if (
      state.phase === 'ready' &&
      !state.linux?.sandbox &&
      !held &&
      installedRef.current !== state.version
    ) {
      installedRef.current = state.version;
      actRef.current('install');
    }
  }, [autoTrigger, requirement, state, held]);
  if (!active || !requirement) return null;
  const summary =
    state?.phase === 'failed'
      ? pickNoticeLine(snapshot.runtime, 'update_failed')
      : requirement.status === 'updating'
        ? pickNoticeLine(snapshot.runtime, 'update_started')
        : requirement.status === 'pending'
          ? pickNoticeLine(snapshot.runtime, 'update_required')
          : undefined;
  const text =
    requirement.status === 'updating'
      ? t(
          'Circle {current} is upgrading to meet minimum required {required} ({source}). Restart Circle once ready.',
          {
            current: requirement.currentVersion,
            required: requirement.requiredVersion,
            source: requirement.sourceName,
          },
        )
      : t(
          'Circle {current} is older than {required} required by {source}. Restart Circle after upgrading.',
          {
            current: requirement.currentVersion,
            required: requirement.requiredVersion,
            source: requirement.sourceName,
          },
        );
  const meta =
    state?.phase === 'downloading'
      ? t('downloading Circle {version} · {percent}%', {
          version: state.version,
          percent: percent(state),
        })
      : state?.phase === 'ready'
        ? t(
            held && !state.linux?.sandbox
              ? 'Circle {version} is downloaded. It is installed once the goals, loops, turns and background jobs have ended and the window has not been used for five minutes, or when you restart now.'
              : 'Circle {version} is ready to install',
            { version: state.version },
          )
        : state?.phase === 'failed'
          ? state.errorNumber !== undefined
            ? formatDesktopError({
                message: state.error,
                errorNumber: state.errorNumber,
                errorLevel: state.errorLevel ?? 'error',
              }).inline
            : t('update failed: {error}', { error: state.error })
          : state?.phase === 'installing'
            ? t('restarting…')
            : '';
  return (
    <div
      className={`${bannerClass({ tone: 'info', page: true })} version-requirement-banner`}
      role="region"
      aria-label={t('Circle update')}
    >
      <div className={BANNER_PARTS.in}>
        <ArrowDownToLine
          className={BANNER_PARTS.icon}
          size={16}
          aria-hidden="true"
        />
        <div className={`${BANNER_PARTS.body} version-requirement-banner-text`}>
          {summary ? (
            <TechDetails
              summary={
                <span className={BANNER_PARTS.title} role="status">
                  {summary}
                </span>
              }
            >
              {text} {state?.phase === 'failed' && meta}
            </TechDetails>
          ) : (
            <span className={BANNER_PARTS.title} role="status">
              {text}
            </span>
          )}
          {meta && !(summary && state?.phase === 'failed') && (
            <span
              className={`${BANNER_PARTS.text} version-requirement-banner-meta`}
            >
              {meta}
            </span>
          )}
        </div>
        <div
          className={`${BANNER_PARTS.actions} version-requirement-banner-actions`}
        >
          {requirement.status === 'pending' && requirement.mode !== 'auto' && (
            <>
              <Button
                className={bannerActionClass({ main: true })}
                onClick={() =>
                  void runtime.request('confirm-version-upgrade', {})
                }
              >
                {t('update now')}
              </Button>
              <Button
                className={bannerActionClass()}
                onClick={() =>
                  void runtime.request('dismiss-version-requirement', {})
                }
              >
                {t('later')}
              </Button>
            </>
          )}
          {state?.phase === 'available' && state.page && (
            <Button
              className={bannerActionClass()}
              onClick={() => window.open(state.page!, '_blank')}
            >
              {t('open release page')}
            </Button>
          )}
          {state?.phase === 'ready' && (
            <Button
              className={bannerActionClass({ main: true })}
              onClick={() => act('install')}
            >
              {t('restart to update')}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

const percent = (state: { received: number; total: number }) =>
  state.total ? Math.floor((state.received * 100) / state.total) : 0;

function sandboxCommands(folder: string): string {
  const path = `${folder}/chrome-sandbox`;
  return `sudo chown root:root ${path}\nsudo chmod 4755 ${path}`;
}

function LinuxGuide({
  folder,
  sandbox,
  manual,
  after,
}: {
  folder: string;
  sandbox: boolean;
  manual: boolean;
  after?: boolean;
}) {
  const commands = sandboxCommands(folder);
  if (after)
    return (
      <div className={`${SECTION_PARTS.text} linux-update-steps`}>
        <p>
          {t(
            'Circle was updated. Give chrome-sandbox to root again, or it will not start:',
          )}
        </p>
        <CopyableText text={commands} label={t('copy command')} />
      </div>
    );
  if (!manual)
    return sandbox ? (
      <div className={`${SECTION_PARTS.text} linux-update-steps`}>
        <p>
          {t(
            'This copy will quit and replace {folder}. It will not start again until chrome-sandbox belongs to root.',
            { folder },
          )}
        </p>
        <CopyableText text={commands} label={t('copy command')} />
      </div>
    ) : null;
  return (
    <ol className={`${SECTION_PARTS.text} linux-update-steps`}>
      <li>{t('Quit Circle before replacing it.')}</li>
      <li>
        {t(
          'Delete the old Circle-linux folder, then unpack. The archive always creates that folder, so unpacking beside it collides, and unpacking onto the old files drops setuid.',
        )}
      </li>
      {sandbox && (
        <li>
          {t('Give chrome-sandbox to root again, or Circle will not start:')}
          <CopyableText text={commands} label={t('copy command')} />
        </li>
      )}
      <li>{t('Then start Circle.')}</li>
    </ol>
  );
}

/** The two commands, in a dialog, before a setuid copy quits to replace itself. */
function ReplaceConfirm({
  folder,
  onCancel,
  onConfirm,
}: {
  folder: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      title={t('quit and replace')}
      confirm={{}}
    >
      <ConfirmMain icon={<RotateCw size={18} />}>
        <p>
          {t(
            'This copy will quit and replace {folder}. It will not start again until chrome-sandbox belongs to root.',
            { folder },
          )}
        </p>
        <CopyableText
          text={sandboxCommands(folder)}
          label={t('copy command')}
        />
      </ConfirmMain>
      <div className={DIALOG_PARTS.foot}>
        <Button onClick={onCancel}>{t('cancel')}</Button>
        <Button className="primary" onClick={onConfirm}>
          {t('quit and replace')}
        </Button>
      </div>
    </Modal>
  );
}

/** Settings → about: what the check found and the one step that comes next. */
export function UpdateControl() {
  const { state, act } = useUpdate();
  const { notify } = useRuntime();
  const [confirming, setConfirming] = useState(false);
  if (!state) return null;
  const actions = updateActions(state);
  const openPage = (page: string) => {
    notify(t('opened the release page in your browser'));
    window.open(page, '_blank');
  };
  const line =
    state.phase === 'checking'
      ? t('checking…')
      : state.phase === 'current'
        ? state.updated
          ? t('Circle was updated to {version}', { version: state.updated })
          : t('Circle is up to date')
        : state.phase === 'available'
          ? t('Circle {version} is available', { version: state.version })
          : state.phase === 'downloading'
            ? t('downloading Circle {version} · {percent}%', {
                version: state.version,
                percent: percent(state),
              })
            : state.phase === 'ready'
              ? t('Circle {version} is ready to install', {
                  version: state.version,
                })
              : state.phase === 'installing'
                ? t('restarting…')
                : state.phase === 'failed'
                  ? state.errorNumber !== undefined
                    ? formatDesktopError({
                        message: state.error,
                        errorNumber: state.errorNumber,
                        errorLevel: state.errorLevel ?? 'error',
                      }).inline
                    : t('update failed: {error}', { error: state.error })
                  : '';
  return (
    <div className="update-control" data-phase={state.phase}>
      {line && (
        <span
          className={`${state.phase === 'failed' ? FIELD_PARTS.error : BASE.meta} update-line`}
          role="status"
        >
          {line}
        </span>
      )}
      {state.phase === 'downloading' && (
        <span className={progressClass()} data-state="running" aria-hidden>
          <span className={PROGRESS_PARTS.track}>
            <span
              className={PROGRESS_PARTS.fill}
              style={{ '--v': `${percent(state)}%` } as CSSProperties}
            />
          </span>
        </span>
      )}
      {'linux' in state &&
        state.linux &&
        (actions.page || state.linux.sandbox) && (
          <LinuxGuide
            folder={state.linux.folder}
            sandbox={state.linux.sandbox}
            manual={actions.page}
            after={state.phase === 'current'}
          />
        )}
      {actions.page && 'page' in state && state.page && (
        <Button
          onClick={() => {
            if ('page' in state && state.page) openPage(state.page);
          }}
        >
          {t('open release page')}
        </Button>
      )}
      {actions.download && (
        <Button className="primary" onClick={() => act('download')}>
          {t('update')}
        </Button>
      )}
      {actions.install && (
        <Button
          className="primary"
          onClick={() => {
            if ('linux' in state && state.linux?.sandbox) setConfirming(true);
            else act('install');
          }}
        >
          {'linux' in state && state.linux?.sandbox
            ? t('quit and replace')
            : t('restart to update')}
        </Button>
      )}
      {actions.retry && (
        <Button onClick={() => act('download')}>{t('try again')}</Button>
      )}
      {actions.check && (
        <Button
          disabled={state.phase === 'checking'}
          onClick={() => act('check')}
        >
          {t('check now')}
        </Button>
      )}
      {confirming && 'linux' in state && state.linux?.sandbox && (
        <ReplaceConfirm
          folder={state.linux.folder}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            act('install');
          }}
        />
      )}
    </div>
  );
}

/** The foot of the sidebar: a found update, how far its download is, and the restart. */
export function UpdateChip() {
  const { state, act } = useUpdate();
  const { notify } = useRuntime();
  const [confirming, setConfirming] = useState(false);
  const told = useRef(false);
  useEffect(() => {
    if (state?.phase === 'current' && state.updated && !told.current) {
      told.current = true;
      const version = state.updated;
      if (state.linux?.sandbox) {
        notify(
          t(
            'Circle was updated to {version}. Give chrome-sandbox to root again, or it will not start:',
            { version },
          ),
        );
        notify(sandboxCommands(state.linux.folder));
      } else notify(t('Circle was updated to {version}', { version }));
    }
  }, [state, notify]);
  if (
    !state ||
    !['available', 'downloading', 'ready', 'installing'].includes(state.phase)
  )
    return null;
  const label =
    state.phase === 'available'
      ? t('update to {version}', { version: state.version })
      : state.phase === 'downloading'
        ? t('downloading {percent}%', { percent: percent(state) })
        : state.phase === 'ready'
          ? state.linux?.sandbox
            ? t('quit and replace')
            : t('restart to update')
          : t('restarting…');
  return (
    <>
      <button
        type="button"
        className={`${WB_PARTS.update} update-chip`}
        data-phase={state.phase}
        disabled={state.phase === 'downloading' || state.phase === 'installing'}
        onClick={() => {
          if (state.phase === 'available' && state.page) {
            notify(t('opened the release page in your browser'));
            window.open(state.page, '_blank');
          } else if (state.phase === 'available') act('download');
          else if (state.phase === 'ready' && state.linux?.sandbox)
            setConfirming(true);
          else if (state.phase === 'ready') act('install');
        }}
      >
        {state.phase === 'ready' ? (
          <RotateCw size={14} />
        ) : (
          <ArrowDownToLine size={14} />
        )}
        <span>{label}</span>
      </button>
      {confirming && state?.phase === 'ready' && state.linux?.sandbox && (
        <ReplaceConfirm
          folder={state.linux.folder}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            act('install');
          }}
        />
      )}
    </>
  );
}

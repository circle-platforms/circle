import { SESSION_PARTS } from 'circle-design/components/session-row';
import {
  menuClass,
  MENU_PARTS,
  menuItemClass,
} from 'circle-design/components/dropdown-menu';
import { BASE } from 'circle-design/base';
import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react';
import { DropdownMenu } from 'radix-ui';
import {
  Archive,
  FolderInput,
  FolderOpen,
  MoreHorizontal,
  Pencil,
  Pin,
  Plus,
  Trash2,
} from 'lucide-react';
import { formatChord } from '../model/shortcuts';
import { desktopHost } from '../host';
import { useRuntime } from '../app/context';
import {
  archiveBlockReason,
  archiveStopsWork,
  canArchiveSession,
  deletionUnderWay,
  workspaceSessions,
} from '../model/session-management';
import type { DialogId, Session, Workspace } from '../model/types';
import { workspaceLabel } from '../model/workspace-label';
import { t } from '../i18n';
import { IconButton } from './common';
import '../styles/session-management.css';

export function Menu({
  side = 'right',
  label,
  children,
  tabIndex,
  buttonRef,
  buttonClassName,
  tipOpen,
  open,
  onOpenChange,
  onFocus,
  onBlur,
  onKeyDown,
  onCloseAutoFocus,
}: {
  side?: 'right' | 'bottom' | 'top';
  label: string;
  children: ReactNode;
  tabIndex?: number;
  buttonRef?: Ref<HTMLButtonElement>;
  /** The design library's class for where the button stands, such as the sidebar row's more button. */
  buttonClassName?: string;
  tipOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <DropdownMenu.Root {...(open === undefined ? {} : { open, onOpenChange })}>
      <DropdownMenu.Trigger asChild>
        <IconButton
          label={label}
          className={buttonClassName}
          tabIndex={tabIndex}
          ref={buttonRef}
          tipOpen={tipOpen}
          onFocus={onFocus}
          onBlur={onBlur}
          onKeyDown={onKeyDown}
        >
          <MoreHorizontal size={13} />
        </IconButton>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${menuClass()} session-menu`}
          side={side}
          align={side === 'right' ? 'start' : 'end'}
          sideOffset={4}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {children}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

export function Item({
  icon: Icon,
  label,
  hint,
  danger,
  className,
  ...props
}: {
  icon: typeof Pin;
  label: string;
  hint?: string;
  // An item that removes something, in the library's danger colour.
  danger?: boolean;
} & ComponentProps<typeof DropdownMenu.Item>) {
  return (
    <DropdownMenu.Item
      {...props}
      className={[menuItemClass({ danger }), className]
        .filter(Boolean)
        .join(' ')}
    >
      <Icon size={14} className={BASE.icon} aria-hidden="true" />
      <span>{label}</span>
      {/* A visible hint. The item is still named by its words. */}
      {hint && (
        <kbd className={MENU_PARTS.kbd} aria-hidden="true">
          {hint}
        </kbd>
      )}
    </DropdownMenu.Item>
  );
}
function Reveal({ workspaceId }: { workspaceId: string }) {
  const { perform } = useRuntime();
  const [platform, setPlatform] = useState('');
  const host = desktopHost();
  useEffect(() => {
    let live = true;
    void host
      ?.info()
      .then((info) => {
        if (live) setPlatform(info.platform);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [host]);
  return (
    <Item
      icon={FolderOpen}
      label={platform === 'darwin' ? t('show in finder') : t('show in folder')}
      disabled={!host}
      onSelect={() => perform(() => host!.revealWorkspace(workspaceId))}
    />
  );
}

export function SessionMenu({
  session,
  onDialog,
  onRename,
  buttonRef,
  buttonClassName,
  tipOpen,
  open,
  onOpenChange,
  onFocus,
  onBlur,
  onKeyDown,
}: {
  session: Session;
  onDialog: (dialog: DialogId, selection?: string) => void;
  /** When set, rename edits the sidebar row instead of opening a dialog. */
  onRename?: () => void;
  buttonRef?: Ref<HTMLButtonElement>;
  buttonClassName?: string;
  tipOpen?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
  const { snapshot, runtime, perform } = useRuntime();
  const holdFocus = useRef(false);
  const archiveReason = archiveBlockReason(snapshot, session);
  const archive = () => {
    // Its terminal tabs and tasks stop only once the person says so.
    if (
      runtime.mode === 'live' &&
      !session.archivedAt &&
      archiveStopsWork([session])
    )
      return onDialog('archive-session', session.id);
    perform(async () => {
      if (runtime.mode === 'live')
        await runtime.request('archive-session', {
          id: session.id,
          archived: !session.archivedAt,
        });
      else
        runtime.change((state) => {
          const target = state.sessions.find((item) => item.id === session.id)!;
          target.archivedAt = session.archivedAt
            ? undefined
            : new Date().toISOString();
        });
    });
  };
  return (
    <Menu
      label={t('session actions for {title}', { title: session.title })}
      tabIndex={-1}
      buttonRef={buttonRef}
      buttonClassName={buttonClassName}
      tipOpen={tipOpen}
      open={open}
      onOpenChange={onOpenChange}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onCloseAutoFocus={(event) => {
        if (!holdFocus.current) return;
        holdFocus.current = false;
        event.preventDefault();
      }}
    >
      <Item
        icon={Pin}
        label={session.pinned ? t('unpin session') : t('pin session')}
        onSelect={() =>
          perform(() =>
            runtime.change((state) => {
              const target = state.sessions.find(
                (item) => item.id === session.id,
              )!;
              target.pinned = !target.pinned;
            }),
          )
        }
      />
      <Reveal workspaceId={session.workspaceId} />
      <Item
        icon={Pencil}
        label={t('rename session')}
        hint={onRename ? 'F2' : undefined}
        onSelect={() => {
          if (!onRename) {
            onDialog('rename', session.id);
            return;
          }
          holdFocus.current = true;
          onRename();
        }}
      />
      <Item
        icon={FolderInput}
        label={t('move to folder…')}
        disabled={
          !!session.archivedAt || session.occupied || deletionUnderWay(session)
        }
        onSelect={() => onDialog('move-session', session.id)}
      />
      <Item
        icon={Archive}
        label={session.archivedAt ? t('restore session') : t('archive session')}
        disabled={!session.archivedAt && !canArchiveSession(snapshot, session)}
        title={
          session.archivedAt ? undefined : archiveBlockReason(snapshot, session)
        }
        onSelect={archive}
      />
      {archiveReason && (
        <DropdownMenu.Label
          className={`${SESSION_PARTS.reason} session-menu-reason`}
        >
          {archiveReason}
        </DropdownMenu.Label>
      )}
      <DropdownMenu.Separator />
      <Item
        danger
        icon={Trash2}
        label={t('delete session')}
        disabled={
          deletionUnderWay(session) ||
          session.occupied ||
          (runtime.mode !== 'live' &&
            (session.id === snapshot.activeSessionId ||
              !canArchiveSession(snapshot, session)))
        }
        onSelect={() => onDialog('delete-session', session.id)}
      />
    </Menu>
  );
}

export function WorkspaceMenu({
  workspace,
  onNew,
  onCollapseAll,
  onDialog,
  tipOpen,
}: {
  workspace: Workspace;
  onNew: () => void;
  onCollapseAll: () => void;
  onDialog?: (dialog: DialogId, selection?: string) => void;
  tipOpen?: boolean;
}) {
  const { snapshot, runtime, perform } = useRuntime();
  const sessions = workspaceSessions(snapshot, workspace.id);
  const archiveReason = sessions
    .map((session) => archiveBlockReason(snapshot, session))
    .find(Boolean);
  return (
    <Menu
      label={t('workspace actions for {name}', {
        name: workspaceLabel(workspace),
      })}
      tipOpen={tipOpen}
    >
      <Item
        icon={Plus}
        label={t('new session')}
        hint={formatChord('mod+n')}
        onSelect={onNew}
      />
      <Reveal workspaceId={workspace.id} />
      <DropdownMenu.Item onSelect={onCollapseAll}>
        {t('collapse all')}
      </DropdownMenu.Item>
      <DropdownMenu.Separator />
      <DropdownMenu.Item
        title={archiveReason}
        disabled={
          !sessions.length ||
          sessions.some((session) => !canArchiveSession(snapshot, session))
        }
        onSelect={() => {
          if (runtime.mode === 'live' && onDialog && archiveStopsWork(sessions))
            return onDialog('archive-workspace', workspace.id);
          perform(async () => {
            if (runtime.mode === 'live')
              await runtime.request('archive-workspace', {
                workspaceId: workspace.id,
              });
            else
              runtime.change((state) => {
                for (const session of state.sessions.filter(
                  (session) => session.workspaceId === workspace.id,
                ))
                  session.archivedAt ??= new Date().toISOString();
              });
          });
        }}
      >
        {t('archive all sessions')}
      </DropdownMenu.Item>
      {archiveReason && (
        <DropdownMenu.Label
          className={`${SESSION_PARTS.reason} session-menu-reason`}
        >
          {archiveReason}
        </DropdownMenu.Label>
      )}
    </Menu>
  );
}

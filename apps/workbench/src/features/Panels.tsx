import { countClass } from 'circle-design/components/count';
import {
  DRAWER_PARTS,
  drawerBarClass,
  drawerPanelClass,
} from 'circle-design/components/drawer';
import { iconBtnClass } from 'circle-design/components/icon-button';
import { toggleClass } from 'circle-design/components/toggle-button';
import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import { inputClass } from 'circle-design/components/text-field';
import { TREE_PARTS } from 'circle-design/components/tree-view';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { SPLIT_PARTS } from 'circle-design/components/split-pane';
import { BASE } from 'circle-design/base';
import { ResizableContextIndex } from '../components/ResizableContextIndex';
import { VirtualFileTree } from '../components/VirtualFileTree';
import { buildFileTreeRows } from '../model/virtual-file-tree';
import { changedFiles } from '../model/changed-files';
import { sessionChangeRows, type ChangeRow } from '../model/changes';
import { endedToolCalls, useGitChanges } from '../model/git-changes';
import { useOwnerState } from '../model/owner-state';
import type { CommandTerminalView } from '../model/command-terminal-client';
import { JobsMode } from './JobsMode';
import { TerminalMode } from './TerminalMode';
import { AgentsMode } from './AgentsMode';
import { ModeButtons, ModeChromeProvider, useModeChrome } from './mode-chrome';
import { desktopHost } from '../host';
import { isAgentActive } from '../model/activity';
import { isListedJob } from '../model/jobs';
import { runJobOf, type RunAgent } from '../model/workflows';
import { FileIcon } from '../components/FileIcon';
import { BROWSER_MODE, NativeBrowser } from './NativeBrowser';
import { usePlugins } from '../plugins/context';
import { PluginBoundary } from '../plugins/Boundary';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  Activity,
  ArrowUpRight,
  Bot,
  Folder,
  Globe,
  LayoutDashboard,
  SquareTerminal,
} from 'lucide-react';
import { useRuntime } from '../app/context';
import { currentSession } from '../model/state';
import { locale, t, tn } from '../i18n';
import type { PanelId, Interaction, DialogId } from '../model/types';
import { IconButton, PaneEmpty, SearchInput } from '../components/common';

/** The narrowest a drawer can be and show a file with the tree beside it. */
const DOCUMENT_AND_TREE = 620;
/** What the drawer was asked to show, such as a file or an address, and the mode it was
 * asked of. */
export interface DrawerSelection {
  panel: PanelId;
  value: string;
  sessionId?: string;
}
interface Props {
  fileView?: ReactNode;
  filePath?: string;
  fileOwnerKey?: string;
  resourcesPaused?: boolean;
  commandTerminal?: CommandTerminalView;
  onExitCommandTerminal?: () => void;
  panel: PanelId;
  /** The modes that are in windows of their own. */
  popped?: ReadonlySet<string>;
  /** Take the browser or the terminal out into a window of its own. */
  onPopOut?: (kind: 'browser' | 'terminal') => void;
  /** Each mode is given only what was meant for it, and nothing else's. */
  selection: DrawerSelection;
  onPanel: (panel: PanelId, selection?: string) => void;
  onClose: () => void;
  onFile: (path: string, line?: number, column?: number) => void;
  /** Opens a file in the subagent's own workspace. */
  onAgentFile: (path: string, line?: number, column?: number) => void;
  visible?: boolean;
  onSession?: (id: string) => void;
  /** The subagent open in the subagents mode, if one is. */
  agent?: string | null;
  /** Select a subagent, or none. */
  onAgent: (id: string | null) => void;
  /** The workflow's agent open beside its run in the background jobs mode, if one is. */
  runAgent?: RunAgent | null;
  onRunAgent: (opened: RunAgent | null) => void;
  onInteraction: (item: Interaction) => void;
  onDialog: (dialog: DialogId, selection?: string) => void;
}
// The modes the drawer can show: those the enabled components add, then the subagents
// and the terminal, which are Circle's own.
function usePanels() {
  const { registry, enabled } = usePlugins();
  return registry
    .active(enabled)
    .flatMap((plugin) =>
      (plugin.panels ?? []).map((panel) => ({ plugin, panel })),
    );
}
/**
 * The overview, then the work drawer's modes, as the design library's toggle icon
 * buttons: a name shows when the pointer rests on one, and the one pressed has the
 * focus colour's line. The overview is a column of its own beside the conversation, so
 * a divider sets it apart. Repeating the open mode closes the drawer. A running count
 * on a button is read after its name.
 */
export function PanelButtons({
  panel,
  open,
  overviewShown,
  onOverview,
  onPanel,
  onClose,
  popped = new Set(),
}: {
  panel: PanelId;
  open: boolean;
  overviewShown: boolean;
  onOverview: () => void;
  onPanel: (panel: PanelId) => void;
  onClose: () => void;
  /** The modes that are in windows of their own: marked, and pressed to bring forward. */
  popped?: ReadonlySet<string>;
}) {
  const panels = usePanels();
  const { snapshot } = useRuntime();
  const session = currentSession(snapshot);
  const subagents = snapshot.agents.filter(
    (agent) =>
      agent.sessionId === session.id &&
      !agent.task &&
      isAgentActive(agent) &&
      // A workflow's agents are counted with their run, which is a job
      !runJobOf(agent, snapshot.jobs, snapshot.workflows),
  ).length;
  const commands = snapshot.jobs.filter(
    (job) =>
      job.sessionId === session.id &&
      isListedJob(job) &&
      ['running', 'waiting', 'stopping'].includes(job.state),
  ).length;
  const modes = [
    ...panels.map(({ panel: item }) => ({
      id: item.id,
      title: item.title,
      icon: item.icon,
      badge: 0,
      count: '',
    })),
    {
      id: 'agents',
      title: t('subagents'),
      icon: Bot,
      badge: subagents,
      count: tn(subagents, 'running a subagent', 'running {n} subagents'),
    },
    // Circle's own background commands, apart from the terminals the person opens.
    {
      id: 'jobs',
      title: t('background jobs'),
      icon: Activity,
      badge: commands,
      count: tn(commands, '{n} job running', '{n} jobs running'),
    },
    {
      id: 'terminal',
      title: t('terminal'),
      icon: SquareTerminal,
      badge: 0,
      count: '',
    },
  ];
  // The click that opens a panel must not leave that button focused. The next
  // Enter (the address bar's) would otherwise activate it and close the panel.
  const blurAfterPress = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button === 0) event.currentTarget.blur();
  };
  return (
    <nav className={WB_PARTS.modes} aria-label={t('work drawer')}>
      <button
        type="button"
        className={`${iconBtnClass()} ${toggleClass()}`}
        data-mode="overview"
        aria-label={t('{title} panel', { title: t('overview') })}
        title={t('overview')}
        aria-pressed={overviewShown}
        onClick={onOverview}
        onPointerUp={blurAfterPress}
      >
        <LayoutDashboard size={15} aria-hidden />
      </button>
      <span
        className={OVERVIEW_PARTS.sep}
        role="separator"
        aria-orientation="vertical"
      />
      {modes.map((item) => {
        const away = popped.has(item.id);
        const inDrawer = open && panel === item.id && !away;
        const name = t('{title} panel', { title: item.title });
        return (
          <button
            type="button"
            key={item.id}
            className={`${iconBtnClass({ away })} ${toggleClass()}`}
            data-mode={item.id}
            aria-label={
              item.badge > 0
                ? `${name}${locale() === 'zh-CN' ? '，' : ', '}${item.count}`
                : name
            }
            title={
              away
                ? t('{title} is in its own window', { title: item.title })
                : item.title
            }
            aria-pressed={inDrawer}
            onClick={() => (inDrawer ? onClose() : onPanel(item.id))}
            onPointerUp={blurAfterPress}
          >
            <item.icon size={15} aria-hidden />
            {item.badge > 0 && (
              <i className={countClass()} aria-hidden="true">
                {item.badge}
              </i>
            )}
          </button>
        );
      })}
    </nav>
  );
}
/**
 * The work drawer: the open mode, below the top bar's buttons. Each mode has its own
 * toolbar and no title, so there is nothing to close it but its button and Escape.
 */
export function Inspector(props: Props) {
  const { snapshot } = useRuntime();
  const session = currentSession(snapshot);
  const panels = usePanels();
  return (
    <aside
      className={`${drawerPanelClass({ flush: true })} inspector work-drawer`}
      aria-label={t('work drawer')}
      data-inspector-panel={props.panel}
    >
      <InspectorResources {...props} sessionId={session.id} panels={panels} />
    </aside>
  );
}
function InspectorResources(
  props: Props & {
    sessionId: string;
    panels: ReturnType<typeof usePanels>;
  },
) {
  const [visited, setVisited] = useState<Set<string>>(
    () => new Set([props.panel]),
  );
  useEffect(() => {
    setVisited((old) =>
      old.has(props.panel) ? old : new Set(old).add(props.panel),
    );
  }, [props.panel]);
  const ids = new Set([...visited, props.panel]);
  // What the drawer offers every mode: the full view. A mode adds what is its own.
  const chrome = useModeChrome();
  return (
    <>
      {[...ids].map((id) => {
        const item = props.panels.find((item) => item.panel.id === id);
        const own = props.selection.panel === id ? props.selection.value : '';
        const resourceSelection =
          id === 'files' &&
          (!props.fileOwnerKey || props.fileOwnerKey === props.sessionId)
            ? (props.filePath ?? own)
            : own;
        const original =
          id === 'agents' ? (
            <AgentsMode
              selection={props.agent ?? ''}
              chosen={
                props.selection.panel === 'agents' ? props.selection : undefined
              }
              onSelect={props.onAgent}
              onFile={props.onAgentFile}
              onDialog={props.onDialog}
            />
          ) : item ? (
            <PluginBoundary name={item.plugin.title}>
              <item.panel.component
                {...props}
                visible={!!props.visible && id === props.panel}
                selection={resourceSelection}
                sessionId={props.sessionId}
              />
            </PluginBoundary>
          ) : id === 'jobs' ? (
            <JobsMode
              chosen={
                props.selection.panel === 'jobs' ? props.selection : undefined
              }
              opened={props.runAgent}
              onDialog={props.onDialog}
              onOpen={props.onRunAgent}
              onAgent={props.onAgent}
              onFile={props.onAgentFile}
            />
          ) : id === 'terminal' ? null : (
            <p className={`${BASE.meta} panel-note`}>{t('plugin disabled')}</p>
          );
        const canPopOut = id === 'browser' || id === 'terminal';
        return (
          <ModeChromeProvider
            key={id}
            value={{
              ...(chrome ?? { canBeWhole: false, whole: false, onWhole() {} }),
              ...(canPopOut && props.onPopOut
                ? { onPopOut: () => props.onPopOut!(id) }
                : {}),
              poppedOut: canPopOut && !!props.popped?.has(id),
            }}
          >
            <div
              hidden={id !== props.panel}
              className={drawerPanelClass({ flush: true })}
              data-inspector-resource={id}
            >
              {id === 'files' ? (
                <DrawerFiles
                  index={original}
                  filePath={props.filePath}
                  ownerKey={props.fileOwnerKey ?? props.sessionId}
                >
                  {props.fileView}
                </DrawerFiles>
              ) : id === 'terminal' ? (
                <TerminalMode
                  paused={props.resourcesPaused}
                  requestedTerminal={
                    props.selection.panel === 'terminal' &&
                    props.selection.sessionId === props.sessionId
                      ? props.selection.value
                      : undefined
                  }
                  commandTerminal={props.commandTerminal}
                  onExitCommandTerminal={props.onExitCommandTerminal}
                  sessionId={props.sessionId}
                  visible={!!props.visible && id === props.panel}
                />
              ) : (
                original
              )}
            </div>
          </ModeChromeProvider>
        );
      })}
    </>
  );
}
/**
 * The files mode: the tree alone until a file is opened, then the file with the tree
 * beside it, both in the design library's split row. The tree stays mounted either way,
 * so its folders and scroll are kept, and closing the file never recreates the tree. A
 * drawer too narrow for both shows the file alone, and the tree comes back when the file
 * is closed.
 */
function DrawerFiles({
  index,
  filePath,
  ownerKey,
  children,
}: {
  index: ReactNode;
  filePath?: string;
  ownerKey: string;
  children: ReactNode;
}) {
  const mode = useRef<HTMLElement>(null);
  const [room, setRoom] = useState(true);
  useEffect(() => {
    const node = mode.current;
    if (!node) return;
    const measure = () => {
      if (node.clientWidth > 0) setRoom(node.clientWidth >= DOCUMENT_AND_TREE);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const beside = !!filePath && room;
  return (
    <section ref={mode} className={DRAWER_PARTS.mode} data-drawer-mode="files">
      <div className={SPLIT_PARTS.row}>
        {/* The open file, the design library's drawer file, takes the row's room. */}
        {filePath ? children : null}
        {/* Beside an open file the index is the design library's file index, its
            toolbar as tall as the file's head so the rules under them meet; with no
            file it is the whole row. */}
        <ResizableContextIndex
          className={filePath ? DRAWER_PARTS.fileIndex : ''}
          ownerKey={ownerKey}
          resourceKey="files"
          open={!filePath || beside}
          side={!!filePath}
        >
          {index}
        </ResizableContextIndex>
      </div>
    </section>
  );
}
export function FilesPanel({
  selection,
  visible,
  onFile,
}: { selection: string } & Pick<Props, 'onFile' | 'visible'>) {
  const { snapshot, runtime } = useRuntime();
  const session = currentSession(snapshot);
  const workspaceId = session.executionWorkspaceId ?? session.workspaceId;
  const listing = snapshot.fileListings?.[workspaceId];
  const live = runtime.mode === 'live';
  // The names Git says differ from the last commit are coloured, with the letter that
  // says how. Where there is no repository, this conversation's own changes stand in.
  const git = useGitChanges({
    sessionId: session.id,
    workspaceId,
    live,
    active: !!visible,
    busy: session.state !== 'idle',
    settled: endedToolCalls(session.messages),
  });
  const workspacePath =
    session.executionPath ??
    snapshot.workspaces.find(
      (workspace) => workspace.id === session.workspaceId,
    )?.path;
  const owner = JSON.stringify([workspaceId, session.id]);
  const [query, setQuery] = useOwnerState(owner, '');
  const [open, setOpen] = useOwnerState<Set<string>>(owner, new Set());
  // Opening a source reveals its ancestors without replacing the retained editor.
  useEffect(() => {
    const parts = selection.split('/').slice(0, -1);
    setOpen((old) => {
      const next = new Set(old);
      parts.forEach((_, index) =>
        next.add(parts.slice(0, index + 1).join('/')),
      );
      return next.size === old.size ? old : next;
    });
  }, [selection, owner]);
  const workspaceFiles = useMemo(
    () => snapshot.files.filter((file) => file.workspaceId === workspaceId),
    [snapshot.files, workspaceId],
  );
  const changed = useMemo(() => {
    const own: ChangeRow[] = sessionChangeRows(session.changes, workspacePath);
    if (live) return changedFiles(git.files ?? own);
    // The preview has no repository: its sample files with a status are the changes.
    const sample = workspaceFiles
      .filter((file) => file.status)
      .map((file) => ({
        path: file.path,
        letter: file.status === 'added' ? ('A' as const) : ('M' as const),
      }));
    return changedFiles([...own, ...sample]);
  }, [live, git.files, session.changes, workspacePath, workspaceFiles]);
  const tree = useMemo(
    () =>
      buildFileTreeRows(
        workspaceFiles.map((file) => file.path),
        open,
        query,
      ),
    [workspaceFiles, open, query],
  );
  const native =
    snapshot.workspaces.find(
      (workspace) => workspace.id === session.workspaceId,
    )?.origin === 'native';
  const toggle = (path: string) =>
    setOpen((old) => {
      const next = new Set(old);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  // The index's bar and tree lay out straight in the side they stand in.
  return (
    <div className={BASE.contents} data-files-index="">
      <header className={`${drawerBarClass()} mode-toolbar`}>
        <SearchInput
          value={query}
          onChange={setQuery}
          label={t('filter files')}
          placeholder={t('filter files…')}
          className={inputClass({ size: 'sm' })}
        />
      </header>
      <VirtualFileTree
        rows={tree.rows}
        selectedPath={selection}
        ownerKey={owner}
        filterKey={query}
        ariaLabel={t('files')}
        onToggle={toggle}
        onSelect={onFile}
        renderIcon={(row) =>
          !row.folder ? <FileIcon name={row.name} /> : null
        }
        rowChange={(row) => {
          const letter = changed.letters.get(row.path);
          return !row.folder && letter && letter !== 'D' ? letter : undefined;
        }}
        rowClassName={(row) => {
          const letter = changed.letters.get(row.path);
          return row.folder
            ? changed.folders.has(row.path)
              ? 'has-changes'
              : ''
            : letter && letter !== 'D'
              ? `changed-${letter}`
              : '';
        }}
        renderTrailing={(row) => {
          if (row.folder)
            return changed.folders.has(row.path) ? (
              <i
                className={`${TREE_PARTS.dirty} file-dot`}
                title={t('has changes')}
                aria-label={t('has changes')}
              />
            ) : null;
          const letter = changed.letters.get(row.path);
          return letter && letter !== 'D' ? (
            <small
              className={`${TREE_PARTS.change} file-letter`}
              data-letter={letter}
              title={letter === 'A' ? t('added') : t('modified')}
            >
              {letter}
            </small>
          ) : null;
        }}
      />
      {listing &&
        (!listing.complete || listing.truncated || !!listing.error) && (
          <div
            className={`${TREE_PARTS.status} file-listing-status`}
            role={listing.error ? 'alert' : 'status'}
          >
            {!listing.complete && !listing.error && (
              <span>{t('loading file list…')}</span>
            )}
            {listing.truncated && <span>{t('file list is incomplete')}</span>}
            {listing.error && (
              <span title={listing.error}>{t('could not load file list')}</span>
            )}
          </div>
        )}
      {/* Only an empty tree has an empty state; files listed need no note. */}
      {!tree.rows.length &&
        !query &&
        (!native || (!listing && !workspaceFiles.length)) && (
          <PaneEmpty
            icon={Folder}
            title={t('files')}
            text={
              native
                ? t('trust this folder to browse files')
                : t('sample files')
            }
          />
        )}
      {native &&
        !query &&
        !tree.rows.length &&
        !!listing?.complete &&
        !listing.error && (
          <PaneEmpty
            icon={Folder}
            title={t('files')}
            text={t('the files in the working folder')}
          />
        )}
      {!!query && !tree.matchedCount && (!listing || listing.complete) && (
        <p className={`${BASE.meta} panel-note`}>{t('no matching files')}</p>
      )}
    </div>
  );
}
export function BrowserPanel({ selection }: { selection?: string } = {}) {
  return desktopHost() ? (
    <NativeBrowser target={selection} />
  ) : (
    <BrowserPlaceholder />
  );
}
function BrowserPlaceholder() {
  const { runtime, notify } = useRuntime();
  const [url, setUrl] = useState('https://app.example.test');
  return (
    <div className={BROWSER_MODE} data-drawer-mode="browser">
      <div className={`${drawerBarClass({ tight: true })} browser-address`}>
        <label className={`${inputClass({ size: 'sm' })} browser-url`}>
          <Globe size={13} className={BASE.icon} aria-hidden />
          <input
            aria-label={t('browser address')}
            value={url}
            onChange={(event) => setUrl(event.target.value)}
          />
        </label>
        <IconButton
          label={t('request navigation')}
          onClick={() => {
            try {
              const parsed = new URL(url);
              if (!['https:', 'http:'].includes(parsed.protocol)) throw Error();
              runtime.request('browser.navigate', { url });
              notify(t('navigation saved for preview'));
            } catch {
              notify(t('enter an http or https URL'));
            }
          }}
        >
          <ArrowUpRight size={14} />
        </IconButton>
        <ModeButtons popOut />
      </div>
      <PaneEmpty
        icon={Globe}
        className="browser-empty"
        title={t('no browser attached')}
        text={t('browser preview only')}
      />
    </div>
  );
}

import { BANNER_PARTS, bannerClass } from 'circle-design/components/banner';
import { WB_PARTS, wbClass } from 'circle-design/components/workbench-shell';
import { SPLIT_PARTS } from 'circle-design/components/split-pane';
import {
  listClass,
  rowClass,
  ROW_PARTS,
} from 'circle-design/components/list-row';
import { toastClass, TOAST_PARTS } from 'circle-design/components/toast';
import { menuClass } from 'circle-design/components/dropdown-menu';
import { BASE } from 'circle-design/base';
import { EMPTY_PARTS } from 'circle-design/components/empty-state';
import { DRAWER_PARTS } from 'circle-design/components/drawer';
import { GOAL_PARTS } from 'circle-design/components/goal';
import { RemoteBotChat } from '../features/RemoteBotChat';
import { HubReloginForm } from '../components/HubSignIn';
import {
  findHubConnection,
  isHubConnected,
  shouldOpenInitialConnectionModal,
} from '../model/remote-bot';
import { KnowledgePage } from '../features/KnowledgePage';
import { CommandTerminalNavigation } from '../components/CommandTerminalNavigation';
import type {
  CommandTerminalResolution,
  CommandTerminalResolveRequest,
} from '../command-terminal-target';
import {
  commandTerminalUnavailable,
  type CommandTerminalView,
} from '../model/command-terminal-client';
import {
  desktopHost,
  copyText,
  folderOpenMessage,
  nativeAttachment,
  openNativeWorkspace,
  readNativeFile,
} from '../host';
import { parsePreviewBundle } from '../model/transfer';
import { usePlugins } from '../plugins/context';
import { PluginBoundary } from '../plugins/Boundary';
import {
  lazy,
  Suspense,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { flushSync } from 'react-dom';
import { useNavigate, useLocation, type Location } from 'react-router-dom';
import { DropdownMenu, Tooltip } from 'radix-ui';
import {
  Folder,
  GitBranch,
  PanelLeft,
  PanelRight,
  Terminal,
  Search,
  ChevronRight,
  ArrowUpRight,
  Sun,
  Moon,
  X,
  Users,
  FileText,
  Command,
  ChevronDown,
  TriangleAlert,
} from 'lucide-react';
import { useRuntime } from './context';
import { currentSession, sessionText, sessionTitle } from '../model/state';
import { writtenMemoryItem } from '../model/knowledge-tools';
import {
  historyMessages,
  taskWorkspaceIds,
  visibleSessions,
} from '../model/session-management';
import { workspaceLabel } from '../model/workspace-label';
import { besideRun, runJobOf, type RunAgent } from '../model/workflows';
import type {
  Attachment,
  DialogId,
  Interaction,
  PageId,
  SettingsSectionId,
  PanelId,
} from '../model/types';
import { Sidebar } from '../components/Sidebar';
import {
  Button,
  IconButton,
  Modal,
  SearchInput,
  DataBlock,
  EmptyState,
  EMPTY_STATE,
} from '../components/common';
import { Conversation } from '../features/Conversation';
import { Home } from '../features/Home';
import { homePath, openHome, startPath } from '../features/home-selection';
import '../styles/developer-workbench.css';
import '../styles/panes.css';
import {
  planFolderFile,
  sourceLocation,
  workspaceRelativePath,
} from '../model/source-navigation';
import { SourceOpenCoordinator } from '../model/source-open';
import {
  connectWorkspaceStreams,
  workspaceCall,
} from '../model/workspace-client';
import { NativeResourceBoundary } from '../components/NativeResourceBoundary';
import { SourceNavigation } from '../components/SourceNavigation';
import {
  agentSourceOwner,
  type SourceResourceOwner,
} from '../model/source-resource-owner';
import {
  Inspector,
  PanelButtons,
  type DrawerSelection,
} from '../features/Panels';
import { DrawerHandle } from '../features/DrawerHandle';
import { popoutKey, popoutTitle, usePopouts } from '../model/popouts';
import { addDraftAttachment } from '../model/draft-attachments';
import { Overview } from '../features/Overview';
import { useGoal } from '../features/Goal';
import { ModeChromeProvider } from '../features/mode-chrome';
import {
  clampDrawer,
  clusterWidth,
  drawerKey,
  drawerRoom,
  makeRoomForOverview,
  MIN_DRAWER,
  openingWidth,
  overviewFits,
  sidebarMustFold,
} from './workspace-layout';
/** In the files mode's document slot, the plan in place of a workspace file. No file's
 * path holds a NUL. */
const PLAN = '\u0000plan';
// A file of the plan folder other than the plan, shown read only (planFolderFile)
const PLAN_FOLDER_FILE = '\u0000plan-folder:';
const loadFileViewer = () =>
  import('../features/FileViewer').then((module) => ({
    default: module.FileViewer,
  }));
const FileViewer = lazy(loadFileViewer);
import { ManagementPage } from '../features/Pages';
import { SettingsDialog } from '../features/SettingsDialog';
import { VersionRequirementBanner } from '../features/Update';
import { DialogHost, InteractionDialog } from '../features/Dialogs';
import { PlanView } from '../features/PlanView';
import { PictureView, pictureFile } from '../features/PictureView';
import { applyTheme } from '../theme';
import {
  MoveCheckoutDialog,
  SessionCheckoutMenu,
} from '../features/CheckoutPicker';
import { t } from '../i18n';
import { shellPageTitle } from '../plugins/labels';
import {
  settingsGroups,
  settingsHref,
  settingsSectionOf,
} from '../model/settings-sections';
import { isSessionBrowser } from '../model/browser';
import type { TerminalEvent } from '../../../desktop/src/contracts';
import type { TerminalSnapshot } from '../../../desktop/src/workspace/terminal';
import { isSessionTerminal } from '../features/useTerminalState';
import {
  armComposerFocus,
  focusMessageComposer,
  sealComposerFocus,
} from '../model/composer-focus';
import { TOOLTIP_DELAY_MS } from '../model/tooltip';
import {
  effectiveBindings,
  DESKTOP_QUICK_OPEN_CHORD,
  isChord,
  isDesktopNewSession,
  isDesktopSearch,
  isDesktopSettings,
  matchingAction,
  terminalOwnsKey,
} from '../model/shortcuts';
import { composes } from '../model/stop-key';
const OVERVIEW_STORAGE = 'circle.workbench.overview';
function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // The choice only lasts for this window then.
  }
}
/** Whether the window matches a width the frame answers to: the frame is as wide as the
 *  window, and the design library's frame lays itself out by its own width. */
function useWidth(query: string) {
  return useSyncExternalStore(
    (listener) => {
      const media = matchMedia(query);
      media.addEventListener('change', listener);
      return () => media.removeEventListener('change', listener);
    },
    () => matchMedia(query).matches,
  );
}
/**
 * After the model writes a memory in the conversation on screen, say so with a link to
 * that memory. Calls already finished when the conversation opened stay quiet.
 */
function useMemoryWriteNotice(
  snapshot: ReturnType<typeof useRuntime>['snapshot'],
  notify: ReturnType<typeof useRuntime>['notify'],
  navigate: ReturnType<typeof useNavigate>,
) {
  const seen = useRef<{ session: string; ids: Set<string> }>(undefined);
  const session = currentSession(snapshot);
  useEffect(() => {
    const done = session.messages.flatMap((message) => {
      const tool = message.tool;
      const item = tool
        ? writtenMemoryItem(tool.name, tool.input, tool.output, tool.status)
        : undefined;
      return tool && item ? [{ id: tool.id, item }] : [];
    });
    if (seen.current?.session !== session.id) {
      seen.current = {
        session: session.id,
        ids: new Set(done.map((row) => row.id)),
      };
      return;
    }
    const known = seen.current.ids;
    const fresh = done.filter((row) => !known.has(row.id));
    for (const row of fresh) known.add(row.id);
    const last = fresh.at(-1);
    if (last)
      notify(t('written to my memory'), {
        label: t('open', undefined, 'action'),
        run: () =>
          navigate(
            '/page/memory?item=' +
              encodeURIComponent(last.item) +
              '&view=detail',
          ),
      });
  }, [session.id, session.messages]);
}
/** The most rows the search dialog draws at once. */
const SEARCH_RESULT_LIMIT = 100;
export function App() {
  const {
    snapshot,
    runtime,
    perform,
    notify,
    notice,
    noticeAction,
    setRouter,
    act,
  } = useRuntime();
  const navigate = useNavigate();
  useMemoryWriteNotice(snapshot, notify, navigate);
  const { registry, enabled } = usePlugins();
  const pluginPages = registry.pages(enabled);
  const session = currentSession(snapshot);
  // Settings, and the skills, MCP servers, extensions and the rest with them, are a
  // dialog over the view you were in. Its address is `/page/<group>`, and the rest of
  // the window keeps drawing that view.
  const route = useLocation();
  const settingsSection = settingsSectionOf(route.pathname);
  const settingsOpen = settingsSection !== null;
  const behindSettings = useRef<Location | null>(null);
  if (!settingsOpen) behindSettings.current = route;
  const location: Location = settingsOpen
    ? (behindSettings.current ?? {
        ...route,
        pathname: `/session/${session.id}`,
        search: '',
      })
    : route;
  const closeSettings = () =>
    navigate(`${location.pathname}${location.search}`, { replace: true });
  const openSettingsSection = (id: SettingsSectionId) =>
    navigate(settingsHref(id), { replace: true });
  const executionWorkspaceId =
    session.executionWorkspaceId ?? session.workspaceId;
  useEffect(
    () =>
      // A folder that is gone has no stream; it is asked for once the folder is back
      runtime.mode === 'live' &&
      snapshot.runtime?.connected &&
      !session.folderProblem
        ? connectWorkspaceStreams(executionWorkspaceId, session.id, (error) =>
            notify(String(error)),
          )
        : undefined,
    [
      runtime,
      session.id,
      executionWorkspaceId,
      snapshot.runtime?.connected,
      session.folderProblem,
    ],
  );
  const workspace = snapshot.workspaces.find(
    (item) => item.id === session.workspaceId,
  )!;
  const [movingSession, setMovingSession] = useState<string>();
  useEffect(() => setMovingSession(undefined), [location.pathname]);
  const executionBranch = session.executionBranch || workspace.branch;
  const executionPath = session.executionPath ?? workspace.path;
  const checkoutMenuAvailable =
    runtime.mode === 'live' &&
    workspace.trusted &&
    !!executionBranch &&
    !snapshot.agents.some(
      (agent) => agent.task && agent.resourceSessionId === session.id,
    );
  // Under 1050 px the frame lays the overview and a mode over the conversation; at 1100 px
  // and less the top bar leaves out where the session runs, and its title's menu offers the move.
  const narrow = useWidth('(width < 1050px)');
  const checkoutInSessionMenu = useWidth('(width <= 1100px)');
  // The smallest window the app allows is 760 px wide: the sidebar has no room in it, and is
  // opened over the window from the top bar. The frame's own step leaves 760 itself out.
  const sidebarAway = useWidth('(width <= 760px)');
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  // The sidebar folded by itself to give a document drawer its room, to unfold with it.
  const sidebarFoldedForDrawer = useRef(false);
  // The person showed or hid the sidebar while a document was open: that stands until the
  // document closes, and the window does not fold it again under them.
  const sidebarChosen = useRef(false);
  // The frame's grid, whose first track is the sidebar: what folding it gives the workspace,
  // as it is drawn now.
  const layoutBox = useRef<HTMLDivElement>(null);
  const toggleSidebar = () => {
    sidebarFoldedForDrawer.current = false;
    sidebarChosen.current = true;
    if (narrow) setSidebarOpen((open) => !open);
    else setSidebarCollapsed((closed) => !closed);
  };
  // The mode drawer is closed at first; the top bar's icons open it.
  const [inspectorOpen, setInspectorOpen] = useState(false);
  useEffect(() => {
    if (inspectorOpen) void loadFileViewer();
  }, [inspectorOpen]);
  useEffect(() => {
    if (narrow) setInspectorOpen(false);
    else setOverviewOverlay(false);
  }, [narrow]);
  const [panel, setPanel] = useState<PanelId>('files');
  // The browser and the terminal can be in windows of their own, one for each conversation.
  const popped = usePopouts();
  // This conversation's, as a value: another conversation's window leaves it as it was.
  const poppedKey = (['browser', 'terminal'] as const)
    .filter((kind) => popped.has(popoutKey(kind, session.id)))
    .join(' ');
  const poppedModes = useMemo(
    () => new Set(poppedKey.split(' ').filter(Boolean)),
    [poppedKey],
  );
  const popOut = (kind: 'browser' | 'terminal', target?: string) => {
    const host = desktopHost();
    if (!host?.popoutOpen) return;
    const name = kind === 'browser' ? t('browser') : t('terminal');
    const title = popoutTitle(name, session.title);
    // The drawer lets go as the window opens, so the top-bar button is not the open drawer.
    const wasOpen = panel === kind;
    if (wasOpen) setInspectorOpen(false);
    void host
      .popoutOpen(
        kind,
        session.id,
        title,
        kind === 'browser' ? target : undefined,
        kind === 'terminal' ? target : undefined,
      )
      .then(() => {
        if (wasOpen) setInspectorOpen(false);
      })
      .catch(() => {
        notify(t('the window could not be opened'));
        if (wasOpen) setInspectorOpen(true);
      });
  };
  // A window of its own puts a screenshot or a terminal selection into the message box of
  // its conversation, which is kept here.
  useEffect(
    () =>
      desktopHost()?.onPopoutAttach?.((sessionId, attachment) =>
        addDraftAttachment(runtime, sessionId, attachment),
      ),
    [runtime],
  );
  // Another conversation is shown: its windows are not, they come back to their drawer.
  const shownSession = useRef(session.id);
  useEffect(() => {
    if (shownSession.current === session.id) return;
    shownSession.current = session.id;
    void desktopHost()
      ?.popoutDockAll?.()
      .catch(() => {});
  }, [session.id]);
  // Put back, or closing the window by hand: that mode is in the drawer again. Another
  // conversation's windows close on the switch and must not open this conversation's drawer.
  const onPageRef = useRef(false);
  onPageRef.current = location.pathname.startsWith('/page/');
  useEffect(() => {
    const host = desktopHost();
    if (!host?.onPopoutEvent) return;
    return host.onPopoutEvent((event) => {
      if (event.open || event.sessionId !== session.id || onPageRef.current)
        return;
      if (event.kind !== 'browser' && event.kind !== 'terminal') return;
      setPanel(event.kind);
      setSelection({ panel: event.kind, value: '' });
      setOverviewOverlay(false);
      setInspectorOpen(true);
    });
  }, [session.id]);
  // The overview sits beside the conversation. The person's wish is kept; whether it
  // fits beside a drawer is decided as the window and the drawer change.
  const [overviewWanted, setOverviewWanted] = useState(
    () => readStored(OVERVIEW_STORAGE) !== '0',
  );
  const [overviewAside, setOverviewAside] = useState(false);
  // A narrow window has no room beside the conversation: the overview lies over it, as a
  // drawer does, and only one of the two at a time.
  const [overviewOverlay, setOverviewOverlay] = useState(false);
  // The card a command asked for, until the overview has brought it into view
  const [overviewCard, setOverviewCard] = useState<'usage'>();
  // The drawer opens, by whatever way, in the overview's place when that lies over the
  // conversation. Elsewhere the overview is a column of its own and stays.
  const showDrawer = () => {
    setOverviewOverlay(false);
    setInspectorOpen(true);
  };
  // The room beside the sidebar, which the conversation, the overview and the drawer share:
  // the top bar runs over all of it.
  const headBox = useRef<HTMLElement>(null);
  const [groupWidth, setGroupWidth] = useState(0);
  useLayoutEffect(() => {
    const node = headBox.current;
    if (!node) return;
    const measure = () => setGroupWidth(node.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // Where each kind of drawer was last left by the person, in pixels.
  const drawerWidths = useRef(new Map<string, number>());
  const [drawerNow, setDrawerNow] = useState(openingWidth('changes'));
  // The widths the modes had before they gave way to the overview. They have them back when the overview goes, put away by
  // the person or for want of room.
  const gaveWay = useRef(new Map<string, number | undefined>());
  const giveWidthsBack = () => {
    for (const [key, width] of gaveWay.current)
      if (width === undefined) drawerWidths.current.delete(key);
      else drawerWidths.current.set(key, width);
    gaveWay.current.clear();
  };
  // A panel the person wants to see whole, for as long as they want it there.
  const [fullView, setFullView] = useState(false);
  // What the drawer was last asked to show, with the mode it was asked of: each mode reads
  // only what was meant for it, so opening one does not move what another shows.
  const [selection, setSelection] = useState<DrawerSelection>({
    panel: 'files',
    value: '',
  });
  const [file, setFile] = useState<string | null>(null);
  const [fileOwner, setFileOwner] = useState<SourceResourceOwner>();
  const sourceOpener = useRef(
    new SourceOpenCoordinator(() => runtime.getSnapshot().activeSessionId),
  );
  const [sourceLine, setSourceLine] = useState<number | undefined>();
  const [sourceColumn, setSourceColumn] = useState<number | undefined>();
  const [quickOpen, setQuickOpen] = useState(false);
  const [agent, setAgent] = useState<string | null>(null);
  // A workflow's agent opens beside its run, in the background jobs mode: each mode keeps the one it has open.
  const [runAgent, setRunAgent] = useState<RunAgent | null>(null);
  const runAgentShown = !!besideRun(runAgent, session.id, snapshot);
  // Once its run is gone it is closed: the jobs are numbered anew after the runtime was started again, and a later run
  // with the same number is not its own.
  useEffect(() => {
    if (runAgent && !runAgentShown) setRunAgent(null);
  }, [runAgent, runAgentShown]);
  const closeAgents = () => {
    setAgent(null);
    setRunAgent(null);
  };
  const [commandTerminal, setCommandTerminal] = useState<CommandTerminalView>();
  const commandRequest = useRef(0);
  const commandReturnFocus = useRef<
    { origin: string; trigger: HTMLElement } | undefined
  >(undefined);
  const commandOrigin = useRef('');
  commandOrigin.current = JSON.stringify([
    session.id,
    agent,
    runAgent?.agent,
    location.pathname,
    file,
  ]);
  useEffect(() => {
    commandRequest.current++;
    setCommandTerminal(undefined);
  }, [session.id, agent, runAgent?.agent]);
  const openOriginalCommandTerminal = async (
    source: CommandTerminalResolveRequest,
    trigger?: HTMLElement,
  ) => {
    const request = ++commandRequest.current;
    const origin = commandOrigin.current;
    const viewSessionId = session.id;
    let reply: CommandTerminalResolution;
    try {
      reply = await workspaceCall<CommandTerminalResolution>(
        viewSessionId,
        'terminal',
        'resolveCommand',
        source,
      );
    } catch {
      if (
        request !== commandRequest.current ||
        origin !== commandOrigin.current
      )
        return;
      throw Error(t('command terminal could not be opened; try again'));
    }
    if (request !== commandRequest.current || origin !== commandOrigin.current)
      return;
    if (!reply.available) throw Error(commandTerminalUnavailable(reply.reason));
    if (
      reply.target.executionSessionId !== source.sourceSessionId ||
      (source.userShellId !== undefined
        ? reply.target.origin !== 'user-shell' ||
          reply.target.userShellId !== source.userShellId
        : reply.target.origin !== undefined ||
          reply.target.toolCallId !== source.toolCallId)
    )
      throw Error(t('command terminal source changed; open it again'));
    commandReturnFocus.current = trigger ? { origin, trigger } : undefined;
    setCommandTerminal({ viewSessionId, requestId: request, resolved: reply });
    setPanel('terminal');
    setSelection({ panel: 'terminal', value: '' });
    showDrawer();
  };
  const openCommandTerminal = (
    sourceSessionId: string,
    toolCallId: string,
    trigger?: HTMLElement,
  ) => openOriginalCommandTerminal({ sourceSessionId, toolCallId }, trigger);
  const openUserShellTerminal = (
    sourceSessionId: string,
    userShellId: string,
    trigger?: HTMLElement,
  ) => openOriginalCommandTerminal({ sourceSessionId, userShellId }, trigger);

  const openRunAgent = (opened: RunAgent | null) => {
    commandRequest.current++;
    setRunAgent(opened);
    if (opened) {
      setPanel('jobs');
      showDrawer();
    }
  };
  // A subagent opens beside the conversation, in the drawer's subagent mode. A task is a
  // conversation of its own: its link opens that conversation, as its row in the sidebar does.
  const selectAgent = (id: string | null) => {
    commandRequest.current++;
    const current = runtime.getSnapshot();
    const task = id
      ? current.agents.find((item) => item.id === id && item.task)
      : undefined;
    const conversation = task && (task.resourceSessionId ?? task.id);
    if (
      conversation &&
      current.sessions.some((item) => item.id === conversation)
    ) {
      perform(() => selectSessionAndNavigate(conversation));
      return;
    }
    // A workflow's agent opens beside its run, while that is among the background jobs.
    const flow = id
      ? current.agents.find((item) => item.id === id && item.workflow)
      : undefined;
    const job = flow && runJobOf(flow, current.jobs, current.workflows);
    if (job) {
      setSelection({ panel: 'jobs', value: job.id });
      openRunAgent({ job: job.id, agent: flow.id });
      return;
    }
    setAgent(id);
    if (id) {
      setPanel('agents');
      setSelection({ panel: 'agents', value: id });
      showDrawer();
    }
  };
  const [dialog, setDialog] = useState<DialogId | null>(null);
  const [dialogSelection, setDialogSelection] = useState('');
  const [interaction, setInteraction] = useState<Interaction | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchReturnFocus = useRef<HTMLElement | null>(null);
  const restoreSearchFocus = useRef(false);
  const [finding, setFinding] = useState(false);
  const [search, setSearch] = useState('');
  const [searchCursor, setSearchCursor] = useState(0);
  useEffect(() => setSearchCursor(0), [search, searchOpen, quickOpen]);
  const page = location.pathname.startsWith('/page/')
    ? (location.pathname.slice(6) as PageId)
    : null;
  // The first route, `/`, already shows the view it is about to become. Its
  // redirect then keeps that same view, and so whatever was typed into it.
  const home =
    location.pathname === '/home' ||
    (location.pathname === '/' && startPath(snapshot) === homePath());
  const homeQuery = new URLSearchParams(location.search);
  // No query keeps the current project. An empty value is "work without a project".
  const homeRequested = homeQuery.has('workspace')
    ? (homeQuery.get('workspace') ?? '')
    : null;
  // A narrow window lays an open mode over what it opens on. The home page has no mode buttons
  // to close it with, so there the mode stays open but is not drawn; it is back with the
  // conversation (#692).
  const inspectorVisible = inspectorOpen && !page && !(narrow && home);
  // Only a mode worth the whole workspace offers it: a file or a subagent that is open,
  // the changes, the browser's page and the terminal.
  const canBeWhole =
    !narrow &&
    ((panel === 'files' && !!file) ||
      (panel === 'agents' && !!agent) ||
      (panel === 'jobs' && runAgentShown) ||
      panel === 'changes' ||
      panel === 'terminal' ||
      registry
        .active(enabled)
        .flatMap((plugin) => plugin.panels ?? [])
        .some((item) => item.id === panel && item.fullView));
  const whole = inspectorVisible && canBeWhole && fullView;
  // Overview and modes share the right pane. A file or subagent document can widen its mode.
  const drawerOpened =
    (panel === 'files' && !!file) ||
    (panel === 'agents' && !!agent) ||
    (panel === 'jobs' && runAgentShown);
  const modeKey = drawerKey(panel, drawerOpened);
  const clusterActive = !page && !home && !whole;
  const drawerSplit = inspectorVisible && !whole;
  // The overview steps aside when the conversation would be squeezed, and comes back
  // when there is room again. What counts is the width the mode wants, not the one it
  // was squeezed to: a file that opens wide takes the room, and the overview gives way.
  const wantedDrawer = drawerSplit
    ? (drawerWidths.current.get(modeKey) ?? openingWidth(modeKey))
    : null;
  // Decided in this render, before the column is sized: the overview steps aside first
  // so the conversation keeps its minimum. The aside flag lags one effect, for the
  // margin that keeps it from flickering back.
  const overviewByRoom =
    groupWidth > 0 &&
    overviewFits({
      group: groupWidth,
      drawer: wantedDrawer,
      showing: !overviewAside,
    });
  const overviewShown =
    clusterActive &&
    (narrow
      ? overviewOverlay
      : overviewWanted && (groupWidth > 0 ? overviewByRoom : !overviewAside));
  useEffect(() => {
    // In a narrow window it lies over the conversation, and no mode gives way to it
    if (narrow) giveWidthsBack();
    if (narrow || !overviewWanted || !clusterActive || groupWidth === 0) return;
    const fits = overviewFits({
      group: groupWidth,
      drawer: wantedDrawer,
      showing: !overviewAside,
    });
    if (fits !== overviewAside) return;
    setOverviewAside(!fits);
    if (!fits) giveWidthsBack();
  }, [
    narrow,
    overviewWanted,
    clusterActive,
    groupWidth,
    drawerSplit,
    modeKey,
    wantedDrawer,
    drawerNow,
    overviewAside,
  ]);
  // The open mode's width, as laid out: the width it wants, within the room the conversation
  // leaves it.
  const drawerWidth =
    wantedDrawer === null || narrow
      ? null
      : groupWidth === 0
        ? wantedDrawer
        : clampDrawer(wantedDrawer, groupWidth, overviewShown);
  useEffect(() => {
    if (drawerWidth !== null && !whole) setDrawerNow(drawerWidth);
  }, [drawerWidth, whole]);
  // The right-hand column is as wide as what is open in it: the frame's --wb-drawer-w. A
  // narrow window lays it over the conversation, as wide as the room beside the sidebar,
  // which the frame keeps inside the window.
  const columnWidth = narrow
    ? groupWidth
    : clusterWidth({ overviewShown, drawer: drawerWidth });
  // A file or a subagent that is open takes 760 pixels: when the window has no room for that
  // beside the conversation, and the sidebar's room would give it, the sidebar folds, and
  // unfolds when the document is closed.
  useEffect(() => {
    if (narrow || groupWidth === 0 || !clusterActive) return;
    const documentOpen = drawerSplit && drawerOpened;
    if (!documentOpen) sidebarChosen.current = false;
    if (
      documentOpen &&
      !sidebarChosen.current &&
      sidebarMustFold({
        group: groupWidth,
        drawer: wantedDrawer ?? 0,
        sidebarShown: !sidebarCollapsed,
        sidebar:
          layoutBox.current
            ?.querySelector(`:scope > .${WB_PARTS.nav}`)
            ?.getBoundingClientRect().width || undefined,
      })
    ) {
      sidebarFoldedForDrawer.current = true;
      setSidebarCollapsed(true);
    } else if (!documentOpen && sidebarFoldedForDrawer.current) {
      sidebarFoldedForDrawer.current = false;
      setSidebarCollapsed(false);
    }
  }, [
    narrow,
    groupWidth,
    clusterActive,
    drawerSplit,
    drawerOpened,
    wantedDrawer,
    sidebarCollapsed,
  ]);
  // A narrow window lays the drawer over the conversation, beside the sidebar until the
  // window is narrower still. A file or a subagent that is open there takes the sidebar's
  // room too when the drawer is narrower than it wants, and gives it back when it closes.
  const [narrowFolded, setNarrowFolded] = useState(false);
  useEffect(() => {
    if (!narrow || !drawerSplit || !drawerOpened) setNarrowFolded(false);
    else if (groupWidth > 0 && groupWidth < (wantedDrawer ?? 0))
      setNarrowFolded(true);
  }, [narrow, drawerSplit, drawerOpened, groupWidth, wantedDrawer]);
  // The changes card's button: Circle loads the create-pr skill and does it.
  const startPullRequest = (action: 'create' | 'update') =>
    perform(async () => {
      if (!runtime.runSkill) throw Error(t('skills are not available here'));
      await runtime.runSkill({
        name: 'create-pr',
        text:
          action === 'update'
            ? "Bring this branch's pull request up to date."
            : 'Create a pull request for this branch.',
        display: '/create-pr',
      });
    });
  const toggleOverview = () => {
    if (narrow) {
      setOverviewOverlay(!overviewShown);
      setInspectorOpen(false);
      return;
    }
    if (overviewShown) {
      giveWidthsBack();
      setOverviewWanted(false);
      writeStored(OVERVIEW_STORAGE, '0');
      return;
    }
    setOverviewWanted(true);
    writeStored(OVERVIEW_STORAGE, '1');
    setOverviewAside(false);
    // It stepped aside for want of room: the drawer gives way, or closes.
    if (drawerSplit && groupWidth > 0) {
      const room = makeRoomForOverview({
        group: groupWidth,
        drawer: drawerNow,
      });
      if (room.drawer === null) setInspectorOpen(false);
      else {
        if (!gaveWay.current.has(modeKey))
          gaveWay.current.set(modeKey, drawerWidths.current.get(modeKey));
        drawerWidths.current.set(modeKey, room.drawer);
        setDrawerNow(room.drawer);
      }
    }
  };
  // The person drags the drawer's edge, or uses the keys on it.
  const resizeDrawer = (width: number) => {
    // Widening the drawer past what the conversation can spare takes the overview's
    // room too: it steps aside as the width passes, and the column follows at once.
    gaveWay.current.delete(modeKey);
    drawerWidths.current.set(modeKey, width);
    setDrawerNow(width);
  };
  // A panel that cannot fill the workspace, or a panel that is gone, ends the view.
  useEffect(() => {
    if (!canBeWhole || !inspectorVisible) setFullView(false);
  }, [canBeWhole, inspectorVisible]);
  // In a narrow window a mode or the overview lies over the conversation (#692). What it
  // covers is inert, out of reach of the keyboard and the accessibility tree, until it closes.
  const overlaid = narrow && (drawerSplit || overviewShown);
  const mainStack = useRef<HTMLElement>(null);
  // The right-hand column's row: the overview, the handle and the open mode. The full view
  // keeps the open mode in the same place, so its native sessions and drafts stay mounted.
  const workCluster = useRef<HTMLDivElement>(null);
  // The view takes the focus when it opens, so Escape is one keystroke away, and the way
  // out is always in its own header as well.
  useEffect(() => {
    if (whole) workCluster.current?.focus();
  }, [whole]);
  // Escape in the conversation or the right-hand column ends the full view, closes the
  // drawer, or takes away the overview laid over the conversation.
  const onContentKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    // Portal menus bubble through React, but own Escape outside this panel's DOM.
    if (
      event.key !== 'Escape' ||
      event.defaultPrevented ||
      composes(event.nativeEvent) ||
      !event.currentTarget.contains(event.target as Node)
    )
      return;
    if (whole) setFullView(false);
    else if (inspectorVisible) closeDrawer();
    else if (narrow && overviewOverlay) setOverviewOverlay(false);
    else return;
    // That was all of this press: it does not stop the turn as well
    event.preventDefault();
  };
  const overlayOpener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    const covered =
      active === document.body ||
      (!!active && !!mainStack.current?.contains(active));
    if (overlaid) {
      // Focus in the conversation would fall to the page, where esc is not heard: it moves
      // over to what covers it, and goes back to where it was when that closes.
      if (!covered) return;
      overlayOpener.current =
        active instanceof HTMLElement && active !== document.body
          ? active
          : null;
      workCluster.current?.focus({ preventScroll: true });
      return;
    }
    const opener = overlayOpener.current;
    overlayOpener.current = null;
    // A window grown wide keeps the open mode beside the conversation, and its focus there.
    if (drawerSplit || overviewShown || !opener?.isConnected) return;
    if (active === document.body || workCluster.current?.contains(active))
      opener.focus({ preventScroll: true });
  }, [overlaid]);
  // The goal and the loops: a card of the overview, or a row above the message box in every
  // render that has no overview. The keyboard goes back to the message box when what had it
  // there is gone, or to the overview while that lies over the conversation.
  const goal = useGoal(session, () => {
    if (overlaid) workCluster.current?.focus({ preventScroll: true });
    else
      focusMessageComposer(
        mainStack.current?.querySelector<HTMLTextAreaElement>(
          '.composer textarea',
        ),
      );
  });
  // Escape leaves the full view from anywhere in the window. The panel's own
  // handler only hears keys while the panel itself is focused.
  useEffect(() => {
    if (!whole) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey
      )
        return;
      // A dialog or a menu takes Escape itself, and so do the browser's address and
      // find fields and the form of the goal
      if (document.querySelector('[role="dialog"], [role="menu"]')) return;
      if (
        event.target instanceof Element &&
        event.target.closest(`.native-browser input, .${GOAL_PARTS.form}`)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      setFullView(false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [whole]);
  const sessionSelection = useRef({ revision: 0, pending: Promise.resolve() });
  const selectSessionAndNavigate = (id: string) => {
    const revision = ++sessionSelection.current.revision;
    // A page opened meanwhile, such as settings, also supersedes it. The
    // address changes before the router renders that page.
    const address = window.location.href;
    // A session switch can load trusted configuration asynchronously. Preserve user
    // selection order and let only the latest request choose the visible route.
    const pending = sessionSelection.current.pending
      .catch(() => {})
      .then(async () => {
        if (revision !== sessionSelection.current.revision) return;
        try {
          await runtime.selectSession(id);
        } catch (error) {
          if (revision === sessionSelection.current.revision) throw error;
          return;
        }
        if (
          revision !== sessionSelection.current.revision ||
          window.location.href !== address ||
          runtime.getSnapshot().activeSessionId !== id
        )
          return;
        sourceOpener.current.cancel();
        setFile(null);
        setFileOwner(undefined);
        closeAgents();
        navigate(`/session/${id}`);
      });
    sessionSelection.current.pending = pending;
    return pending;
  };
  const [queueRequest, setQueueRequest] = useState(0);
  const onSession = (focusComposer = false) => {
    sourceOpener.current.cancel();
    setFile(null);
    setFileOwner(undefined);
    closeAgents();
    navigate(
      `/session/${runtime.getSnapshot().activeSessionId}`,
      focusComposer
        ? { state: { focusComposer: performance.now() } }
        : undefined,
    );
  };
  const connectedBot = isHubConnected(snapshot);
  const automaticConnection = useRef(false);
  useEffect(() => {
    if (
      shouldOpenInitialConnectionModal({
        mode: runtime.mode,
        configured: snapshot.runtime?.configured,
        snapshot,
        pathname: route.pathname,
      })
    ) {
      automaticConnection.current = true;
      setDialogSelection('');
      setDialog('connect');
    }
  }, []);
  useEffect(() => {
    if (connectedBot && automaticConnection.current) {
      automaticConnection.current = false;
      setDialog((current) => (current === 'connect' ? null : current));
    }
  }, [connectedBot]);
  const onDialog = (kind: DialogId, choice = '') => {
    automaticConnection.current = false;
    setDialogSelection(choice);
    setDialog(kind);
  };
  // A secret belongs to one session. Open it only in the live app, and only
  // while that session is the one on screen. The preview's sample request,
  // and a request for a session the home page is not showing, stay closed.
  const viewedSessionId = location.pathname.startsWith('/session/')
    ? location.pathname.slice(9)
    : undefined;
  const pendingSecret = snapshot.interactions.find(
    (item) =>
      runtime.mode === 'live' &&
      item.kind === 'secret' &&
      item.status === 'pending' &&
      item.sessionId === viewedSessionId,
  );
  useEffect(() => {
    if (pendingSecret) onDialog('secret');
  }, [pendingSecret?.id]);
  const onPanel = (kind: PanelId, choice = '') => {
    // The overview is a column of its own, not one of the drawer's modes.
    if (kind === 'overview') {
      // It belongs to the conversation, which the home page or another page may cover
      if (page || home) onSessionRoute();
      if (!overviewShown) toggleOverview();
      if (choice === 'usage') setOverviewCard(choice);
      return;
    }
    if (
      (kind === 'browser' || kind === 'terminal') &&
      autoOpen.current.poppedModes.has(kind)
    ) {
      const target =
        choice && (kind === 'terminal' || /^https?:\/\//i.test(choice))
          ? choice
          : undefined;
      popOut(kind, target);
      return;
    }
    if (kind === 'agents' && choice) return selectAgent(choice);
    setPanel(kind);
    setSelection({ panel: kind, value: choice, sessionId: session.id });
    // The button alone keeps the agent that is open beside its run, as the files button keeps its file. A job that is
    // chosen is what shows.
    if (kind === 'jobs' && choice) setRunAgent(null);
    showDrawer();
  };
  const openCheckoutTerminal = () =>
    perform(async () => {
      const shell = await workspaceCall<TerminalSnapshot>(
        session.id,
        'terminal',
        'create',
      );
      if (runtime.getSnapshot().activeSessionId !== session.id) return;
      commandRequest.current++;
      setCommandTerminal(undefined);
      onPanel('terminal', shell.id);
    });
  // When Circle starts using this conversation's browser, its panel opens so the person
  // sees it work: once per start, and never by taking the person away from another page.
  // A narrow window lays the panel over the conversation, where Circle's cards and the
  // input box are: there it stays closed until the person opens it.
  const browserOperating = useRef(false);
  const onPage = location.pathname.startsWith('/page/');
  // Whether a panel may open is read as each event comes. Only another conversation
  // starts what was seen over: a page, a narrow window or a window popped out or put back
  // change whether it opens, not whether a start or a console is new.
  const autoOpen = useRef({ onPage, narrow, poppedModes });
  autoOpen.current = { onPage, narrow, poppedModes };
  useEffect(() => {
    const host = desktopHost();
    if (!host) return;
    browserOperating.current = false;
    const show = (state: Awaited<ReturnType<typeof host.browserState>>) => {
      if (!isSessionBrowser(state, session.id)) return;
      const started = !!state.operating && !browserOperating.current;
      browserOperating.current = !!state.operating;
      const { onPage, narrow, poppedModes } = autoOpen.current;
      if (started && !onPage && !narrow && !poppedModes.has('browser')) {
        setPanel('browser');
        setInspectorOpen(true);
      }
    };
    return host.onBrowserEvent(show);
  }, [session.id]);
  // The same courtesy for a device console: when Circle opens one, its panel opens too,
  // once per appearance and never over another page or a narrow window.
  const terminalCount = useRef(0);
  useEffect(() => {
    const host = desktopHost();
    if (!host) return;
    terminalCount.current = 0;
    const show = (event: TerminalEvent) => {
      if (event.kind !== 'state' || !isSessionTerminal(event.state, session.id))
        return;
      const opened = event.state.sessions.length > terminalCount.current;
      terminalCount.current = event.state.sessions.length;
      const { onPage, narrow, poppedModes } = autoOpen.current;
      if (opened && !onPage && !narrow && !poppedModes.has('terminal')) {
        setPanel('terminal');
        setInspectorOpen(true);
      }
    };
    return host.onTerminalEvent(show);
  }, [session.id]);
  const openSource = async (
    path: string,
    line?: number,
    column?: number,
    sourceOwner?: SourceResourceOwner,
    /** Opened from the conversation, where a page or PDF is shown in the browser. */
    asPage = false,
  ) => {
    commandRequest.current++;
    const sourceSessionId = session.id;
    const result = await sourceOpener.current.open(
      sourceSessionId,
      async () => {
        const target = /^file:/i.test(path) ? sourceLocation(path) : null;
        if (/^file:/i.test(path) && !target)
          throw Error('unsupported source path');
        let requested = target?.path ?? path;
        if (/^\/[A-Za-z]:[\\/]/.test(requested)) requested = requested.slice(1);
        const relative =
          runtime.mode === 'live'
            ? (
                await workspaceCall<{ path: string }>(
                  sourceOwner?.sessionId ?? sourceSessionId,
                  'documents',
                  'resolveSource',
                  { path: requested },
                )
              ).path
            : workspaceRelativePath(
                requested,
                snapshot.workspaces.find(
                  (item) =>
                    item.id ===
                    (sourceOwner?.workspaceId ?? session.workspaceId),
                )?.path ?? '',
              );
        if (runtime.mode !== 'live') await readNativeFile(runtime, relative);
        return {
          path: relative.replaceAll('\\', '/'),
          line: line ?? target?.line,
          column: column ?? target?.column,
        };
      },
    );
    if (result.status === 'superseded') return;
    if (result.status === 'failed') {
      const error = result.error;
      notify(
        error instanceof Error
          ? error.message === 'source is outside the workspace' ||
            error.message === 'source is outside the granted workspace'
            ? t('source is outside the workspace')
            : error.message === 'unsupported source path'
              ? t('unsupported source path')
              : error.message
          : t('file could not be opened'),
      );
      return;
    }
    // A page or PDF of the workspace opens in the conversation's browser, where it reads
    // only the workspace and nothing on the network (apps/desktop/src/local-pages.ts)
    const host = desktopHost();
    if (
      asPage &&
      /\.(html?|pdf)$/i.test(result.source.path) &&
      runtime.mode === 'live' &&
      host?.browserLocalPage
    ) {
      try {
        const url = await host.browserLocalPage(
          sourceSessionId,
          result.source.path,
          sourceOwner?.sessionId,
        );
        if (poppedModes.has('browser')) {
          popOut('browser');
          await host.browserNavigate(sourceSessionId, url);
        } else onPanel('browser', url);
      } catch (error) {
        notify(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    setFileOwner(sourceOwner ?? undefined);
    setFile(result.source.path);
    setSourceLine(result.source.line);
    setSourceColumn(result.source.column);
    setPanel('files');
    showDrawer();
    navigate(`/session/${sourceSessionId}`);
  };

  // Plan mode's plan opens where a file opens. Circle keeps it in its data folder, so a
  // tool row that wrote it opens it here, not as a workspace file.
  const openPlan = () => {
    sourceOpener.current.cancel();
    setFileOwner(undefined);
    setFile(PLAN);
    setPanel('files');
    showDrawer();
  };
  const closeFile = () => {
    sourceOpener.current.cancel();
    setFile(null);
    setFileOwner(undefined);
    if (narrow) setInspectorOpen(false);
  };
  // The plan folder is Circle's, in its data folder: the plan opens as the plan, and any
  // other file the model wrote there opens read only, never as a workspace path
  const openPlanFolderFile = (path: string) => {
    sourceOpener.current.cancel();
    setFileOwner(undefined);
    setFile(PLAN_FOLDER_FILE + path);
    setPanel('files');
    showDrawer();
  };
  const onFile = (
    path: string,
    line?: number,
    column?: number,
    asPage = false,
  ) => {
    const named = path.replace(/^\/*/, '/');
    if (session.plan && named === session.plan.file) return openPlan();
    if (planFolderFile(named)) return openPlanFolderFile(named);
    return openSource(path, line, column, undefined, asPage);
  };
  // When Circle writes the plan, it opens: once in a turn, so a plan closed while Circle
  // works stays closed until the plan card asks about it, and then it opens again. It
  // never opens over another page or in a narrow window, where it would cover the
  // conversation and the card.
  const planCard = snapshot.interactions.find(
    (item) =>
      item.sessionId === session.id &&
      item.kind === 'plan-exit' &&
      item.status === 'pending',
  )?.id;
  const planSeen = useRef<{ at?: string; turn?: number; card?: string }>({});
  useEffect(() => {
    planSeen.current = { at: session.plan?.updatedAt, card: planCard };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id]);
  useEffect(() => {
    const seen = planSeen.current;
    const at = session.plan?.updatedAt;
    const turn = session.turn?.startedAt;
    const wrote = !!at && at !== seen.at && turn !== seen.turn;
    const asked = !!planCard && planCard !== seen.card && !!at;
    seen.at = at;
    seen.card = planCard;
    if (!(wrote || asked) || onPage || narrow) return;
    if (wrote) seen.turn = turn;
    openPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.plan?.updatedAt, planCard]);
  const onAgentFile = (path: string, line?: number, column?: number) => {
    const from = panel === 'jobs' ? runAgent?.agent : agent;
    const origin = snapshot.agents.find(
      (item) => item.id === from && item.sessionId === session.id,
    );
    const owner = origin && agentSourceOwner(origin);
    if (!owner) {
      notify(t('source workspace is not available'));
      return;
    }
    return openSource(path, line, column, owner);
  };
  const onSessionRoute = () =>
    navigate(`/session/${runtime.getSnapshot().activeSessionId}`);
  // A link an extension or an MCP server's sign-in asked to open: the browser panel opens it,
  // once. The runtime keeps it until this window says it opened it, so a link that came before
  // the window loaded still opens, and a window that loads again does not open it a second time.
  const openedLink = useRef<string>(undefined);
  useEffect(() => {
    const request = snapshot.openUrl;
    if (
      !request ||
      request.id === openedLink.current ||
      request.sessionId !== session.id
    )
      return;
    openedLink.current = request.id;
    if (desktopHost() && enabled.includes('browser')) {
      // The browser panel sits beside the session: show the session, then the panel.
      onSessionRoute();
      onPanel('browser', request.url);
    }
    // Without the panel, the window's own handler hands it to the system browser.
    else window.open(request.url, '_blank', 'noopener');
    void runtime.request('link-opened', { id: request.id });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.openUrl?.id, session.id]);
  useEffect(() => {
    if (location.pathname === '/') {
      navigate(startPath(snapshot), { replace: true });
      return;
    }
    if (location.pathname === '/home') {
      sourceOpener.current.cancel();
      setFile(null);
      setFileOwner(undefined);
      closeAgents();
      return;
    }
    const id = location.pathname.startsWith('/session/')
      ? location.pathname.slice(9)
      : undefined;
    if (id && id !== session.id) {
      if (snapshot.sessions.some((item) => item.id === id))
        perform(() => runtime.selectSession(id));
      else navigate(`/session/${session.id}`, { replace: true });
    }
  }, [location.pathname]);
  useEffect(() => {
    sourceOpener.current.cancel();
    setFile(null);
    setFileOwner(undefined);
    closeAgents();
    const id = location.pathname.startsWith('/session/')
      ? location.pathname.slice(9)
      : undefined;
    if (id && !snapshot.sessions.some((item) => item.id === id))
      navigate(`/session/${session.id}`, { replace: true });
  }, [session.id, executionWorkspaceId]);
  useEffect(() => {
    const apply = () => {
      applyTheme(
        snapshot.settings.theme,
        snapshot.settings.textSize,
        snapshot.settings.codeFont,
      );
      // The browser's own pages (a certificate warning) and its pointer use these colours
      void desktopHost()
        ?.setTheme(document.documentElement.dataset.theme === 'dark')
        .catch(() => {});
    };
    apply();
    const media = matchMedia('(prefers-color-scheme: dark)');
    media.addEventListener('change', apply);
    return () => media.removeEventListener('change', apply);
  }, [
    snapshot.settings.theme,
    snapshot.settings.textSize,
    snapshot.settings.codeFont,
  ]);
  const pickFiles = async (
    importing = false,
    into?: (attachment: Attachment) => void,
  ) => {
    const originSessionId = runtime.getSnapshot().activeSessionId;
    if (desktopHost()) {
      try {
        const files = await desktopHost()!.chooseFiles(
          importing ? 'import' : 'attach',
        );
        for (const item of files) {
          if (importing) {
            if (runtime.mode === 'live') {
              await runtime.request(
                'import-native-session',
                {
                  content: item.content,
                },
                originSessionId,
              );
              onSession();
              continue;
            }
            if (item.name.endsWith('.json')) {
              const value = JSON.parse(item.content);
              if (value.schema === 'circle-workbench-preview/v1') {
                const imported = parsePreviewBundle(
                  item.content,
                  currentSession(runtime.getSnapshot()),
                );
                const id = await runtime.newSession();
                runtime.change((state) => {
                  const index = state.sessions.findIndex(
                    (session) => session.id === id,
                  );
                  state.sessions[index] = { ...imported, id };
                });
                onSession();
                continue;
              }
            }
            const id = await runtime.newSession();
            runtime.change((state) => {
              const target = currentSession(state);
              target.title = item.name;
              const messageId = crypto.randomUUID();
              target.messages = [
                {
                  id: messageId,
                  parentId: null,
                  role: 'user',
                  text: item.content,
                  at: 'imported',
                },
              ];
              target.leafId = messageId;
            });
            onSession();
          } else if (into) into(nativeAttachment(item));
          else {
            const target = runtime
              .getSnapshot()
              .sessions.find((session) => session.id === originSessionId);
            if (target && target.lifecycle !== 'deleting')
              runtime.updateSessionView(originSessionId, {
                attachments: [...target.attachments, nativeAttachment(item)],
              });
          }
        }
      } catch (error) {
        if (!into && runtime.getSnapshot().activeSessionId !== originSessionId)
          return;
        notify(
          error instanceof Error
            ? error.message
            : t('native file selection failed'),
        );
      }
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = !importing;
    input.accept = importing
      ? '.json,.jsonl,.md,.txt'
      : '.txt,.md,.ts,.tsx,.js,.json,.jsonl,.py,.log,.csv,.yaml,.yml,.png,.jpg,.jpeg,.gif,.webp,.pdf';
    input.onchange = async () => {
      try {
        for (const item of Array.from(input.files ?? [])) {
          if (item.size > 4_000_000) {
            notify('file exceeds the 4 MB preview limit');
            continue;
          }
          if (importing) {
            const text = await item.text();
            if (runtime.mode === 'live') {
              await runtime.request(
                'import-native-session',
                { content: text },
                originSessionId,
              );
              onSession();
              continue;
            }
            if (item.name.endsWith('.json')) {
              const value = JSON.parse(text);
              if (
                value.schema === 'circle-workbench-preview/v1' &&
                value.session?.messages?.length < 10000 &&
                Array.isArray(value.session.messages) &&
                Array.isArray(value.session.attachments)
              ) {
                const imported = parsePreviewBundle(
                  text,
                  currentSession(runtime.getSnapshot()),
                );
                const id = await runtime.newSession();
                runtime.change((state) => {
                  const index = state.sessions.findIndex(
                    (value) => value.id === id,
                  );
                  state.sessions[index] = { ...imported, id };
                });
                onSession();
                continue;
              }
            }
            const id = await runtime.newSession();
            runtime.change((state) => {
              const target = currentSession(state);
              target.title = item.name;
              const messageId = crypto.randomUUID();
              target.messages = [
                {
                  id: messageId,
                  parentId: null,
                  role: 'user',
                  text,
                  at: 'imported',
                },
              ];
              target.leafId = messageId;
            });
            if (item.name.endsWith('.jsonl'))
              runtime.request('import-native-session', { name: item.name });
            onSession();
            notify('file imported into local preview; no runtime was started');
            continue;
          }
          let kind: Attachment['kind'] = 'file';
          let content = '';
          if (/^image\/(png|jpeg|gif|webp)$/.test(item.type)) {
            kind = 'image';
            content = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(Error(t('file could not be read')));
              reader.readAsDataURL(item);
            });
          } else if (item.type === 'application/pdf') {
            kind = 'document';
            content =
              'PDF attachment metadata saved; binary delivery needs a runtime.';
          } else content = await item.slice(0, 256000).text();
          const attachment: Attachment = {
            id: crypto.randomUUID(),
            name: item.name,
            kind,
            content,
            mime: item.type,
            size: item.size,
            truncated: kind === 'file' && item.size > 256000,
          };
          if (into) into(attachment);
          else {
            const target = runtime
              .getSnapshot()
              .sessions.find((session) => session.id === originSessionId);
            if (target && target.lifecycle !== 'deleting')
              runtime.updateSessionView(originSessionId, {
                attachments: [...target.attachments, attachment],
              });
          }
        }
      } catch (error) {
        if (!into && runtime.getSnapshot().activeSessionId !== originSessionId)
          return;
        notify(
          error instanceof Error
            ? error.message
            : t('file could not be imported'),
        );
      }
    };
    input.click();
  };
  setRouter((result) => {
    if (result.openQueue) {
      onSession();
      setQueueRequest((value) => value + 1);
    }
    if (result.openSession) onSession(result.focusComposer);
    if (result.focusComposer) sealComposerFocus();
    if (result.page) navigate('/page/' + result.page);
    if (result.dialog) onDialog(result.dialog, result.selection);
    if (result.panel) onPanel(result.panel, result.selection);
    if (result.effect === 'copy') {
      const answer = [...currentSession(runtime.getSnapshot()).messages]
        .reverse()
        .find((message) => message.role === 'assistant');
      copyText(answer?.text ?? '').then(
        () => notify(t('copied')),
        () => notify(t('clipboard unavailable')),
      );
    }
    if (result.effect === 'import') pickFiles(true);
  });
  useEffect(() => {
    const host = desktopHost();
    return host?.onAction((action) => {
      if (action === 'open-folder') {
        void openNativeWorkspace(runtime)
          .then((selected) => {
            if (selected)
              openHome(
                navigate,
                `${location.pathname}${location.search}`,
                selected,
              );
          })
          .catch((error) => notify(folderOpenMessage(error)));
      } else if (action === 'new') {
        armComposerFocus();
        openHome(navigate, `${location.pathname}${location.search}`);
      } else if (action === 'settings') navigate('/page/settings');
      else if (action === 'help') navigate('/page/help');
      else act(() => runtime.command(action));
    });
  }, [runtime, navigate, location.pathname, location.search]);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (document.documentElement.dataset.keyCapture) return;
      // A dialog retained only for its exit animation no longer owns shortcuts.
      if (document.querySelector('[role="dialog"]:not([data-state="closed"])'))
        return;
      // Keys typed in a terminal are the shell's: Ctrl+K there is ^K, not search.
      if (terminalOwnsKey(event)) return;
      if (isDesktopSearch(event)) {
        event.preventDefault();
        searchReturnFocus.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        restoreSearchFocus.current = true;
        setQuickOpen(false);
        setSearchOpen(true);
      } else if (isChord(event, DESKTOP_QUICK_OPEN_CHORD)) {
        event.preventDefault();
        searchReturnFocus.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
        restoreSearchFocus.current = true;
        setQuickOpen(true);
        setSearch('');
        setSearchOpen(true);
        return;
      }
      // Capture, and no check of the focused field but a terminal (above): the
      // rename box and the composer stop the bubble, and Linux has no menu
      // accelerator for this.
      if (isDesktopSettings(event)) {
        event.preventDefault();
        navigate('/page/settings');
        return;
      }
      // The desktop File menu owns Ctrl+N and opens home. Handling it here as
      // well would open it twice. The preview has no menu, so the chord is here.
      if (!desktopHost() && isDesktopNewSession(event)) {
        event.preventDefault();
        armComposerFocus();
        openHome(navigate, `${location.pathname}${location.search}`);
        return;
      }
      if (
        matchingAction(
          event,
          effectiveBindings(snapshot.settings.keybindings),
        ) === 'sidebar.toggle'
      ) {
        event.preventDefault();
        toggleSidebar();
      }
    };
    addEventListener('keydown', handle, true);
    return () => removeEventListener('keydown', handle, true);
  }, [
    act,
    narrow,
    navigate,
    runtime,
    snapshot.settings.keybindings,
    location.pathname,
    location.search,
  ]);
  const pluginPage = pluginPages.find((item) => item.page.id === page);
  const installedPage = registry.plugins.find((plugin) =>
    plugin.pages?.some((item) => item.id === page),
  );
  // The open file: its view is the library's drawer file, which fills the room it is given.
  const fileView = (
    <>
      {file === PLAN ? (
        <PlanView onClose={closeFile} />
      ) : file?.startsWith(PLAN_FOLDER_FILE) ? (
        <PlanView
          file={file.slice(PLAN_FOLDER_FILE.length)}
          onClose={closeFile}
        />
      ) : (
        file &&
        (pictureFile(file) ? (
          <PictureView
            path={file}
            sessionId={fileOwner?.sessionId}
            onClose={closeFile}
          />
        ) : (
          <NativeResourceBoundary name={t('editor')} resetKey={file}>
            {/* While the editor loads, its place is the drawer file's, so the index
                beside it keeps its place. */}
            <Suspense
              fallback={
                <section className={DRAWER_PARTS.file}>
                  <p role="status">{t('opening file…')}</p>
                </section>
              }
            >
              <FileViewer
                path={file}
                line={sourceLine}
                column={sourceColumn}
                resourceOwner={fileOwner}
                onNavigate={(path, line, column) =>
                  openSource(path, line, column, fileOwner)
                }
                onClose={closeFile}
              />
            </Suspense>
          </NativeResourceBoundary>
        ))
      )}
    </>
  );
  const content = pluginPage ? (
    <PluginBoundary key={pluginPage.page.id} name={pluginPage.plugin.title}>
      <pluginPage.page.component sessionId={session.id} />
    </PluginBoundary>
  ) : page && installedPage ? (
    <div className={`${EMPTY_STATE} empty-state`}>
      <h3 className={EMPTY_PARTS.title}>{t('plugin disabled')}</h3>
      <p>{t('Records and execution state have been preserved.')}</p>
      <Button onClick={() => navigate('/page/extensions')}>
        {t('manage interface components')}
      </Button>
    </div>
  ) : page === 'remote-bot' ? (
    <RemoteBotChat />
  ) : page && ['knowledge', 'memory', 'workflows'].includes(page) ? (
    <KnowledgePage
      key={page}
      section={page as 'knowledge' | 'memory' | 'workflows'}
    />
  ) : page ? (
    <ManagementPage
      page={page}
      onSession={onSession}
      onDialog={onDialog}
      onPanel={onPanel}
    />
  ) : home ? (
    <Home
      requestedId={homeRequested}
      onDialog={onDialog}
      onStarted={(id) => navigate(`/session/${id}`)}
      onAttach={(accept) => void pickFiles(false, accept)}
    />
  ) : (
    // The conversation lays out straight in the main column
    <NativeResourceBoundary name={t('conversation')} resetKey={session.id}>
      <Conversation
        goal={overviewShown ? undefined : goal}
        queueRequest={queueRequest}
        focusComposer={
          location.pathname === `/session/${session.id}`
            ? (location.state as { focusComposer?: number } | null)
                ?.focusComposer
            : undefined
        }
        onDialog={onDialog}
        onPanel={onPanel}
        onAgent={selectAgent}
        onFile={onFile}
        onAttach={() => pickFiles()}
        onCommand={() => {
          setSearch('');
          setSearchOpen(true);
        }}
        finding={finding}
        setFinding={setFinding}
      />
    </NativeResourceBoundary>
  );
  // The session's own actions, under its title as Claude has them.
  const SESSION_ACTIONS = [
    [() => t('rename'), () => act(() => runtime.command('name'))],
    [() => t('session details'), () => onDialog('session')],
    [() => t('find in conversation'), () => setFinding(true)],
    [() => t('session tree'), () => onDialog('tree')],
    [() => t('move to folder…'), () => onDialog('move-session', session.id)],
    [() => t('fork'), () => act(() => runtime.command('fork'))],
    [() => t('clone'), () => act(() => runtime.command('clone'))],
    [() => t('compact context'), () => act(() => runtime.command('compact'))],
    [() => t('export'), () => act(() => runtime.command('export'))],
    [() => t('share locally'), () => act(() => runtime.command('share'))],
    [() => t('undo on screen'), () => act(() => runtime.command('undo'))],
    [() => t('redo on screen'), () => act(() => runtime.command('redo'))],
  ] as const;
  // Closing the drawer, by its mode's button or esc: a command's terminal still on its way
  // does not open it again, and what opened that terminal has the keyboard back.
  const closeDrawer = () => {
    commandRequest.current++;
    // The conversation a narrow drawer covered is inert until this commits, and an inert
    // trigger cannot take the focus back.
    flushSync(() => setInspectorOpen(false));
    const previous = commandReturnFocus.current;
    if (
      panel === 'terminal' &&
      commandTerminal &&
      previous?.origin === commandOrigin.current &&
      previous.trigger.isConnected
    )
      previous.trigger.focus({ preventScroll: true });
  };
  const inspector = (
    <NativeResourceBoundary name={t('inspector')} resetKey={panel}>
      <Inspector
        resourcesPaused={home}
        fileView={file ? fileView : undefined}
        filePath={file ?? undefined}
        fileOwnerKey={fileOwner?.sessionId ?? session.id}
        panel={panel}
        visible={inspectorVisible}
        popped={poppedModes}
        onPopOut={popOut}
        commandTerminal={commandTerminal}
        onExitCommandTerminal={() => {
          commandRequest.current++;
          commandReturnFocus.current = undefined;
          setCommandTerminal(undefined);
        }}
        onSession={(id) => {
          perform(() => selectSessionAndNavigate(id));
        }}
        selection={selection}
        onPanel={onPanel}
        onClose={closeDrawer}
        onFile={onFile}
        onAgentFile={onAgentFile}
        agent={agent}
        onAgent={selectAgent}
        runAgent={runAgent}
        onRunAgent={openRunAgent}
        onDialog={onDialog}
        onInteraction={(item) => {
          if (item.kind === 'secret') {
            onDialog('secret');
          } else setInteraction(item);
        }}
      />
    </NativeResourceBoundary>
  );
  const searchItems = searchOpen
    ? [
        ...[
          { id: 'new', label: t('new session') },
          { id: 'compact', label: t('compact context') },
          { id: 'fork', label: t('fork') },
          { id: 'export', label: t('export') },
          { id: 'name', label: t('rename') },
        ].map((command) => ({
          id: 'command-' + command.id,
          label: command.label,
          detail: t('command'),
          // A new session starts from the home composer, as everywhere else.
          run: () =>
            command.id === 'new'
              ? openHome(navigate, `${location.pathname}${location.search}`)
              : act(() => runtime.command(command.id)),
        })),
        ...pluginPages.map(({ page }) => ({
          id: 'plugin-' + page.id,
          label: page.title,
          detail: t('plugin page'),
          run: () => navigate('/page/' + page.id),
        })),
        ...visibleSessions(snapshot.sessions).map((item) => {
          const workspace = snapshot.workspaces.find(
            (entry) => entry.id === item.workspaceId,
          );
          return {
            id: `session:${item.id}`,
            label: sessionTitle(item.title),
            detail: workspace
              ? t('session · {workspace}', {
                  workspace: workspaceLabel(workspace, snapshot.agents),
                })
              : t('session'),
            run: () => perform(() => selectSessionAndNavigate(item.id)),
          };
        }),
        ...(connectedBot
          ? [
              {
                id: 'page:remote-bot',
                label: t('my bot'),
                detail: t('page'),
                run: () => navigate('/page/remote-bot'),
              },
            ]
          : []),
        {
          id: 'page:sessions',
          label: t('all sessions'),
          detail: t('page'),
          run: () => navigate('/page/sessions'),
        },
        ...settingsGroups({
          live: runtime.mode === 'live',
          network: !!snapshot.runtime?.network,
        }).flatMap((group) =>
          group.sections.map((item) => ({
            id: `page:${item.id}`,
            label: item.label,
            detail: t('settings'),
            run: () => navigate(settingsHref(item.id)),
          })),
        ),
        ...snapshot.files
          .filter((item) => item.workspaceId === executionWorkspaceId)
          .map((item) => ({
            id: `file:${item.id}`,
            label: item.path,
            detail: t('file'),
            run: () => onFile(item.path),
          })),
        ...visibleSessions(snapshot.sessions).flatMap((item) =>
          historyMessages(item).map((message) => ({
            id: `message:${item.id}:${message.id}`,
            label: message.text,
            detail: t('message history'),
            run: () =>
              perform(() =>
                selectSessionAndNavigate(item.id).then(() => {
                  if (
                    message.role !== 'user' ||
                    runtime.getSnapshot().activeSessionId !== item.id
                  )
                    return;
                  runtime.change((state) => {
                    const target = state.sessions.find(
                      (session) => session.id === item.id,
                    );
                    if (target) target.draft = message.text;
                  });
                }),
              ),
          })),
        ),
      ]
        .filter(
          (item) =>
            (!quickOpen || item.detail === t('file')) &&
            (item.label + ' ' + item.detail)
              .toLowerCase()
              .includes(search.toLowerCase()),
        )
        // A long history is thousands of past messages: before anything is typed they
        // all match, and drawing every row held the window for seconds. The first rows
        // keep their order (commands, sessions, pages, files, then messages), and
        // typing narrows the rest into view.
        .slice(0, SEARCH_RESULT_LIMIT)
    : [];
  // The provider holds the source previews too: an attachment's text copies itself
  const surface = (
    <Tooltip.Provider delayDuration={TOOLTIP_DELAY_MS}>
      <SourceNavigation
        // A link in the conversation shows a page or PDF as the page; the files and changes
        // modes open the file itself, so a page's source stays editable there
        onFile={(path, line, column) => onFile(path, line, column, true)}
        onChange={(path) => onPanel('changes', path)}
      >
        <div
          className={wbClass({
            navFolded:
              (sidebarCollapsed && !narrow) || narrowFolded || sidebarAway,
            drawerFolded: !narrow && !drawerSplit && !overviewShown && !whole,
            drawerOpen: overlaid,
            full: whole,
            // macOS draws the window's buttons in the window, over the sidebar's first row
            windowButtons:
              document.documentElement.dataset.desktop === 'darwin',
          })}
          // Closed, split beside the conversation, or laid over it in a narrow window.
          data-inspector-mode={
            drawerSplit || overviewShown
              ? narrow
                ? 'overlay'
                : 'split'
              : 'closed'
          }
          style={{ '--wb-drawer-w': `${columnWidth}px` } as CSSProperties}
        >
          <div ref={layoutBox} className={WB_PARTS.layout}>
            <Sidebar
              onSearch={() => setSearchOpen(true)}
              onHide={toggleSidebar}
              onDialog={onDialog}
              renaming={dialog === 'rename'}
            />
            <header ref={headBox} className={WB_PARTS.head}>
              <div className={WB_PARTS.headStart}>
                <IconButton
                  label={t('show or hide the sidebar')}
                  onClick={toggleSidebar}
                >
                  <PanelLeft size={16} />
                </IconButton>
                {page || home ? (
                  <span className={WB_PARTS.pageTitle}>
                    {home ? t('new session') : shellPageTitle(page!)}
                  </span>
                ) : (
                  <DropdownMenu.Root>
                    {/* The heading names the title button for the outline and adds no box */}
                    <h1 className={BASE.contents}>
                      <DropdownMenu.Trigger asChild>
                        <button
                          type="button"
                          className={WB_PARTS.title}
                          title={sessionTitle(session.title)}
                        >
                          <span className={WB_PARTS.titleText}>
                            {sessionTitle(session.title)}
                          </span>
                          <ChevronDown
                            size={14}
                            className={BASE.icon}
                            aria-hidden
                          />
                        </button>
                      </DropdownMenu.Trigger>
                    </h1>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        className={menuClass()}
                        align="start"
                        sideOffset={6}
                      >
                        {checkoutMenuAvailable && checkoutInSessionMenu && (
                          <DropdownMenu.Item
                            className="session-checkout-fallback"
                            onSelect={() => setMovingSession(session.id)}
                          >
                            {t('continue in worktree…')}
                          </DropdownMenu.Item>
                        )}
                        {SESSION_ACTIONS.map(([label, run]) => (
                          <DropdownMenu.Item key={label()} onSelect={run}>
                            {label()}
                          </DropdownMenu.Item>
                        ))}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                )}
                {!home &&
                  (!page && checkoutMenuAvailable ? (
                    <SessionCheckoutMenu
                      key={session.id}
                      sessionId={session.id}
                      project={workspaceLabel(workspace, snapshot.agents)}
                      branch={executionBranch}
                      path={executionPath}
                      onMove={() => setMovingSession(session.id)}
                      onTerminal={openCheckoutTerminal}
                    />
                  ) : (
                    <span
                      className={`${WB_PARTS.where} project-chip`}
                      // The whole name, cut short on the chip; a task's copy keeps its generated path hidden.
                      title={
                        workspaceLabel(workspace, snapshot.agents) +
                        (workspace.branch ? ` · ${workspace.branch}` : '') +
                        (taskWorkspaceIds(
                          snapshot.sessions,
                          snapshot.agents,
                        ).has(workspace.id)
                          ? ''
                          : `\n${workspace.path}`)
                      }
                    >
                      <Folder size={13} className={BASE.icon} aria-hidden />
                      <span>{workspaceLabel(workspace, snapshot.agents)}</span>
                      {workspace.branch && (
                        <>
                          <GitBranch
                            size={13}
                            className={BASE.icon}
                            aria-hidden
                          />
                          <span>{workspace.branch}</span>
                        </>
                      )}
                    </span>
                  ))}
              </div>
              <div className={WB_PARTS.headEnd}>
                {!page && !home && (
                  <PanelButtons
                    panel={panel}
                    open={inspectorOpen}
                    overviewShown={overviewShown}
                    onOverview={toggleOverview}
                    onPanel={(id) => onPanel(id)}
                    onClose={closeDrawer}
                    popped={poppedModes}
                  />
                )}
              </div>
            </header>
            <main
              ref={mainStack}
              className={WB_PARTS.main}
              inert={overlaid}
              onKeyDown={onContentKey}
            >
              {!settingsSection && <VersionRequirementBanner />}
              {!home && !page && movingSession === session.id && (
                <MoveCheckoutDialog
                  key={session.id}
                  sessionId={session.id}
                  workspaceId={workspace.id}
                  path={executionPath}
                  branch={executionBranch}
                  onClose={() => setMovingSession(undefined)}
                />
              )}
              {(() => {
                const hubConnection =
                  runtime.mode === 'live' &&
                  !settingsSection &&
                  page !== 'extensions' &&
                  page !== 'remote-bot'
                    ? findHubConnection(snapshot)
                    : undefined;
                return hubConnection?.loginRequired && !hubConnection.signIn ? (
                  <div
                    className={`${bannerClass({ tone: 'warn' })} hub-relogin-banner`}
                    role="region"
                    aria-label={t('Hub connection')}
                  >
                    <div className={BANNER_PARTS.in}>
                      <TriangleAlert
                        className={BANNER_PARTS.icon}
                        size={16}
                        aria-hidden="true"
                      />
                      <div className={BANNER_PARTS.body}>
                        <HubReloginForm
                          username={hubConnection.loginRequired.username}
                          address={hubConnection.url}
                        />
                      </div>
                    </div>
                  </div>
                ) : null;
              })()}
              {content}
            </main>
            <div className={WB_PARTS.drawer} onKeyDown={onContentKey}>
              <div ref={workCluster} className={SPLIT_PARTS.row} tabIndex={-1}>
                {overviewShown && (
                  <div
                    className={
                      narrow
                        ? `${WB_PARTS.overview} is-over`
                        : WB_PARTS.overview
                    }
                  >
                    <Overview
                      goal={goal}
                      onPanel={onPanel}
                      onSession={(id) =>
                        perform(() => selectSessionAndNavigate(id))
                      }
                      onStartPullRequest={startPullRequest}
                      onMemory={(scope) =>
                        navigate('/page/memory?scope=' + scope)
                      }
                      show={overviewCard}
                      onShown={() => setOverviewCard(undefined)}
                    />
                  </div>
                )}
                {drawerSplit && !narrow && (
                  <DrawerHandle
                    width={drawerNow}
                    min={MIN_DRAWER}
                    max={drawerRoom(groupWidth, false)}
                    onResize={resizeDrawer}
                  />
                )}
                <div className={WB_PARTS.mode} hidden={!inspectorVisible}>
                  <ModeChromeProvider
                    value={{
                      canBeWhole,
                      whole,
                      onWhole: () => setFullView((on) => !on),
                    }}
                  >
                    {inspector}
                  </ModeChromeProvider>
                </div>
              </div>
            </div>
          </div>
          <SettingsDialog
            section={settingsSection}
            onSelect={openSettingsSection}
            onClose={closeSettings}
            onDialog={onDialog}
          />
          <Modal
            open={sidebarOpen}
            onOpenChange={setSidebarOpen}
            title={t('navigation')}
          >
            <Sidebar
              dialog
              onSearch={() => {
                setSidebarOpen(false);
                setSearchOpen(true);
              }}
              onHide={() => setSidebarOpen(false)}
              onNavigate={() => setSidebarOpen(false)}
              onDialog={onDialog}
              renaming={dialog === 'rename'}
            />
          </Modal>
          <Modal
            open={searchOpen}
            onOpenChange={setSearchOpen}
            title={quickOpen ? t('quick open') : t('search')}
            onCloseAutoFocus={(event) => {
              const target = searchReturnFocus.current;
              if (restoreSearchFocus.current && target?.isConnected) {
                event.preventDefault();
                target.focus({ preventScroll: true });
              }
              restoreSearchFocus.current = false;
              searchReturnFocus.current = null;
            }}
          >
            <SearchInput
              autoFocus
              value={search}
              onChange={setSearch}
              label={t('global search')}
              inputProps={{
                onKeyDown: (event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    setSearchCursor((value) =>
                      Math.max(
                        0,
                        Math.min(
                          searchItems.length - 1,
                          value + (event.key === 'ArrowDown' ? 1 : -1),
                        ),
                      ),
                    );
                  } else if (
                    event.key === 'Enter' &&
                    searchItems[searchCursor]
                  ) {
                    event.preventDefault();
                    restoreSearchFocus.current = false;
                    searchItems[searchCursor]!.run();
                    setSearchOpen(false);
                    setSearch('');
                  }
                },
              }}
              placeholder={
                quickOpen
                  ? t('search workspace files')
                  : t('sessions, files, pages or past messages')
              }
            />
            <div className={`${listClass()} search-results`}>
              {search.trim() && searchItems.length === 0 ? (
                <EmptyState title={t('no results')} />
              ) : (
                searchItems.map((item, index) => (
                  <button
                    type="button"
                    key={item.id}
                    className={rowClass({ selected: index === searchCursor })}
                    onMouseEnter={() => setSearchCursor(index)}
                    onClick={() => {
                      restoreSearchFocus.current = false;
                      item.run();
                      setSearchOpen(false);
                      setSearch('');
                    }}
                  >
                    <span className={ROW_PARTS.lead}>
                      <Search size={14} />
                    </span>
                    <span className={ROW_PARTS.body}>
                      <span className={ROW_PARTS.title}>{item.label}</span>
                      <span className={ROW_PARTS.meta}>
                        <span>{item.detail}</span>
                      </span>
                    </span>
                    <span className={ROW_PARTS.side}>
                      <ArrowUpRight size={12} />
                    </span>
                  </button>
                ))
              )}
            </div>
          </Modal>
          <DialogHost
            dialog={dialog}
            selection={dialogSelection}
            onClose={() => setDialog(null)}
            onSession={onSession}
          />
          <InteractionDialog
            item={
              interaction
                ? (snapshot.interactions.find(
                    (item) => item.id === interaction.id,
                  ) ?? null)
                : null
            }
            onClose={() => {
              setInteraction(null);
              if (narrow) setInspectorOpen(false);
            }}
          />
          {notice && (
            <div
              className={`${toastClass()} toast`}
              data-tone="neutral"
              role="status"
            >
              <div className={TOAST_PARTS.body}>
                <p className={TOAST_PARTS.text}>{notice}</p>
              </div>
              {noticeAction && (
                <button
                  type="button"
                  className={TOAST_PARTS.action}
                  onClick={noticeAction.run}
                >
                  {noticeAction.label}
                </button>
              )}
            </div>
          )}
        </div>
      </SourceNavigation>
    </Tooltip.Provider>
  );
  return (
    <CommandTerminalNavigation
      onOpen={runtime.mode === 'live' ? openCommandTerminal : undefined}
      onOpenUserShell={
        runtime.mode === 'live' ? openUserShellTerminal : undefined
      }
    >
      {surface}
    </CommandTerminalNavigation>
  );
}

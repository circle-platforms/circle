import { btnClass } from 'circle-design/components/button';
import { popoverClass } from 'circle-design/components/popover';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { drawerFrameClass } from 'circle-design/components/drawer';
import {
  findBarClass,
  SEARCH_PARTS,
} from 'circle-design/components/search-field';
import { TERM_PARTS } from 'circle-design/components/terminal';
import { FIELD_PARTS, controlClass } from 'circle-design/components/text-field';
import { menuClass, MENU_PARTS } from 'circle-design/components/dropdown-menu';
import { useTerminalScreenReader } from '../terminal-accessibility';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { DropdownMenu, Popover } from 'radix-ui';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Ellipsis,
  Plus,
  Square,
  SquareTerminal,
  X,
  Unplug,
} from 'lucide-react';
import stripAnsi from 'strip-ansi';
import type {
  TerminalEvent,
  TerminalReplay,
  TerminalSnapshot,
} from '../../../desktop/src/workspace/terminal';
import { terminalTheme } from '../model/terminal-theme';
import { t, useLocale } from '../i18n';
import { copyText } from '../host';
import {
  acceptTerminalEvent,
  mergeTerminalSnapshot,
  readTerminalOutput,
  terminalInputChunks,
} from '../model/terminal-stream';
import {
  subscribeWorkspace,
  workspaceCall,
  connectWorkspaceStreams,
} from '../model/workspace-client';
import type { CommandTerminalCapabilities } from '../command-terminal-target';
import {
  commandTerminalRequest,
  type CommandTerminalView,
  type TerminalRequest,
} from '../model/command-terminal-client';
import type { TerminalSelectionCapture } from '../model/terminal-context';
import {
  Button,
  IconButton,
  ConfirmMain,
  Modal,
  PaneEmpty,
  FIELD,
  TechDetails,
  TECH_PRE,
} from './common';
import type {
  LocalTerminalRow,
  TerminalSessionRow,
} from '../../../desktop/src/contracts';
import {
  terminalTabName,
  terminalTabNumbers,
} from '../../../desktop/src/terminal-tabs';
import { presentHostError, quietWhenTerminalExited } from '../model/host-error';
import {
  claimTerminalKeyboard,
  holdKeyboardForNewTerminal,
  terminalKeyboardClaimed,
  type NewTerminalKeyboard,
} from '../model/terminal-keyboard';
import {
  claimedKeystrokes,
  encodePaste,
  inputBytes,
  shellGone,
  STALLED,
  terminalInputQueue,
  type TerminalInputItem,
  type TerminalInputRecord,
} from '../model/terminal-input';
import { TerminalTabs, type TerminalTab } from './TerminalTabs';
import {
  DeviceNotices,
  DeviceSurface,
  deviceStateWord,
  useDeviceTerminals,
} from '../features/TerminalDevice';
import { TerminalConnect } from '../features/TerminalConnect';
import { ModeButtons } from '../features/mode-chrome';
import { useRuntime } from '../app/context';
import { currentSession } from '../model/state';
import '@xterm/xterm/css/xterm.css';
import '../styles/terminal.css';
// An argument is typed exactly, spaces and quotes kept: the design library's code field.
const ARGUMENT_FIELD = controlClass({ code: true });

// A terminal action may already have handed input to xterm or its form before menu exit.
function keepTerminalActionFocus(event: Event): void {
  if (
    terminalKeyboardClaimed() ||
    document.activeElement?.closest(
      '.native-terminal-surface, .device-screen, [role="dialog"]:not([data-state="closed"])',
    )
  )
    event.preventDefault();
}

/** A shell being made for the person, and the keyboard it holds until it is on screen. */
type Made = {
  session: string;
  /** Its id, once its reply or its own tab has named it. */
  id: string;
  /** The conversation's terminals when it was asked for: a new one there is this one. */
  known: Set<string>;
  keyboard: NewTerminalKeyboard;
  /** Since when an open dialog has kept it from landing. */
  waitingSince?: number;
  /** The person clicked its tab or screen: a click keeps the keyboard for a moment. */
  clicked?: boolean;
};

/** The longest an open dialog may keep a shell being made from taking the keyboard. */
const LAND_WAIT_MS = 1000;

/**
 * A modal dialog that is open and shown, whose focus trap would take the keyboard back.
 * Not one that is hidden (a certificate choice in a hidden drawer), closing, or a
 * popover or menu that traps nothing.
 */
function modalDialogOpen(): boolean {
  return [
    ...document.querySelectorAll<HTMLElement>(
      '[role="dialog"], [role="alertdialog"]',
    ),
  ].some(
    (dialog) =>
      dialog.getAttribute('data-state') !== 'closed' &&
      !dialog.closest('[data-radix-popper-content-wrapper]') &&
      (dialog.getAttribute('aria-modal') === 'true' ||
        dialog.getAttribute('data-state') === 'open') &&
      dialog.checkVisibility(),
  );
}

type Controls = {
  search: (
    text: string,
    previous: boolean,
    isCurrent: () => boolean,
  ) => Promise<boolean | undefined>;
  focus: () => void;
  deliver: (text: string) => void;
  /** Keys or a paste for this terminal's shell, after anything it already took. */
  input: (item: TerminalInputItem) => void;
  selection: () => string;
  captureSelection: () => TerminalSelectionCapture | undefined;
};

type TerminalTiming = {
  terminalId: string;
  phase:
    | 'replay-request'
    | 'replay-response'
    | 'write-enqueued'
    | 'write-parsed'
    | 'write-frame'
    | 'view-active'
    | 'view-inactive';
  at: number;
  eventSequence?: number;
  cursor?: number;
  afterSequence?: number;
  viewInstanceId?: string;
  visibilityEpoch?: number;
};
type TimingVisibility = { active: boolean; epoch: number; instanceId?: string };

/** Explicit test instrumentation: metadata only, with no work when no sink is installed. */
function recordTerminalTiming(
  terminalId: string,
  phase: TerminalTiming['phase'],
  visibility: TimingVisibility,
  eventSequence?: number,
  cursor?: number,
  afterSequence?: number,
): boolean {
  const sink = (
    window as Window & {
      __circleNativeTerminalTiming?: (record: TerminalTiming) => void;
    }
  ).__circleNativeTerminalTiming;
  if (typeof sink !== 'function') return false;
  try {
    visibility.instanceId ??= crypto.randomUUID();
    sink({
      terminalId,
      phase,
      at: Date.now(),
      eventSequence,
      cursor,
      afterSequence,
      viewInstanceId: visibility.instanceId,
      visibilityEpoch: visibility.epoch,
    });
  } catch {
    // An optional test observer must never affect terminal input or output.
  }
  return true;
}

/**
 * Explicit test instrumentation for what the person types: how many bytes reached each
 * step and why any did not, never the text. No work when no sink is installed.
 */
function recordTerminalInput(record: TerminalInputRecord): void {
  const sink = (
    window as Window & {
      __circleNativeTerminalInput?: (
        record: TerminalInputRecord & { at: number },
      ) => void;
    }
  ).__circleNativeTerminalInput;
  if (typeof sink !== 'function') return;
  try {
    sink({ ...record, at: Date.now() });
  } catch {
    // An optional test observer must never affect terminal input.
  }
}

function status(snapshot: TerminalSnapshot): string {
  if (snapshot.managedCommand) {
    const root = snapshot.managedCommand.completion.rootExit;
    if (root)
      return root.signal
        ? t('ended by signal {signal}', { signal: root.signal })
        : t('exited (code {code})', { code: root.exitCode });
    if (!['running', 'stopping'].includes(snapshot.status))
      return t('terminal closed');
  }

  if (snapshot.kind === 'service') {
    if (snapshot.serviceState === 'starting') return t('service starting');
    if (snapshot.serviceState === 'ready') return t('service ready');
    if (snapshot.serviceState === 'running') return t('service running');
    if (snapshot.serviceState === 'stopped') return t('stopped');
    if (snapshot.serviceState === 'failed' && snapshot.status === 'running')
      return t('readiness failed');
  }
  switch (snapshot.status) {
    case 'running':
      return t('running');
    case 'stopping':
      return t('stopping');
    case 'exited':
      return snapshot.signal
        ? t('ended by signal {signal}', { signal: snapshot.signal })
        : t('exited (code {code})', { code: snapshot.exitCode ?? 0 });
    case 'failed':
      return t('failed');
    case 'interrupted':
      return t('interrupted');
  }
}

/**
 * A terminal tool the conversation is running or asking about, by the shell's id.
 * The tab's own state is what the runtime says; this covers the moment a tool is
 * already on screen and that state has not arrived.
 */
function toolActivity(
  messages: {
    tool?: { name: string; status: string; input: Record<string, unknown> };
  }[],
): Map<string, 'run' | 'wait'> {
  const activity = new Map<string, 'run' | 'wait'>();
  for (const message of messages) {
    const tool = message.tool;
    if (!tool?.name.startsWith('terminal_')) continue;
    if (tool.status !== 'running' && tool.status !== 'waiting') continue;
    const named = [tool.input.session, tool.input.terminal].find(
      (value): value is string =>
        typeof value === 'string' && value.startsWith('local:'),
    );
    if (!named) continue;
    const id = named.slice('local:'.length);
    if (activity.get(id) === 'wait') continue;
    activity.set(id, tool.status === 'waiting' ? 'wait' : 'run');
  }
  return activity;
}

/**
 * The shell's row as the window shows it. The runtime's row wins when you hold the
 * shell; a terminal tool the conversation is already running or asking about fills in
 * until that row arrives, so the dot and the ring are not late.
 */
function circleRow(
  id: string,
  known: Map<string, LocalTerminalRow>,
  activity: Map<string, 'run' | 'wait'>,
  numbers: Map<string, number>,
): LocalTerminalRow | undefined {
  const circle = known.get(id);
  if (circle?.held || circle?.state === 'held') return circle;
  const doing = activity.get(id);
  const state =
    circle?.state === 'waiting' || doing === 'wait'
      ? 'waiting'
      : circle?.state === 'operating' || doing === 'run'
        ? 'operating'
        : circle?.state;
  if (!state) return undefined;
  if (circle) return state === circle.state ? circle : { ...circle, state };
  return {
    id: `local:${id}`,
    terminal: id,
    ordinal: numbers.get(id) ?? 0,
    state,
    allowed: false,
  };
}

/** The exit reason adds nothing when it only restates the status line. */
function extraExitReason(snapshot: TerminalSnapshot) {
  const reason = snapshot.exitReason;
  if (!reason || snapshot.managedCommand) return '';
  const code = snapshot.exitCode ?? 0;
  const same = [
    status(snapshot),
    `exit ${code}`,
    snapshot.signal ? `signal ${snapshot.signal}` : '',
    snapshot.signal ?? '',
  ];
  return same.includes(reason) ? '' : reason;
}

/** The folder a terminal runs in, by name; the full path is in its tooltip. */
function folderName(path: string) {
  const trimmed = path.replace(/[\\/]+$/, '');
  return trimmed.split(/[\\/]/).at(-1) || path;
}

/** Process ids are for developers: they stay in the status tooltip. */
function processDetails(snapshot: TerminalSnapshot) {
  const ids = snapshot.managedCommand
    ? [
        snapshot.managedCommand.commandPid !== undefined
          ? t('command pid {pid}', {
              pid: snapshot.managedCommand.commandPid,
            })
          : '',
        snapshot.pid !== undefined
          ? t('pty pid {pid}', { pid: snapshot.pid })
          : '',
      ]
    : [
        snapshot.pid !== undefined
          ? t('process pid {pid}', { pid: snapshot.pid })
          : '',
      ];
  return [snapshot.cwd, ids.filter(Boolean).join(' · ')]
    .filter(Boolean)
    .join('\n');
}

/** What the tab in front can be told to do stands in the drawer bar: the library's extra-small buttons. */
const BAR_BUTTON = btnClass({ size: 'xs' });
const DISMISSED_KEY = 'circle.workbench.terminal-closed';
/** The tabs you closed: a shell that ended stays listed by the service, but not in the row. */
function readDismissed(): Set<string> {
  try {
    const saved: unknown = JSON.parse(
      localStorage.getItem(DISMISSED_KEY) ?? '[]',
    );
    return new Set(
      Array.isArray(saved) ? saved.filter((id) => typeof id === 'string') : [],
    );
  } catch {
    return new Set();
  }
}
function rememberDismissed(ids: Set<string>) {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify([...ids].slice(-200)));
  } catch {
    // The row only forgets them in the next window then.
  }
}

/** Keep mounted while the Inspector is hidden. Its PTYs and reading position persist. */
export function NativeTerminal({
  sessionId: parentSessionId,
  requestedTerminal,
  commandTerminal,
  onExitCommandTerminal,
  active = true,
  embedded = false,
  onAddToDraft,
}: {
  sessionId: string;
  requestedTerminal?: string;
  commandTerminal?: CommandTerminalView;
  onExitCommandTerminal?: () => void;
  active?: boolean;
  embedded?: boolean;
  onAddToDraft?: (capture: TerminalSelectionCapture) => Promise<void>;
}) {
  useLocale();
  const sessionId =
    commandTerminal?.resolved.target.executionSessionId ?? parentSessionId;
  const commandKey = commandTerminal
    ? JSON.stringify([
        commandTerminal.viewSessionId,
        commandTerminal.requestId,
        commandTerminal.resolved.target,
      ])
    : '';
  const [commandCapabilities, setCommandCapabilities] = useState<{
    key: string;
    value: CommandTerminalCapabilities;
  }>();
  const capabilities =
    commandCapabilities?.key === commandKey
      ? commandCapabilities.value
      : commandTerminal?.resolved.capabilities;
  const terminalRequest: TerminalRequest = useMemo(
    () =>
      commandTerminal
        ? commandTerminalRequest(
            commandTerminal.viewSessionId,
            commandTerminal.resolved.target,
            (value) =>
              setCommandCapabilities((previous) =>
                previous?.key === commandKey &&
                previous.value.input === value.input &&
                previous.value.stop === value.stop &&
                previous.value.addToDraft === value.addToDraft
                  ? previous
                  : { key: commandKey, value },
              ),
          )
        : <T,>(method: string, params: Record<string, unknown> = {}) =>
            workspaceCall<T>(sessionId, 'terminal', method, params),
    [commandKey, sessionId],
  );
  useEffect(() => {
    if (!commandTerminal) return;
    return connectWorkspaceStreams(
      commandTerminal.resolved.workspaceId,
      sessionId,
    );
  }, [commandKey, sessionId]);
  const [terminals, setTerminals] = useState<TerminalSnapshot[]>([]);
  const terminalsNow = useRef(terminals);
  terminalsNow.current = terminals;
  const [selectedBySession, setSelected] = useState<Record<string, string>>({});
  const [operations, setOperations] = useState<
    Record<string, { busy?: boolean; error?: string }>
  >({});
  const busy = operations[sessionId]?.busy ?? false;
  const error = operations[sessionId]?.error ?? '';
  const disconnected =
    error.includes('native workspace services are not connected') ||
    error.includes('runtime not enabled');
  const [opened, setOpened] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const focusSearch = useRef(false);
  const searchRequest = useRef(0);
  const currentSearch = useRef({ sessionId, query, selectedId: '' });
  const [reload, setReload] = useState(0);
  const [serviceOpen, setServiceOpen] = useState(false);
  const [serviceName, setServiceName] = useState('');
  const [serviceFile, setServiceFile] = useState('npm');
  const [serviceArgs, setServiceArgs] = useState(['run', 'dev']);
  const [serviceCwd, setServiceCwd] = useState('.');
  const [servicePort, setServicePort] = useState('');
  const [servicePattern, setServicePattern] = useState('');
  const controls = useRef(new Map<string, Controls>());
  const [hasSelection, setHasSelection] = useState<Record<string, boolean>>({});
  const focusTarget = useRef<string | null>(null);
  // Each shell being made for the person, with the keyboard it holds: its own, so a
  // reply ends or lands only the hold of the request it answers.
  const making = useRef(new Set<Made>());
  // Keys typed for a terminal that did not reach it, said once in the panel.
  const [inputNotice, setInputNotice] = useState<Record<string, string>>({});
  // What is current now, for a reply or a screen that arrives after this render.
  const activeNow = useRef(active);
  activeNow.current = active;
  const sessionNow = useRef(sessionId);
  sessionNow.current = sessionId;
  const inFrontNow = useRef<string | undefined>(undefined);
  const searchInput = useRef<HTMLInputElement>(null);
  const selectedId = selectedBySession[sessionId];
  const { snapshot: appSnapshot, notify } = useRuntime();
  const executionWorkspaceId = appSnapshot.sessions.find(
    (session) => session.id === sessionId,
  )?.executionWorkspaceId;
  const workspaceId =
    commandTerminal?.resolved.workspaceId ?? executionWorkspaceId;
  const [dismissed, setDismissed] = useState(readDismissed);
  // The row's order as the person dragged it, per conversation, where no main process
  // keeps it (a page without the desktop application). A tab keeps its number wherever
  // it is dragged.
  const [localOrder, setLocalOrder] = useState<Record<string, string[]>>({});
  const [deviceChosenBySession, setDeviceChosenBySession] = useState<
    Record<string, string>
  >({});
  const [renameFor, setRenameFor] = useState<string | null>(null);
  // A device console waits to be closed on purpose: the wire goes to another machine.
  const [closingDevice, setClosingDevice] = useState<TerminalSessionRow | null>(
    null,
  );
  const [renameValue, setRenameValue] = useState('');
  // A command's tab is named by its command: the terminal knows it when Circle wrote it
  // with variables, and the job always does.
  const jobTitles = new Map(
    appSnapshot.jobs.flatMap((job) =>
      job.kind === 'command' && job.terminal
        ? [[job.terminal.id, job.title] as const]
        : [],
    ),
  );
  // Every command Circle runs has a terminal and no tab: a background one has its row in
  // the background jobs, and either is seen from its tool row, in the view of one command.
  const visible = terminals.filter(
    (item) =>
      item.sessionId === sessionId &&
      !item.hidden &&
      !dismissed.has(item.id) &&
      (!item.managedCommand || !!commandTerminal) &&
      (!commandTerminal ||
        (item.id === commandTerminal.resolved.target.terminal.id &&
          item.epoch === commandTerminal.resolved.target.terminal.epoch)),
  );
  const selected =
    visible.find((item) => item.id === selectedId) ?? visible.at(-1);
  const displayedCommand =
    selected?.managedCommand?.displayCommand ??
    (selected?.command
      ? [
          selected.command.file,
          ...(selected.command.args ?? []).map((arg) =>
            /\s/.test(arg) ? JSON.stringify(arg) : arg,
          ),
        ].join(' ')
      : undefined);
  currentSearch.current = { sessionId, query, selectedId: selected?.id ?? '' };

  useEffect(() => {
    searchRequest.current++;
    setFound(true);
    return () => {
      searchRequest.current++;
    };
  }, [sessionId, selected?.id]);

  const adopt = useCallback((snapshot: TerminalSnapshot) => {
    setTerminals((current) => {
      const merged = mergeTerminalSnapshot(current, snapshot);
      // A restart replaces its terminal's tab, in this window and any other: the old
      // one leaves the row as soon as the new one is here, not after it has stopped.
      const before = snapshot.restartOf;
      return before
        ? merged.map((item) =>
            item.id === before && !item.hidden
              ? { ...item, hidden: true }
              : item,
          )
        : merged;
    });
  }, []);

  useEffect(() => {
    let cancelled = false;
    setServiceOpen(false);
    setOperations((previous) => ({
      ...previous,
      [sessionId]: { ...previous[sessionId], error: '' },
    }));
    if (!sessionId) return;
    void terminalRequest<TerminalSnapshot[]>('list')
      .then((items) => {
        if (cancelled) return;
        if (commandTerminal) {
          const target = commandTerminal.resolved.target;
          if (
            items.length !== 1 ||
            items[0].id !== target.terminal.id ||
            items[0].epoch !== target.terminal.epoch ||
            items[0].sessionId !== target.executionSessionId
          )
            throw Error(t('command terminal source changed; open it again'));
          focusTarget.current = target.terminal.id;
        }
        setTerminals((previous) => [
          ...previous.filter((item) => item.sessionId !== sessionId),
          ...items,
        ]);
        setSelected((previous) => ({
          ...previous,
          [sessionId]:
            items.find((item) => item.id === previous[sessionId])?.id ??
            items.at(-1)?.id ??
            '',
        }));
      })
      .catch((reason: unknown) => {
        if (!cancelled)
          setOperations((previous) => ({
            ...previous,
            [sessionId]: {
              ...previous[sessionId],
              error: String(reason instanceof Error ? reason.message : reason),
            },
          }));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, reload, terminalRequest, workspaceId]);

  useEffect(
    () =>
      subscribeWorkspace((event) => {
        if (
          event.service !== 'terminal' ||
          (event.sessionId === sessionId &&
            workspaceId &&
            event.workspaceId !== workspaceId)
        )
          return;
        if (
          commandTerminal &&
          (event.sessionId !== sessionId ||
            event.resourceId !== commandTerminal.resolved.target.terminal.id)
        )
          return;
        const update = event.data as unknown as TerminalEvent;
        if (update.snapshot) adopt(update.snapshot);
      }),
    [adopt, commandKey, sessionId, workspaceId],
  );

  // Stopping waits for the shell's console to close, which takes seconds on
  // Windows; only the terminal being stopped waits, not the rest of the panel.
  const [stopping, setStopping] = useState<string[]>([]);
  const stopTerminal = async (id: string) => {
    if (stopping.includes(id)) return;
    const target = sessionId;
    setStopping((previous) => [...previous, id]);
    try {
      adopt(await terminalRequest<TerminalSnapshot>('close', { id }));
    } catch (reason) {
      setOperations((previous) => ({
        ...previous,
        [target]: {
          ...previous[target],
          error: reason instanceof Error ? reason.message : String(reason),
        },
      }));
    } finally {
      setStopping((previous) => previous.filter((item) => item !== id));
    }
  };
  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    const target = sessionId;
    setOperations((previous) => ({ ...previous, [target]: { busy: true } }));
    try {
      await action();
    } catch (reason) {
      setOperations((previous) => ({
        ...previous,
        [target]: {
          ...previous[target],
          error: reason instanceof Error ? reason.message : String(reason),
        },
      }));
    } finally {
      setOperations((previous) => ({
        ...previous,
        [target]: { ...previous[target], busy: false },
      }));
    }
  };

  // A shell made or restarted for the person comes to the front when its reply arrives.
  // Its tab is in the row before that, from the main process's event, and the person may
  // pick a tab meanwhile, even the one already in front: the tab they picked stays there.
  const picked = useRef<
    Record<string, { count: number; key: string; byKeyboard?: boolean }>
  >({});
  const pickCount = (session: string) => picked.current[session]?.count ?? 0;
  const bringToFront = (
    session: string,
    id: string,
    pickedBefore: number,
    replaced = '',
    made?: Made,
  ) => {
    if (made) made.id = id;
    const last = picked.current[session];
    // Picking the tab a restart replaces is a wish for that shell, which is now this one,
    // and so is clicking the new shell's own tab before its reply. Another pick keeps the
    // keyboard where the person put it, and so does reaching this tab with the arrows:
    // the keyboard stays on the tab row.
    if (
      last &&
      last.count !== pickedBefore &&
      last.key !== replaced &&
      (last.key !== `local:${id}` || last.byKeyboard)
    ) {
      made?.keyboard.end('another tab');
      return;
    }
    // Shown in another conversation now, or not shown: the shell still comes to the
    // front of its own conversation, but what is typed now is not for it.
    if (made && session !== sessionNow.current)
      made.keyboard.end('another conversation');
    if (made && !activeNow.current) made.keyboard.end('panel hidden');
    focusTarget.current = id;
    setDeviceChosenBySession((previous) =>
      previous[session] ? { ...previous, [session]: '' } : previous,
    );
    setSelected((previous) => ({ ...previous, [session]: id }));
    // Its screen may be in front already, drawn from the creation event before this
    // reply: nothing else changes then that would hand it the keyboard.
    takeKeyboard(id);
  };
  // Held keys that will not reach the terminal they were typed for: recorded and said,
  // never written later.
  const dropHeld = (made: Made, items: TerminalInputItem[], why: string) => {
    making.current.delete(made);
    if (!items.length) return;
    recordTerminalInput({
      terminal: made.id,
      phase: 'dropped',
      bytes: items.reduce((total, item) => total + inputBytes(item), 0),
      reason: why,
    });
    setInputNotice((previous) => ({
      ...previous,
      [made.session]: t('what you typed for the new terminal was not sent'),
    }));
  };
  const endHolds = (why: string) => {
    for (const made of [...making.current]) made.keyboard.end(why);
  };
  /** The shell being made that this terminal of the conversation in view may be. */
  const makingOf = (id: string) =>
    [...making.current].find(
      (made) =>
        made.keyboard.live &&
        made.session === sessionNow.current &&
        (made.id ? made.id === id : !made.known.has(id)),
    );
  // A shell being made holds the keyboard from the moment it is asked for. Its menu
  // closes at once, and would otherwise hand the keyboard back to its + button.
  const makeTerminal = async (
    make: (made: Made) => Promise<void>,
    where: { keep?: Element | null; take?: Element | null } = {},
  ) => {
    const session = sessionId;
    setInputNotice((previous) =>
      previous[session] ? { ...previous, [session]: '' } : previous,
    );
    const made: Made = {
      session,
      id: '',
      known: new Set(
        terminalsNow.current
          .filter((item) => item.sessionId === session)
          .map((item) => item.id),
      ),
      keyboard: undefined as unknown as NewTerminalKeyboard,
    };
    made.keyboard = holdKeyboardForNewTerminal({
      ...where,
      onEnd: (items, why) => dropHeld(made, items, why),
    });
    making.current.add(made);
    try {
      await make(made);
    } catch (reason) {
      made.keyboard.end('the terminal could not be made');
      throw reason;
    }
  };

  // The request and the terminal's creation event travel separately. Select
  // the requested tab once it belongs to this view, then leave later picks alone.
  const requestedTabVisible = visible.some(
    (item) => item.id === requestedTerminal,
  );
  const appliedRequest = useRef<string>(undefined);
  useEffect(() => {
    if (!requestedTerminal || !requestedTabVisible || commandKey) return;
    if (appliedRequest.current === requestedTerminal) return;
    appliedRequest.current = requestedTerminal;
    bringToFront(sessionId, requestedTerminal, pickCount(sessionId));
  }, [requestedTerminal, requestedTabVisible, sessionId, commandKey]);

  const create = () =>
    run(() =>
      makeTerminal(async (made) => {
        const capturedSession = sessionId;
        const pickedBefore = pickCount(capturedSession);
        // A tab closed in the row still holds its number until hide lands. Wait
        // for that, so the shell created next takes the lowest number now free.
        const closing = terminals.filter(
          (item) =>
            item.sessionId === capturedSession &&
            dismissed.has(item.id) &&
            !item.hidden,
        );
        await Promise.all(
          closing.map((item) =>
            terminalRequest<TerminalSnapshot>('hide', { id: item.id })
              .then(adopt)
              .catch(() => undefined),
          ),
        );
        const snapshot = await workspaceCall<TerminalSnapshot>(
          capturedSession,
          'terminal',
          'create',
        );
        adopt(snapshot);
        bringToFront(capturedSession, snapshot.id, pickedBefore, '', made);
      }),
    );

  const createService = () =>
    run(() =>
      makeTerminal(
        async (made) => {
          const capturedSession = sessionId;
          const pickedBefore = pickCount(capturedSession);
          const readiness =
            servicePort || servicePattern
              ? {
                  ...(servicePort ? { port: Number(servicePort) } : {}),
                  ...(servicePattern ? { pattern: servicePattern } : {}),
                }
              : undefined;
          const snapshot = await workspaceCall<TerminalSnapshot>(
            capturedSession,
            'terminal',
            'create',
            {
              label:
                serviceName.trim() ||
                [serviceFile, ...serviceArgs].join(' ').slice(0, 200),
              cwd: serviceCwd || '.',
              command: { file: serviceFile, args: serviceArgs },
              ...(readiness ? { readiness } : {}),
            },
          );
          adopt(snapshot);
          // The form goes first: its focus trap would take the keyboard back.
          setServiceOpen(false);
          bringToFront(capturedSession, snapshot.id, pickedBefore, '', made);
        },
        // Its form keeps the keyboard until it closes; moving within it is no end.
        { keep: document.activeElement?.closest('[role="dialog"]') },
      ),
    );

  const restart = () =>
    run(async () => {
      if (!selected) return;
      const previousId = selected.id;
      // The screen it replaces no longer takes input; keys typed there are the new one's.
      const old = document.getElementById(`terminal-${previousId}`);
      await makeTerminal(
        async (made) => {
          const capturedSession = sessionId;
          const pickedBefore = pickCount(capturedSession);
          const snapshot = await terminalRequest<TerminalSnapshot>('restart', {
            id: previousId,
          });
          setTerminals((current) =>
            mergeTerminalSnapshot(
              current.map((item) =>
                item.id === previousId ? { ...item, hidden: true } : item,
              ),
              snapshot,
            ),
          );
          bringToFront(
            capturedSession,
            snapshot.id,
            pickedBefore,
            `local:${previousId}`,
            made,
          );
        },
        { keep: old, take: old },
      );
    });

  const copyAll = () =>
    run(async () => {
      if (!selected) return;
      const captured = selected;
      const output = await readTerminalOutput(captured.id, (afterSequence) =>
        terminalRequest<TerminalReplay>('replay', {
          id: captured.id,
          afterSequence,
          limit: 512,
        }),
      );
      await copyText(stripAnsi(output));
      notify(t('complete terminal output copied'));
    });

  const addToDraft = () => {
    // Capture synchronously before a toolbar click or later output changes the
    // current selection. The draft callback binds this exact originating session.
    const capture =
      selected && controls.current.get(selected.id)?.captureSelection();
    void run(async () => {
      if (!capture || !onAddToDraft)
        throw Error(t('select terminal output first'));
      await onAddToDraft(capture);
      notify(t('terminal selection added to draft'));
    });
  };

  const find = async (previous: boolean) => {
    if (!selected || !query) return;
    const target = { sessionId, query, selectedId: selected.id };
    const request = ++searchRequest.current;
    const current = () =>
      request === searchRequest.current &&
      currentSearch.current.sessionId === target.sessionId &&
      currentSearch.current.selectedId === target.selectedId &&
      currentSearch.current.query === target.query;
    setFound(true);
    try {
      const result = await controls.current
        .get(selected.id)
        ?.search(query, previous, current);
      if (current() && result !== undefined) setFound(result);
    } catch (reason) {
      if (current())
        setOperations((previous) => ({
          ...previous,
          [target.sessionId]: {
            ...previous[target.sessionId],
            error: reason instanceof Error ? reason.message : String(reason),
          },
        }));
    }
  };

  const openSearchRef = useRef(() => {});
  const wantsFind = useRef(false);
  const openSearch = () => {
    if (searchInput.current) {
      searchInput.current.focus();
      searchInput.current.select();
      return;
    }
    focusSearch.current = true;
    setSearchOpen(true);
  };
  openSearchRef.current = openSearch;
  const closeSearch = () => {
    searchRequest.current++;
    setSearchOpen(false);
    setQuery('');
    setFound(true);
    if (selected) controls.current.get(selected.id)?.focus();
  };

  // Devices, tabs and what the selected tab can be told to do.
  const devices = useDeviceTerminals(sessionId);
  const workspaceFolder = (() => {
    const owner =
      appSnapshot.sessions.find((item) => item.id === sessionId) ??
      currentSession(appSnapshot);
    const path = appSnapshot.workspaces.find(
      (item) => item.id === owner.workspaceId,
    )?.path;
    return path ? folderName(path) : '';
  })();
  const deviceRows = commandTerminal ? [] : devices.rows;
  const deviceChosen = deviceChosenBySession[sessionId] ?? '';
  const setDeviceChosen = (id: string) =>
    setDeviceChosenBySession((previous) =>
      (previous[sessionId] ?? '') === id
        ? previous
        : { ...previous, [sessionId]: id },
    );
  // Cutting a console's wire and dropping its tab: what the dialog confirms and a
  // bulk close both do.
  const disconnectDevice = (row: TerminalSessionRow) => {
    if (deviceChosen === row.id) setDeviceChosen('');
    void devices
      .disconnect(row)
      .catch((error) =>
        notify(error instanceof Error ? error.message : String(error)),
      );
  };

  const [deviceRefresh, setDeviceRefresh] = useState(0);
  const [connectOpen, setConnectOpen] = useState(false);
  const wantsConnect = useRef(false);
  // With no shell in front, the first console is: the row never shows a blank screen.
  const deviceSelected =
    deviceRows.find((row) => row.id === deviceChosen) ??
    (selected ? undefined : deviceRows[0]);
  // The shell or command in front: none while a device console is.
  const inFront = deviceSelected ? undefined : selected;
  inFrontNow.current = inFront?.id;
  // The shell made or picked for the keyboard takes it once its screen is in front:
  // after the reply, its screen's registration and its tab coming to the front,
  // whichever is last. A shell being made gets the keys typed for it first.
  const takeKeyboard = (id: string) => {
    if (
      !activeNow.current ||
      focusTarget.current !== id ||
      inFrontNow.current !== id
    )
      return;
    const surface = controls.current.get(id);
    if (!surface) return;
    const made = [...making.current].find(
      (item) => item.id === id && item.keyboard.live,
    );
    if (made) {
      // An open modal dialog (the form it was made from, closing) would take the keyboard
      // back: land once it has gone, but wait no longer than LAND_WAIT_MS, then drop.
      if (modalDialogOpen()) {
        made.waitingSince ??= performance.now();
        if (performance.now() - made.waitingSince > LAND_WAIT_MS)
          made.keyboard.end('a dialog kept the keyboard');
        else
          requestAnimationFrame(() => {
            if (made.keyboard.live) takeKeyboard(id);
          });
        return;
      }
      making.current.delete(made);
      made.keyboard.land(surface.focus, surface.input);
      if (made.clicked)
        claimTerminalKeyboard(surface.focus, (text) => surface.deliver(text));
    } else surface.focus();
    if (document.activeElement?.closest(`#terminal-${id}`)) {
      focusTarget.current = null;
    }
  };
  useEffect(() => {
    if (!inFront?.id) return;
    const id = inFront.id;
    setOpened((previous) =>
      [...previous.filter((item) => item !== id), id].slice(-8),
    );
    takeKeyboard(id);
  }, [inFront?.id, active, requestedTerminal]);
  // A panel hidden, or showing another conversation, before a shell being made is on
  // screen: its keys will not reach it promptly, and are dropped rather than written
  // when the panel is shown again.
  useEffect(() => {
    if (!active) endHolds('panel hidden');
  }, [active]);
  useEffect(() => {
    for (const made of [...making.current])
      if (made.session !== sessionId) made.keyboard.end('another conversation');
  }, [sessionId]);
  // A shell still being made when the panel goes lets the keyboard go with it. Its
  // reply, arriving later, finds no hold to land.
  useEffect(() => () => endHolds('panel closed'), []);
  const selectedKey = deviceSelected
    ? `dev:${deviceSelected.id}`
    : selected
      ? `local:${selected.id}`
      : '';
  const selectDevice = (id: string) => {
    focusTarget.current = null;
    // A console comes to the front after a shell being made was named by its reply or
    // its tab: that shell will not reach the front now, so its hold ends. (Before the
    // reply, the reply still brings the shell to the front over the console.)
    for (const made of [...making.current])
      if (made.session === sessionId && made.id)
        made.keyboard.end('device console');
    setDeviceChosen(id);
  };
  // The person reaches the shell being made before its reply, by its tab or its screen:
  // what was typed for it goes there first, then the keyboard. It is a click like any
  // other, so the keyboard is then kept from a render that gives it to the message box.
  const reachMade = (id: string) => {
    const made = makingOf(id);
    if (!made) return false;
    made.id = id;
    made.clicked = true;
    focusTarget.current = id;
    setDeviceChosen('');
    setSelected((previous) => ({ ...previous, [sessionId]: id }));
    takeKeyboard(id);
    return true;
  };
  const selectTab = (key: string, fromKeyboard = false) => {
    picked.current[sessionId] = {
      count: pickCount(sessionId) + 1,
      key,
      byKeyboard: fromKeyboard,
    };
    if (key.startsWith('dev:')) return selectDevice(key.slice(4));
    const id = key.slice(6);
    // A click on the new shell's tab takes its keys there. The arrows that reach it
    // already ended the hold: the keyboard stays on the tab row.
    if (!fromKeyboard && reachMade(id)) return;
    setDeviceChosen('');
    // Another tab: a click claims the keyboard for it, which ends a hold for a shell
    // still being made; so does the reply finding another tab picked.
    if (!fromKeyboard) {
      claimTerminalKeyboard(
        () => {
          controls.current.get(id)?.focus();
        },
        (text) => {
          controls.current.get(id)?.deliver(text);
        },
      );
    }
    // A click hands the keyboard to the terminal; arrows keep it on the tab row, so the
    // next arrow moves along the row instead of reaching a shell.
    if (!fromKeyboard && active && inFront?.id === id) {
      const surface = controls.current.get(id);
      if (surface) {
        focusTarget.current = null;
        surface.focus();
        setSelected((previous) => ({ ...previous, [sessionId]: id }));
        return;
      }
    }
    focusTarget.current = fromKeyboard ? null : id;
    setSelected((previous) => ({ ...previous, [sessionId]: id }));
  };
  const closeTab = (id: string) => {
    // The shell being made, closed before its reply: what was typed for it is dropped.
    makingOf(id)?.keyboard.end('tab closed');
    setDismissed((previous) => {
      const next = new Set(previous).add(id);
      rememberDismissed(next);
      return next;
    });
  };
  // The row in the person's order: the main process keeps it for every window, so a
  // reload, a visit home and a window of its own show it too. A tab it does not name
  // goes after the ones it names, in the order they came to be, and a restarted
  // terminal stands where the one it replaced stood.
  const chosen = devices.order ?? localOrder[sessionId] ?? [];
  const rank = (key: string) => {
    let at = chosen.indexOf(key);
    let id = key.startsWith('local:') ? key.slice('local:'.length) : '';
    for (let step = 0; at === -1 && id && step < 32; step++) {
      id = terminals.find((item) => item.id === id)?.restartOf ?? '';
      if (id) at = chosen.indexOf(`local:${id}`);
    }
    return at;
  };
  // When each tab came to be: a shell started after a device console stands after
  // it, rather than in front of it because it is of another kind.
  const openedAt = new Map<string, number>();
  for (const item of visible) {
    let stamp = Date.parse(item.startedAt) || 0;
    let before = item.restartOf;
    for (let step = 0; before && step < 32; step++) {
      const last = terminals.find((row) => row.id === before);
      if (!last) break;
      stamp = Date.parse(last.startedAt) || stamp;
      before = last.restartOf;
    }
    openedAt.set(`local:${item.id}`, stamp);
  }
  for (const row of deviceRows)
    openedAt.set(`dev:${row.id}`, row.startedAt ?? 0);
  // A tab keeps a stored number; a closed tab does not. The model's tools use the same rule.
  // A drag reorders the row without renumbering a tab.
  const numbers = terminalTabNumbers(
    terminals.filter(
      (item) =>
        item.sessionId === sessionId && !item.hidden && !dismissed.has(item.id),
    ),
  );
  // What Circle is doing in each of your shells, by every id the row or a tool call uses.
  const circleKnown = new Map<string, LocalTerminalRow>();
  for (const row of devices.local) {
    circleKnown.set(row.terminal, row);
    circleKnown.set(row.id, row);
    if (row.id.startsWith('local:'))
      circleKnown.set(row.id.slice('local:'.length), row);
  }
  const activity = toolActivity(
    appSnapshot.sessions.find((item) => item.id === sessionId)?.messages ?? [],
  );
  const circleIn = (id: string) =>
    circleRow(id, circleKnown, activity, numbers);
  const tabs: TerminalTab[] = [
    ...visible.map((item): TerminalTab => {
      const command = !!item.managedCommand;
      const running = ['running', 'stopping'].includes(item.status);
      const shellDead =
        !command && item.kind !== 'service' && !running && !item.hidden;
      const failed =
        shellDead ||
        item.status === 'failed' ||
        (!running && ((item.exitCode ?? 0) !== 0 || !!item.signal));
      const named = command || item.kind === 'service';
      const label = command
        ? (item.managedCommand?.displayCommand ??
          jobTitles.get(item.id) ??
          item.label)
        : named
          ? item.label
          : (terminalTabName(item) ??
            t('terminal {n}', { n: numbers.get(item.id) ?? 0 }));
      const circle = circleIn(item.id);
      return {
        key: `local:${item.id}`,
        label,
        title: `${item.cwd} · ${status(item)}`,
        // A quiet shell has no dot; what runs for you or Circle does, and so does
        // Circle waiting on you for this shell or working in it.
        state:
          circle?.state === 'waiting'
            ? 'wait'
            : circle?.state === 'operating'
              ? 'run'
              : running
                ? named
                  ? 'run'
                  : undefined
                : failed
                  ? 'fail'
                  : named
                    ? 'done'
                    : undefined,
        controls: `terminal-${item.id}`,
        // A command Circle runs cannot be closed until it ends: it has its stop.
        ...(command && running
          ? {}
          : {
              closeLabel: running
                ? t('stop {name}', { name: label })
                : t('close {name}', { name: label }),
              onClose: () => {
                if (running) void stopTerminal(item.id);
                closeTab(item.id);
                void terminalRequest<TerminalSnapshot>('hide', {
                  id: item.id,
                })
                  .then(adopt)
                  .catch(() => {});
              },
            }),
      };
    }),
    ...deviceRows.map((row): TerminalTab => ({
      key: `dev:${row.id}`,
      label: `${row.name} · ${row.transport === 'ssh' ? 'SSH' : 'Telnet'}`,
      title: `${row.target} · ${deviceStateWord(row)}`,
      state:
        row.state === 'connecting'
          ? 'run'
          : row.state === 'error'
            ? 'fail'
            : undefined,
      controls: `device-${row.id}`,
      closeLabel: t('disconnect {name}', { name: row.name }),
      // Closing a console cuts a wire to a machine: the person means to do it.
      onClose: () => setClosingDevice(row),
    })),
  ];
  // A bulk close from a tab's menu is the person's choice already: asking once for
  // every console on the row would be a wall of dialogs. The tab's × still asks.
  const closeNow = new Map<string, () => void>(
    deviceRows.map((row) => [`dev:${row.id}`, () => disconnectDevice(row)]),
  );
  const orderedTabs = tabs.sort((a, b) => {
    const left = rank(a.key);
    const right = rank(b.key);
    // Neither is named by the person: the later arrival stands later.
    if (left < 0 && right < 0)
      return (openedAt.get(a.key) ?? 0) - (openedAt.get(b.key) ?? 0);
    if (left < 0) return 1;
    if (right < 0) return -1;
    return left - right;
  });
  const shellOf = (key: string) =>
    terminals.find((item) => `local:${item.id}` === key);
  const closeExcept = (keep: string) => {
    for (const tab of orderedTabs)
      if (tab.key !== keep) (closeNow.get(tab.key) ?? tab.onClose)?.();
  };
  // A tab dropped on another takes that one's place: to its right when it came from
  // the left, so a tab can go to the end of the row, and to its left otherwise.
  const moveTab = (from: string, to: string) => {
    const keys = orderedTabs.map((tab) => tab.key);
    const at = keys.indexOf(from);
    const target = keys.indexOf(to);
    if (at === -1 || target === -1 || at === target) return;
    keys.splice(at, 1);
    keys.splice(target, 0, from);
    if (!devices.arrange(keys))
      setLocalOrder((previous) => ({ ...previous, [sessionId]: keys }));
  };
  const clearError = () =>
    setOperations((previous) => ({
      ...previous,
      [sessionId]: { ...previous[sessionId], error: '' },
    }));
  // A tab that has a name of its own starts from it; one called by its number starts
  // empty, so a name is never its number frozen in by accident.
  const openRename = (id: string) => {
    const item = terminals.find((one) => one.id === id);
    setRenameValue(
      item && (item.kind === 'service' || item.named) ? item.label : '',
    );
    clearError();
    setRenameFor(id);
  };
  const closeRename = () => {
    clearError();
    setRenameFor(null);
  };
  const applyRename = () =>
    run(async () => {
      const target = renameFor;
      if (!target) return;
      adopt(
        await terminalRequest<TerminalSnapshot>('rename', {
          id: target,
          label: renameValue,
        }),
      );
      setRenameFor(null);
    });
  // Right-clicking a tab offers what a person expects of a tab: name it, close
  // it, close the rest, make another. A device console is named by its profile.
  const withMenus = commandTerminal
    ? orderedTabs
    : orderedTabs.map((tab) => ({
        ...tab,
        onMove: moveTab,
        menu: [
          ...(shellOf(tab.key) && !shellOf(tab.key)?.managedCommand
            ? [
                {
                  label: t('rename…'),
                  onSelect: () => openRename(tab.key.slice(6)),
                },
              ]
            : []),
          ...(tab.onClose
            ? [{ label: t('close'), onSelect: () => tab.onClose?.() }]
            : []),
          {
            label: t('close others'),
            disabled: orderedTabs.length < 2,
            onSelect: () => closeExcept(tab.key),
          },
          {
            label: t('close all'),
            onSelect: () => closeExcept(''),
          },
          { separator: true },
          { label: t('new terminal'), onSelect: () => void create() },
        ],
      }));
  const commandRunning =
    !!inFront?.managedCommand &&
    ['running', 'stopping'].includes(inFront.status);
  // What Circle is doing in the shell in front: it asks about it, works in it, or you hold it.
  const circleInFront = inFront ? circleIn(inFront.id) : undefined;
  // Ringed orange while Circle waits for your answer about this shell, blue while it
  // works in it or a command it started runs here.
  const frame =
    circleInFront?.state === 'waiting'
      ? 'wait'
      : commandRunning || circleInFront?.state === 'operating'
        ? 'run'
        : '';
  const frontName = inFront
    ? (tabs.find((tab) => tab.key === `local:${inFront.id}`)?.label ?? '')
    : '';
  // What the tab in front can be told to do: the bar's extra-small buttons.
  const rowActions = deviceSelected ? (
    deviceSelected.held ? (
      <button
        type="button"
        className={BAR_BUTTON}
        onClick={() => devices.detach(deviceSelected)}
      >
        {t('give back')}
      </button>
    ) : deviceSelected.state === 'ready' ? (
      <button
        type="button"
        className={BAR_BUTTON}
        onClick={() => devices.attach(deviceSelected)}
      >
        {t('take over')}
      </button>
    ) : null
  ) : commandRunning && inFront ? (
    <button
      type="button"
      className={BAR_BUTTON}
      disabled={
        stopping.includes(inFront.id) ||
        (!!commandTerminal && !capabilities?.stop)
      }
      onClick={() => void stopTerminal(inFront.id)}
    >
      <Square size={12} aria-hidden /> {t('stop')}
    </button>
  ) : circleInFront?.held ? (
    <button
      type="button"
      className={BAR_BUTTON}
      onClick={() => devices.giveBackTab(circleInFront)}
    >
      {t('give back')}
    </button>
  ) : circleInFront?.state === 'operating' ? (
    <>
      <button
        type="button"
        className={BAR_BUTTON}
        onClick={() => devices.takeTab(circleInFront)}
      >
        {t('take over')}
      </button>
      <button
        type="button"
        className={BAR_BUTTON}
        aria-label={t('stop Circle in {name}', { name: frontName })}
        onClick={() => devices.stopTab(circleInFront)}
      >
        <Square size={12} aria-hidden /> {t('stop')}
      </button>
    </>
  ) : null;
  const terminalMenu =
    deviceSelected || inFront ? (
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <IconButton label={t('terminal menu')}>
            <Ellipsis size={14} />
          </IconButton>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className={`${menuClass()} term-menu`}
            align="end"
            sideOffset={6}
            // Find opens once the menu has handed the keyboard back to its button: opened
            // while the menu closes, the keyboard would land on the button after it.
            onCloseAutoFocus={(event) => {
              keepTerminalActionFocus(event);
              if (!wantsFind.current) return;
              event.preventDefault();
              wantsFind.current = false;
              openSearch();
            }}
          >
            {deviceSelected ? (
              <DropdownMenu.Item
                onSelect={() => setDeviceRefresh((value) => value + 1)}
              >
                {t('refresh the screen')}
              </DropdownMenu.Item>
            ) : (
              inFront && (
                <>
                  <DropdownMenu.Item
                    onSelect={() => {
                      wantsFind.current = true;
                    }}
                  >
                    {t('find in terminal')}
                  </DropdownMenu.Item>
                  {onAddToDraft && (
                    <DropdownMenu.Item
                      disabled={
                        busy ||
                        !active ||
                        !hasSelection[inFront.id] ||
                        (!!commandTerminal && !capabilities?.addToDraft)
                      }
                      onSelect={addToDraft}
                    >
                      {t('add selection to chat')}
                    </DropdownMenu.Item>
                  )}
                  <DropdownMenu.Item disabled={busy} onSelect={copyAll}>
                    {t('copy complete output')}
                  </DropdownMenu.Item>
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item
                    disabled={
                      busy ||
                      !!commandTerminal ||
                      !!inFront.managedCommand ||
                      inFront.status === 'stopping'
                    }
                    onSelect={restart}
                  >
                    {inFront.kind === 'service' && !inFront.managedCommand
                      ? t('restart service')
                      : t('restart terminal')}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    disabled={
                      busy ||
                      inFront.status !== 'running' ||
                      (!!commandTerminal && !capabilities?.input)
                    }
                    onSelect={() =>
                      run(async () => {
                        adopt(
                          await terminalRequest<TerminalSnapshot>('signal', {
                            id: inFront.id,
                            signal: 'SIGINT',
                          }),
                        );
                      })
                    }
                  >
                    {t('interrupt command')}
                  </DropdownMenu.Item>
                  <DropdownMenu.Item
                    disabled={busy || !sessionId || !!commandTerminal}
                    onSelect={() => setServiceOpen(true)}
                  >
                    {t('start service')}
                  </DropdownMenu.Item>
                </>
              )
            )}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    ) : null;

  return (
    <section
      className={`native-terminal${embedded ? ' embedded' : ''}`}
      aria-label={t('interactive terminal')}
      onKeyDown={(event) => {
        if (
          event.key === 'Enter' &&
          !event.altKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.shiftKey &&
          inFront &&
          !inFront.managedCommand &&
          inFront.kind !== 'service' &&
          !['running', 'stopping'].includes(inFront.status)
        ) {
          const target = event.target;
          // The xterm handler restarts on Enter in the screen. Handling it here
          // as well would start a second shell.
          if (
            target instanceof Element &&
            target.closest('input, button, textarea, [role="menu"], .xterm')
          )
            return;
          event.preventDefault();
          restart();
          return;
        }
        if (
          (event.metaKey || event.ctrlKey) &&
          event.key.toLowerCase() === 'f'
        ) {
          event.preventDefault();
          event.stopPropagation();
          openSearch();
        }
      }}
    >
      <TerminalTabs
        leading={
          commandTerminal && onExitCommandTerminal ? (
            <IconButton
              label={t('session terminals')}
              onClick={onExitCommandTerminal}
            >
              <ArrowLeft size={14} />
            </IconButton>
          ) : undefined
        }
        tabs={withMenus}
        selected={selectedKey}
        active={active}
        onSelect={selectTab}
        menu={
          commandTerminal ? undefined : (
            <Popover.Root open={connectOpen} onOpenChange={setConnectOpen}>
              <Popover.Anchor asChild>
                <span className="term-plus">
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <IconButton
                        label={t('new terminal or device')}
                        disabled={!sessionId}
                      >
                        <Plus size={15} />
                      </IconButton>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        className={`${menuClass()} term-menu`}
                        align="start"
                        sideOffset={6}
                        // The form opens once the menu has let go of the focus: opened
                        // while the menu closes, it would be dismissed by that hand-over.
                        onCloseAutoFocus={(event) => {
                          keepTerminalActionFocus(event);
                          if (!wantsConnect.current) return;
                          event.preventDefault();
                          wantsConnect.current = false;
                          setConnectOpen(true);
                        }}
                      >
                        <DropdownMenu.Item disabled={busy} onSelect={create}>
                          {t('new local terminal')}
                          {workspaceFolder && (
                            <small className={MENU_PARTS.meta}>
                              {workspaceFolder}
                            </small>
                          )}
                        </DropdownMenu.Item>
                        {devices.available && (
                          <>
                            <DropdownMenu.Separator />
                            {devices.profiles.length > 0 && (
                              <DropdownMenu.Label
                                className={MENU_PARTS.heading}
                              >
                                {t('connect to a device')}
                              </DropdownMenu.Label>
                            )}
                            {devices.profiles.map((profile) => (
                              <DropdownMenu.Item
                                key={profile.name}
                                onSelect={() =>
                                  void devices
                                    .connectProfile(profile.name)
                                    .then((id) => id && selectDevice(id))
                                    .catch(() => {})
                                }
                              >
                                {profile.name}
                                <small className={MENU_PARTS.meta}>
                                  {profile.target} ·{' '}
                                  {profile.transport === 'ssh'
                                    ? 'SSH'
                                    : 'Telnet'}
                                </small>
                              </DropdownMenu.Item>
                            ))}
                            <DropdownMenu.Item
                              onSelect={() => {
                                wantsConnect.current = true;
                              }}
                            >
                              {t('connect new device…')}
                            </DropdownMenu.Item>
                          </>
                        )}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </span>
              </Popover.Anchor>
              <Popover.Portal>
                <Popover.Content
                  className={popoverClass({ wide: true })}
                  align="start"
                  sideOffset={6}
                >
                  <TerminalConnect
                    onCancel={() => setConnectOpen(false)}
                    onConnect={async (target) => {
                      const id = await devices.connectTarget(target);
                      if (id) selectDevice(id);
                      setConnectOpen(false);
                    }}
                  />
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          )
        }
        actions={rowActions}
        end={
          <>
            {terminalMenu}
            <ModeButtons popOut />
          </>
        }
      />
      {inFront && displayedCommand && !inFront.managedCommand && (
        <div className={`${TERM_PARTS.details} native-service-details`}>
          <code title={displayedCommand}>{displayedCommand}</code>
          {inFront.readiness?.port && (
            <span>localhost:{inFront.readiness.port}</span>
          )}
          {inFront.readiness?.pattern && (
            <span title={inFront.readiness.pattern}>
              {t('ready log text')}: {inFront.readiness.pattern}
            </span>
          )}
        </div>
      )}
      {/* An ended terminal says how in a quiet line under its tabs: the exit code,
          the reason, and where it ran with its process ids in the tooltip. */}
      {inFront && !['running', 'stopping'].includes(inFront.status) && (
        <div
          className={`${TERM_PARTS.exit} native-terminal-exit`}
          role="status"
          title={processDetails(inFront)}
        >
          {status(inFront)}
          {extraExitReason(inFront) ? ` · ${extraExitReason(inFront)}` : ''}
        </div>
      )}
      {inFront &&
        !inFront.managedCommand &&
        inFront.kind !== 'service' &&
        !['running', 'stopping'].includes(inFront.status) && (
          <div
            className={`${TERM_PARTS.dead} native-terminal-dead`}
            tabIndex={0}
          >
            <p>{t('this terminal has exited')}</p>
            <p>{t('press enter to restart')}</p>
            <Button disabled={busy} onClick={restart}>
              {t('restart')}
            </Button>
          </div>
        )}
      {error && !serviceOpen && renameFor === null && (
        <div
          className={`${TERM_PARTS.error} native-terminal-error`}
          role="alert"
        >
          <span>{disconnected ? t('not connected') : error}</span>
          <Button onClick={() => setReload((value) => value + 1)}>
            {t('retry')}
          </Button>
          {disconnected && (
            <TechDetails
              className="native-terminal-error-details"
              summary={t('error details')}
            >
              <pre className={TECH_PRE} tabIndex={0}>
                {error}
              </pre>
            </TechDetails>
          )}
        </div>
      )}
      {inputNotice[sessionId] && (
        <div
          className={`${TERM_PARTS.error} native-terminal-error native-terminal-input-notice`}
          role="alert"
        >
          {inputNotice[sessionId]}
        </div>
      )}
      {inFront?.readiness?.error && (
        <div
          className={`${TERM_PARTS.error} native-terminal-error`}
          role="alert"
        >
          {inFront.readiness.error}
        </div>
      )}
      {inFront?.error && (
        <div
          className={`${TERM_PARTS.error} native-terminal-error`}
          role="alert"
        >
          {inFront.error}
        </div>
      )}
      {!commandTerminal && (
        <DeviceNotices
          devices={devices}
          row={deviceSelected}
          tab={circleInFront}
          tabName={frontName}
          onOpened={(id) => selectDevice(id)}
          onProblem={(message) => notify(message)}
        />
      )}
      {!selected && !deviceRows.length && !error && (
        <PaneEmpty
          icon={SquareTerminal}
          className="native-terminal-empty"
          title={t('terminal')}
          text={t('a new terminal, or a device console')}
        />
      )}
      <div
        className={`${drawerFrameClass()} term-frame`}
        data-frame={frame}
        data-state={frame || undefined}
      >
        <div className="native-terminal-surfaces">
          {terminals
            .filter((item) => opened.includes(item.id))
            .map((item) => (
              <TerminalSurface
                key={item.id}
                onFind={() => openSearchRef.current()}
                snapshot={item}
                request={
                  commandTerminal &&
                  item.id === commandTerminal.resolved.target.terminal.id
                    ? terminalRequest
                    : undefined
                }
                inputAllowed={!commandTerminal || !!capabilities?.input}
                active={
                  active &&
                  !deviceSelected &&
                  item.id === selected?.id &&
                  item.sessionId === sessionId
                }
                visible={
                  !deviceSelected &&
                  item.id === selected?.id &&
                  item.sessionId === sessionId
                }
                adopt={adopt}
                onRestart={
                  item.managedCommand || item.kind === 'service'
                    ? undefined
                    : restart
                }
                onUserKey={() => {
                  // Typing takes the tab whichever way the key arrives, including
                  // the short claim that sends it on before xterm has focus.
                  const circle = circleIn(item.id);
                  if (
                    !circle ||
                    circle.held ||
                    circle.state === 'held' ||
                    (circle.state !== 'operating' && circle.state !== 'waiting')
                  )
                    return;
                  devices.takeTab(circle);
                }}
                onSelectionChange={(selected) => {
                  setHasSelection((current) =>
                    current[item.id] === selected
                      ? current
                      : { ...current, [item.id]: selected },
                  );
                }}
                register={(value) => {
                  if (value) {
                    controls.current.set(item.id, value);
                    takeKeyboard(item.id);
                  } else controls.current.delete(item.id);
                }}
                claimKeyboard={(focus, type) => {
                  if (!reachMade(item.id)) claimTerminalKeyboard(focus, type);
                }}
                onInputLost={(message) =>
                  setInputNotice((previous) => ({
                    ...previous,
                    [item.sessionId]: message,
                  }))
                }
              />
            ))}
          {(deviceRows.length > 0 || deviceChosen) && (
            <DeviceSurface
              sessionId={sessionId}
              row={deviceSelected}
              visible={!!deviceSelected}
              refresh={deviceRefresh}
            />
          )}
        </div>
        {inFront && searchOpen && (
          <div className="native-terminal-bar">
            <div className={`${findBarClass()} native-terminal-search`}>
              <input
                ref={(node) => {
                  searchInput.current = node;
                  if (node && focusSearch.current) {
                    focusSearch.current = false;
                    node.focus();
                  }
                }}
                aria-label={t('find in terminal')}
                placeholder={t('find in terminal')}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                value={query}
                onChange={(event) => {
                  searchRequest.current++;
                  setQuery(event.target.value);
                  setFound(true);
                }}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void find(event.shiftKey);
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    closeSearch();
                  }
                }}
              />
              {!found && (
                <span className={SEARCH_PARTS.count} role="status">
                  {t('no matches')}
                </span>
              )}
              <IconButton
                label={t('previous match')}
                disabled={!query}
                onClick={() => {
                  void find(true);
                }}
              >
                <ArrowUp size={14} />
              </IconButton>
              <IconButton
                label={t('next match')}
                disabled={!query}
                onClick={() => {
                  void find(false);
                }}
              >
                <ArrowDown size={14} />
              </IconButton>
              <IconButton label={t('close search')} onClick={closeSearch}>
                <X size={14} />
              </IconButton>
            </div>
          </div>
        )}
      </div>
      <Modal
        open={serviceOpen}
        onOpenChange={setServiceOpen}
        title={t('start service')}
        // The service it made may already have the keyboard, or be about to take it.
        onCloseAutoFocus={keepTerminalActionFocus}
        parts
      >
        <form
          className="native-service-form"
          onSubmit={(event) => {
            event.preventDefault();
            void createService();
          }}
        >
          <div className={`${DIALOG_PARTS.body} form-stack`}>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('service name')}</span>
              <input
                className={FIELD}
                value={serviceName}
                onChange={(event) => setServiceName(event.target.value)}
                placeholder={t('optional')}
                maxLength={200}
              />
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>
                {t('service executable')}
              </span>
              <input
                className={FIELD}
                required
                value={serviceFile}
                onChange={(event) => setServiceFile(event.target.value)}
                placeholder="npm"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('service folder')}</span>
              <input
                className={FIELD}
                required
                value={serviceCwd}
                onChange={(event) => setServiceCwd(event.target.value)}
                placeholder="."
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            </label>
            <fieldset>
              <legend className={FIELD_PARTS.label}>
                {t('service arguments')}
              </legend>
              <p className={FIELD_PARTS.hint}>
                {t(
                  'each field is one argument; spaces and quotes are kept exactly',
                )}
              </p>
              {serviceArgs.map((arg, index) => (
                <div className="native-service-argument" key={index}>
                  <input
                    className={ARGUMENT_FIELD}
                    aria-label={t('service argument {n}', { n: index + 1 })}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    value={arg}
                    onChange={(event) =>
                      setServiceArgs((previous) =>
                        previous.map((value, position) =>
                          position === index ? event.target.value : value,
                        ),
                      )
                    }
                  />
                  <IconButton
                    type="button"
                    label={t('remove argument {n}', { n: index + 1 })}
                    onClick={() =>
                      setServiceArgs((previous) =>
                        previous.filter((_, position) => position !== index),
                      )
                    }
                  >
                    <X size={14} />
                  </IconButton>
                </div>
              ))}
              <Button
                type="button"
                disabled={serviceArgs.length >= 256}
                onClick={() => setServiceArgs((previous) => [...previous, ''])}
              >
                {t('add service argument')}
              </Button>
            </fieldset>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('ready port')}</span>
              <input
                className={FIELD}
                type="number"
                min={1}
                max={65535}
                value={servicePort}
                onChange={(event) => setServicePort(event.target.value)}
                placeholder={t('optional')}
              />
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('ready log text')}</span>
              <input
                className={FIELD}
                value={servicePattern}
                onChange={(event) => setServicePattern(event.target.value)}
                maxLength={512}
                placeholder={t('optional')}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            </label>
            {error && (
              <p
                className={`${FIELD_PARTS.error} native-terminal-error`}
                role="alert"
              >
                {error}
              </p>
            )}
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button type="button" onClick={() => setServiceOpen(false)}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={busy || !serviceFile.trim()}>
              {t('start service')}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={renameFor !== null}
        onOpenChange={(open) => {
          if (!open) closeRename();
        }}
        title={t('rename terminal')}
        parts
      >
        <form
          className="native-service-form"
          onSubmit={(event) => {
            event.preventDefault();
            void applyRename();
          }}
        >
          <div className={`${DIALOG_PARTS.body} form-stack`}>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('terminal name')}</span>
              <input
                className={FIELD}
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                placeholder={
                  tabs.find((tab) => tab.key === `local:${renameFor}`)?.label
                }
                maxLength={80}
                required
                autoFocus
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
              />
            </label>
            {error && (
              <p
                className={`${FIELD_PARTS.error} native-terminal-error`}
                role="alert"
              >
                {error}
              </p>
            )}
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button type="button" onClick={closeRename}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={busy || !renameValue.trim()}>
              {t('rename')}
            </Button>
          </div>
        </form>
      </Modal>
      <Modal
        open={closingDevice !== null}
        onOpenChange={(open) => {
          if (!open) setClosingDevice(null);
        }}
        title={t('disconnect {name}?', { name: closingDevice?.name ?? '' })}
        confirm={{ tone: 'danger' }}
      >
        <ConfirmMain icon={<Unplug size={18} />}>
          <p>
            {t(
              'Circle closes this console and stops reading the device. What runs in its foreground usually ends when the wire is cut.',
            )}
          </p>
        </ConfirmMain>
        <div className={DIALOG_PARTS.foot}>
          <Button onClick={() => setClosingDevice(null)}>{t('cancel')}</Button>
          <Button
            className="danger"
            disabled={busy}
            onClick={() => {
              const row = closingDevice;
              setClosingDevice(null);
              if (row) disconnectDevice(row);
            }}
          >
            {t('disconnect')}
          </Button>
        </div>
      </Modal>
    </section>
  );
}

function TerminalSurface({
  snapshot,
  request,
  inputAllowed = true,
  active,
  visible,
  adopt,
  register,
  onSelectionChange,
  onFind,
  onRestart,
  onUserKey,
  claimKeyboard = claimTerminalKeyboard,
  onInputLost,
}: {
  snapshot: TerminalSnapshot;
  request?: TerminalRequest;
  inputAllowed?: boolean;
  active: boolean;
  visible: boolean;
  adopt: (snapshot: TerminalSnapshot) => void;
  register: (controls?: Controls) => void;
  onSelectionChange: (selected: boolean) => void;
  onFind: () => void;
  onRestart?: () => void;
  /** A key the person typed into this shell, before it is written. */
  onUserKey?: () => void;
  /** A press in the screen claims the keyboard for it. */
  claimKeyboard?: (focus: () => void, type: (text: string) => void) => void;
  /** What was typed did not reach the shell after this screen had gone. */
  onInputLost?: (message: string) => void;
}) {
  const language = useLocale();
  const claimKeyboardRef = useRef(claimKeyboard);
  claimKeyboardRef.current = claimKeyboard;
  const onInputLostRef = useRef(onInputLost);
  onInputLostRef.current = onInputLost;
  const onFindRef = useRef(onFind);
  onFindRef.current = onFind;
  const onRestartRef = useRef(onRestart);
  onRestartRef.current = onRestart;
  const onUserKeyRef = useRef(onUserKey);
  onUserKeyRef.current = onUserKey;
  const deliverRef = useRef<(text: string) => void>(() => {});
  const inputRef = useRef<(item: TerminalInputItem) => void>(() => {});
  const container = useRef<HTMLDivElement>(null);
  const screenReaderMode = useTerminalScreenReader();
  const instance = useRef<{ terminal: Terminal; fit: FitAddon } | null>(null);
  useEffect(() => {
    if (instance.current)
      instance.current.terminal.options.screenReaderMode = screenReaderMode;
  }, [screenReaderMode]);
  const synchronizeRef = useRef<(() => void) | null>(null);
  const notifySearchesRef = useRef<(() => void) | null>(null);
  const activeRef = useRef(active);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const requestRef = useRef(request);
  requestRef.current = request;
  const inputAllowedRef = useRef(inputAllowed);
  inputAllowedRef.current = inputAllowed;
  const statusRef = useRef(snapshot.status);
  const selectionChange = useRef(onSelectionChange);
  selectionChange.current = onSelectionChange;
  const timingVisibility = useRef<TimingVisibility>({
    active: false,
    epoch: 0,
  });
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  activeRef.current = active;
  statusRef.current = snapshot.status;
  // The banner can land while the snapshot still says running, then the shell
  // is exited. Leaving the shell is the exited state, not a failed operation.
  useEffect(() => {
    if (snapshot.status === 'running') return;
    setError((current) => (quietWhenTerminalExited(current) ? '' : current));
  }, [snapshot.status]);

  useLayoutEffect(() => {
    const visibility = timingVisibility.current;
    const shown = active && visible;
    if (visibility.epoch && visibility.active === shown) return;
    visibility.active = shown;
    visibility.epoch++;
    recordTerminalTiming(
      snapshot.id,
      shown ? 'view-active' : 'view-inactive',
      visibility,
    );
  }, [snapshot.id, active, visible]);
  useLayoutEffect(
    () => () => {
      const visibility = timingVisibility.current;
      if (!visibility.active) return;
      visibility.active = false;
      visibility.epoch++;
      recordTerminalTiming(snapshot.id, 'view-inactive', visibility);
    },
    [snapshot.id],
  );

  useEffect(() => {
    if (!container.current) return;
    localizeTerminal();
    const terminal = new Terminal({
      cursorBlink: true,
      screenReaderMode,
      scrollback: 10000,
      fontFamily: getComputedStyle(document.documentElement)
        .getPropertyValue('--mono')
        .trim(),
      fontSize:
        Number.parseFloat(
          getComputedStyle(document.documentElement).getPropertyValue(
            '--code-size',
          ),
        ) || 13,
      theme: terminalTheme(),
      disableStdin: snapshot.status !== 'running' || !inputAllowed,
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(search);
    terminal.open(container.current);
    instance.current = { terminal, fit };
    let cancelled = false;
    let inFlight: Promise<void> | undefined;
    let dirty = false;
    let cursor = 0;
    let timingFrames: Set<number> | undefined;
    const timingFrame = (callback: () => void) => {
      timingFrames ??= new Set();
      const frame = requestAnimationFrame(() => {
        timingFrames?.delete(frame);
        if (!cancelled) callback();
      });
      timingFrames.add(frame);
    };
    const pendingSearches = new Set<() => void>();
    const notifySearches = () => {
      for (const check of pendingSearches) check();
    };
    notifySearchesRef.current = notifySearches;
    const call = <T,>(method: string, params: Record<string, unknown>) =>
      requestRef.current
        ? requestRef.current<T>(method, params)
        : workspaceCall<T>(snapshot.sessionId, 'terminal', method, params);

    const showError = (reason: unknown) => {
      if (cancelled) return;
      const message = reason instanceof Error ? reason.message : String(reason);
      // A resize or a write that races the shell exiting is not a failure.
      if (statusRef.current !== 'running' && quietWhenTerminalExited(message))
        return;
      setError(message);
    };
    const synchronize = (): Promise<void> => {
      dirty = true;
      if (cancelled || !activeRef.current) return Promise.resolve();
      if (inFlight) return inFlight;
      inFlight = (async () => {
        do {
          dirty = false;
          let more: boolean;
          do {
            const afterSequence = cursor;
            recordTerminalTiming(
              snapshot.id,
              'replay-request',
              timingVisibility.current,
              undefined,
              afterSequence,
            );
            const page = await call<TerminalReplay>('replay', {
              id: snapshot.id,
              afterSequence: cursor,
              limit: 128,
            });
            recordTerminalTiming(
              snapshot.id,
              'replay-response',
              timingVisibility.current,
              undefined,
              page.nextSequence,
              afterSequence,
            );
            if (cancelled) return;
            for (const event of page.events) {
              const next = acceptTerminalEvent(snapshot.id, cursor, event);
              if (next === cursor) continue;
              if (event.kind === 'data' && event.data) {
                recordTerminalTiming(
                  snapshot.id,
                  'write-enqueued',
                  timingVisibility.current,
                  event.sequence,
                );
                await new Promise<void>((resolve) =>
                  terminal.write(event.data!, () => {
                    if (
                      !cancelled &&
                      recordTerminalTiming(
                        snapshot.id,
                        'write-parsed',
                        timingVisibility.current,
                        event.sequence,
                      ) &&
                      timingVisibility.current.active
                    ) {
                      const epoch = timingVisibility.current.epoch;
                      timingFrame(() =>
                        timingFrame(() => {
                          if (
                            activeRef.current &&
                            timingVisibility.current.active &&
                            timingVisibility.current.epoch === epoch &&
                            container.current?.isConnected &&
                            container.current.clientWidth &&
                            container.current.clientHeight
                          )
                            recordTerminalTiming(
                              snapshot.id,
                              'write-frame',
                              timingVisibility.current,
                              event.sequence,
                            );
                        }),
                      );
                    }
                    resolve();
                  }),
                );
              }
              cursor = next;
              notifySearches();
            }
            adopt(page.snapshot);
            more = page.hasMore;
          } while (more && !cancelled && activeRef.current);
        } while (dirty && !cancelled && activeRef.current);
      })().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    };
    const selection = terminal.onSelectionChange(() => {
      selectionChange.current(terminal.hasSelection());
    });
    const unsubscribe = subscribeWorkspace((event) => {
      if (
        event.service === 'terminal' &&
        event.resourceId === snapshot.id &&
        event.sessionId === snapshot.sessionId
      )
        void synchronize().catch(showError);
    });
    synchronizeRef.current = () => {
      void synchronize().catch(showError);
    };
    void synchronize().catch(showError);
    const writeInput = async (data: string) => {
      for (const part of terminalInputChunks(data))
        await call('write', { id: snapshot.id, data: part });
    };
    const noteUserKey = () => onUserKeyRef.current?.();
    // Why what the person types cannot reach this shell now, if so.
    const inputBlocked = () =>
      statusRef.current !== 'running'
        ? 'terminal is not running'
        : !inputAllowedRef.current
          ? t('this terminal does not take input here')
          : undefined;
    // The terminal's one queue: this screen writes it while it is here; keys it has not
    // sent when it goes are still written, by the terminal's id.
    const inputQueue = terminalInputQueue(
      snapshot.sessionId,
      snapshot.id,
      snapshot.epoch,
      recordTerminalInput,
    );
    // The paste mode the shell last asked for, for a paste written after this screen went.
    let bracketed = false;
    // Typed input that did not reach the shell is said where the person can see it: in
    // this screen's error line while it is shown, else in the panel's. A shell that has
    // gone (exited, closed, restarted) is not quiet here.
    const inputLost = (reason: unknown) => {
      const text = reason instanceof Error ? reason.message : String(reason);
      const message =
        statusRef.current !== 'running' || shellGone(text)
          ? t('the terminal has exited; what you typed was not sent')
          : text === STALLED
            ? t('the terminal stopped responding; what you typed was not sent')
            : presentHostError(text);
      if (cancelled || !visibleRef.current) onInputLostRef.current?.(message);
      else setError(message);
    };
    const detachInput = inputQueue.attach({
      blocked: inputBlocked,
      write: async (item) => {
        if (item.kind === 'data') {
          await writeInput(item.data);
          return;
        }
        // Replay terminal modes before encoding paste, including after reopening.
        if (!cancelled) await synchronize();
        if (cancelled) {
          await writeInput(encodePaste(item.text, bracketed));
          return;
        }
        const blocked = inputBlocked();
        if (blocked) throw Error(blocked);
        bracketed = terminal.modes.bracketedPasteMode;
        const data: string[] = [];
        pastedData = data;
        try {
          terminal.paste(item.text);
        } finally {
          pastedData = undefined;
        }
        for (const part of data) await writeInput(part);
      },
      onError: inputLost,
    });
    const deliver = (data: string) => {
      if (!inputBlocked()) noteUserKey();
      inputQueue.receive({ kind: 'data', data });
    };
    deliverRef.current = deliver;
    inputRef.current = (item) => {
      if (!inputBlocked()) noteUserKey();
      inputQueue.receive(item);
    };
    let pastedData: string[] | undefined;
    // The keystroke xterm is handling, so its data can be told from a key the keyboard
    // claim already typed (the claim cancels that keydown; it should never get here).
    let keystroke: Event | undefined;
    const noteKeystroke = (event: Event) => {
      keystroke = event;
    };
    const keysTarget = container.current;
    keysTarget.addEventListener('keydown', noteKeystroke, true);
    keysTarget.addEventListener('keypress', noteKeystroke, true);
    const input = terminal.onData((data) => {
      if (pastedData) {
        pastedData.push(data);
        return;
      }
      if (claimedKeystrokes.typed(keystroke)) return;
      deliver(data);
    });
    const paste = (event: ClipboardEvent) => {
      if (
        !event.clipboardData ||
        statusRef.current !== 'running' ||
        !inputAllowedRef.current
      )
        return;
      const text = event.clipboardData.getData('text/plain');
      event.preventDefault();
      event.stopPropagation();
      noteUserKey();
      inputQueue.receive({ kind: 'paste', text });
    };
    const pasteTarget = container.current;
    pasteTarget.addEventListener('paste', paste, true);
    const dimensions = terminal.onResize(({ cols, rows }) => {
      if (statusRef.current !== 'running') return;
      void call('resize', {
        id: snapshot.id,
        cols,
        rows,
      }).catch(showError);
    });
    terminal.attachCustomKeyEventHandler((event) => {
      // A shell that has exited restarts on Enter, as its button does.
      if (
        event.type === 'keydown' &&
        event.key === 'Enter' &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        statusRef.current !== 'running' &&
        statusRef.current !== 'stopping'
      ) {
        event.preventDefault();
        onRestartRef.current?.();
        return false;
      }
      // Ctrl+V and Ctrl+Shift+V paste, as in Windows Terminal: the browser's paste
      // event sends the text once, and no ^V control character goes to the shell.
      if (
        !/mac/i.test(navigator.platform) &&
        event.ctrlKey &&
        !event.altKey &&
        !event.metaKey &&
        event.key.toLowerCase() === 'v'
      )
        return false;
      if (
        event.type === 'keydown' &&
        (event.metaKey || (event.ctrlKey && event.shiftKey)) &&
        event.key.toLowerCase() === 'c'
      ) {
        event.preventDefault();
        if (terminal.hasSelection())
          void copyText(terminal.getSelection()).catch(showError);
        return false;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        // Opened here as well: the native window does not always pass this key on.
        if (event.type === 'keydown') {
          event.preventDefault();
          onFindRef.current();
        }
        return false;
      }
      return true;
    });
    let fitFrame: number | undefined;
    const resize = new ResizeObserver(() => {
      if (fitFrame !== undefined) return;
      // Fitting writes terminal dimensions. Do it outside the observer's layout
      // delivery so opening a narrow Inspector cannot cause a resize loop.
      fitFrame = requestAnimationFrame(() => {
        fitFrame = undefined;
        if (
          container.current?.clientWidth &&
          container.current.clientHeight &&
          activeRef.current
        )
          fit.fit();
      });
    });
    resize.observe(container.current);
    const theme = new MutationObserver(() => {
      terminal.options.theme = terminalTheme();
      const fontSize = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue(
          '--code-size',
        ),
      );
      if (fontSize) terminal.options.fontSize = fontSize;
      if (activeRef.current) fit.fit();
    });
    theme.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['style', 'data-theme'],
    });
    // Last: the panel may hand this screen keys and the keyboard as it registers.
    register({
      search: async (text, previous, isCurrent) => {
        // Pin the log end for this request. Waiting for the entire live pump
        // could never finish while a service continuously produces output.
        const boundary = await call<TerminalReplay>('replay', {
          id: snapshot.id,
          afterSequence: cursor,
          limit: 1,
        });
        if (cancelled || !activeRef.current || !isCurrent()) return undefined;
        await new Promise<void>((resolve, reject) => {
          const check = () => {
            if (
              cursor >= boundary.snapshot.lastSequence ||
              cancelled ||
              !activeRef.current ||
              !isCurrent()
            ) {
              pendingSearches.delete(check);
              resolve();
            }
          };
          pendingSearches.add(check);
          check();
          void synchronize().catch((reason) => {
            pendingSearches.delete(check);
            reject(reason);
          });
        });
        if (cancelled || !activeRef.current || !isCurrent()) return undefined;
        const found = previous
          ? search.findPrevious(text)
          : search.findNext(text);
        // xterm clears selection without clearing its cached coordinates. When
        // search selects that same range again, no change event is emitted.
        // Read the actual selection after the programmatic selection completes.
        selectionChange.current(terminal.hasSelection());
        return found;
      },
      focus: () => terminal.focus(),
      deliver: (text) => deliverRef.current(text),
      input: (item) => inputRef.current(item),
      selection: () => terminal.getSelection(),
      captureSelection: () => {
        const text = terminal.getSelection();
        const range = terminal.getSelectionPosition();
        if (!text || !range || cancelled || !activeRef.current) return;
        return {
          operationId: crypto.randomUUID(),
          sourceSessionId: snapshot.sessionId,
          terminalId: snapshot.id,
          terminalEpoch: snapshot.epoch,
          outputSequence: cursor,
          capturedAt: new Date().toISOString(),
          cols: terminal.cols,
          rows: terminal.rows,
          range: structuredClone(range),
          text,
        };
      },
    });
    return () => {
      cancelled = true;
      for (const frame of timingFrames ?? []) cancelAnimationFrame(frame);
      notifySearches();
      unsubscribe();
      input.dispose();
      keysTarget.removeEventListener('keydown', noteKeystroke, true);
      keysTarget.removeEventListener('keypress', noteKeystroke, true);
      // Keys this screen took and has not sent still go to its shell, now, by its id.
      bracketed = terminal.modes.bracketedPasteMode;
      detachInput();
      deliverRef.current = () => {};
      inputRef.current = () => {};
      pasteTarget.removeEventListener('paste', paste, true);
      selection.dispose();
      selectionChange.current(false);
      dimensions.dispose();
      resize.disconnect();
      if (fitFrame !== undefined) cancelAnimationFrame(fitFrame);
      theme.disconnect();
      register();
      terminal.dispose();
      instance.current = null;
      synchronizeRef.current = null;
      notifySearchesRef.current = null;
      // A view closing never closes its PTY. It can be reopened through list/replay.
    };
    // Identity alone owns this view; status updates must not recreate its screen.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.id, snapshot.sessionId, retry]);

  useEffect(() => {
    if (!active) notifySearchesRef.current?.();
    if (active && instance.current && container.current?.clientWidth) {
      instance.current.fit.fit();
      synchronizeRef.current?.();
    }
  }, [active, visible]);
  useEffect(() => {
    if (instance.current)
      instance.current.terminal.options.disableStdin =
        snapshot.status !== 'running' || !inputAllowed;
  }, [snapshot.status, inputAllowed]);
  useEffect(() => {
    localizeTerminal();
    container.current
      ?.querySelector('.xterm-helper-textarea')
      ?.setAttribute('aria-label', t('terminal input'));
  }, [language]);

  return (
    <div
      id={`terminal-${snapshot.id}`}
      className="native-terminal-surface"
      role="tabpanel"
      aria-label={snapshot.label}
      hidden={!visible}
    >
      {error && (
        <div
          className={`${TERM_PARTS.error} native-terminal-error`}
          role="alert"
        >
          <span>{presentHostError(error)}</span>
          <Button
            onClick={() => {
              setError('');
              setRetry((value) => value + 1);
            }}
          >
            {t('retry output')}
          </Button>
        </div>
      )}
      <div
        className={`${TERM_PARTS.screen} native-terminal-screen`}
        onPointerDown={() => {
          const term = instance.current?.terminal;
          if (!term) return;
          // The click is the person's. A render after it can focus the composer
          // again before the next key; the claim types that key here instead.
          claimKeyboardRef.current(
            () => {
              if (instance.current?.terminal === term) term.focus();
            },
            (text) => {
              // Straight to the shell. term.input would also emit onData, and the
              // key would be written twice.
              if (instance.current?.terminal === term) deliverRef.current(text);
            },
          );
        }}
      >
        <div ref={container} className="native-terminal-fit" />
      </div>
    </div>
  );
}

function localizeTerminal() {
  Terminal.strings.promptLabel = t('terminal input');
  Terminal.strings.tooMuchOutput = t(
    'more terminal output is available; navigate the terminal to read it',
  );
}

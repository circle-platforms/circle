import type { AutomationNotice } from '../../../../src/session_automation_text';
import type {
  DesktopBridge,
  RuntimeCommandWait,
} from '../../../desktop/src/contracts';
import type {
  RuntimeCommandName,
  RuntimeUpdate,
  RuntimeTokenDelta,
  RuntimeReply,
} from '../../../desktop/src/runtime-protocol';
import { RuntimeTokenBuffer } from '../../../desktop/src/runtime-token-stream';
import { formatDesktopError } from './desktop-error-text';
import type {
  Attachment,
  ActionFailure,
  BeginConversation,
  BeginResult,
  CommandResult,
  Message,
  RuntimePort,
  WorkbenchSnapshot,
  Session,
  SessionViewPatch,
} from './types';
import {
  currentSession,
  visibleMessages,
  EFFORTS,
  modelEfforts,
  parseMode,
  promptAttachments,
  sessionMode,
} from './state';
import {
  BUILTIN_SLASH,
  parseSlash,
  commandWord,
} from '../../../../src/tui/slash_commands';
import { saveExport } from '../host';
import { entryLine, today } from '../../../../src/memory_line';
import { GOAL_TEXT_REFUSED } from '../../../../src/session_goal';
import { t } from '../i18n/index.ts';
import { presentHostError } from './host-error.ts';
import { SessionActionError } from './action-error';
import { desktopAutomationText, runtimeStoppedNotice } from './runtime-notice';
import { holdsWords } from './goal';
import { commandAttachments } from './command-attachments';
import { armComposerFocus, cancelComposerFocus } from './composer-focus';
import { sessionHasContent } from './session-management';
import { folderErrorText, folderProblemText } from './folder-problem';
import { anchorNow, lastRow, type NoticeAnchor } from './notice-anchor';
import { openCodeText } from './opencode-text';

const LOCAL_SESSION = [
  'draft',
  'attachments',
  'hiddenIds',
  'undoStack',
  'showThinking',
  'expandTools',
  'pinned',
  'shared',
  'presentation',
] as const;
const LOCAL_SETTINGS = ['textSize', 'codeFont', 'keybindings'] as const;
// Each session's view but its attachments, and the window's own settings
const VIEWS_KEY = 'circle.workbench.live.views.v1';
// Each session's draft attachments, apart from the rest of its view
const ATTACHMENTS_KEY = 'circle.workbench.live.attachments.v1';
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
type View = Partial<Pick<Session, (typeof LOCAL_SESSION)[number]>>;
/** The settings this window keeps itself, from what it stored. */
const localSettings = (value: {
  settings?: Record<string, unknown>;
}): Partial<WorkbenchSnapshot['settings']> =>
  Object.fromEntries(
    LOCAL_SETTINGS.filter((key) => value.settings && key in value.settings).map(
      (key) => [key, value.settings![key]],
    ),
  );

/** Say what the runtime is holding, without pretending the wait came from its state. */
function withWaiting(
  snapshot: WorkbenchSnapshot,
  waiting: NonNullable<WorkbenchSnapshot['runtime']>['waiting'],
): WorkbenchSnapshot {
  if (!snapshot.runtime) return snapshot;
  const same =
    (snapshot.runtime.waiting === undefined) === (waiting === undefined) &&
    equal(snapshot.runtime.waiting, waiting);
  if (same) return snapshot;
  return { ...snapshot, runtime: { ...snapshot.runtime, waiting } };
}
/**
 * The main process says a command it kept and never answered, in English, with
 * the command's name and its wait. That is a runtime word: the window says it
 * in the interface language, and keeps the name and the seconds to act on.
 */
function timedOutCommand(
  message: string,
): { command: string; seconds: number } | undefined {
  const said =
    /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?(.*)$/s.exec(
      message,
    )?.[1] ?? message;
  const held =
    /^runtime command timed out; execution state must be checked(?: · ([\w-]+) \((\d+)s\))?/.exec(
      said,
    );
  if (!held) return undefined;
  return { command: held[1] ?? '', seconds: Number(held[2] ?? 120) };
}
/** What the person may safely ask again after this command failed. */
function retryOf(
  name: RuntimeCommandName,
  payload: Record<string, unknown>,
): ActionFailure['retry'] {
  if (
    name === 'custom-command' &&
    typeof payload.name === 'string' &&
    payload.name
  )
    return {
      kind: 'command',
      name: payload.name,
      args: typeof payload.args === 'string' ? payload.args : '',
    };
  return undefined;
}

/** The files that go with a command, as the runtime takes them. */
type GivenFiles = { files: string; attachments: Attachment[] };

/** Local drafts/view preferences are separate from core-owned history and execution state. */
export class LiveRuntime implements RuntimePort {
  readonly mode = 'live' as const;
  private snapshot: WorkbenchSnapshot;
  private seq = -1;
  private receivedFullEpoch?: string;
  private listeners = new Set<() => void>();
  private views = new Map<string, View>();
  // The attachments in storage: what persist() wrote, or read at start
  private storedAttachments = new Map<
    string,
    NonNullable<View['attachments']>
  >();
  private sessionErrors = new Map<string, string>();
  private sessionFailures = new Map<string, ActionFailure>();
  // A command's one-line answer, kept per session: the window says it in passing,
  // and the conversation that asked keeps it (#302).
  private commandNotices = new Map<
    string,
    { row: Message; anchor: NoticeAnchor }[]
  >();
  // The command the runtime is holding, as the main process last said it
  private waiting?: NonNullable<WorkbenchSnapshot['runtime']>['waiting'];
  private unsubscribeWait: () => void = () => {};
  private files: WorkbenchSnapshot['files'] = [];
  // The workspace whose files were last listed, and a listing in flight.
  private listed?: string;
  private listingEpoch = 0;
  private listingSession?: string;
  private fileListings: NonNullable<WorkbenchSnapshot['fileListings']> = {};
  private listing?: Promise<void>;
  private settings: Partial<WorkbenchSnapshot['settings']> = {};
  private plugins?: string[];
  private changes = Promise.resolve();
  private unsubscribe: () => void;
  private unsubscribeDelta: () => void = () => {};
  private tokenBuffer = new RuntimeTokenBuffer();
  private tokenTimer?: ReturnType<typeof setTimeout>;
  private tokenResync?: Promise<void>;
  private tokenPending: RuntimeTokenDelta[] = [];
  private disposed = false;
  constructor(
    private host: DesktopBridge,
    initial: RuntimeUpdate,
    private storage?: Pick<Storage, 'getItem' | 'setItem'>,
  ) {
    this.snapshot = initial.snapshot;
    try {
      const value = JSON.parse(storage?.getItem(VIEWS_KEY) ?? '{}');
      this.views = new Map(
        (value.views ?? [])
          .filter(
            (entry: unknown) =>
              Array.isArray(entry) && typeof entry[0] === 'string',
          )
          .map(([id, record]: [string, View]) => [
            id,
            Object.fromEntries(
              LOCAL_SESSION.filter((key) => record && key in record).map(
                (key) => [key, record[key]],
              ),
            ),
          ]),
      );
      this.settings = localSettings(value);
      this.plugins =
        Array.isArray(value.plugins) &&
        value.plugins.every((id: unknown) => typeof id === 'string')
          ? value.plugins
          : undefined;
      // Earlier versions kept the attachments with the rest of the view, read above
      const stored = JSON.parse(
        storage?.getItem(ATTACHMENTS_KEY) ?? 'null',
      ) as unknown;
      if (Array.isArray(stored))
        for (const entry of stored) {
          if (
            !Array.isArray(entry) ||
            typeof entry[0] !== 'string' ||
            !Array.isArray(entry[1])
          )
            continue;
          const view = this.views.get(entry[0]) ?? {};
          view.attachments = entry[1];
          this.views.set(entry[0], view);
          this.storedAttachments.set(entry[0], entry[1]);
        }
    } catch {
      /* Invalid UI preferences do not replace runtime history. */
    }
    this.receive(initial);
    this.unsubscribe = host.onRuntime(this.receive);
    this.unsubscribeDelta =
      host.onRuntimeDelta?.(this.receiveDelta) ?? (() => {});
    this.unsubscribeWait = host.onRuntimeWait?.(this.receiveWait) ?? (() => {});
  }
  /** A command the runtime has kept for seconds: the window says it while it lasts. */
  private receiveWait = (wait: RuntimeCommandWait | null) => {
    if (this.disposed) return;
    this.waiting = wait
      ? {
          command: wait.name,
          ...(wait.sessionId === undefined
            ? {}
            : { sessionId: wait.sessionId }),
          waitedMs: wait.waitedMs,
        }
      : undefined;
    const next = withWaiting(this.snapshot, this.waiting);
    if (next === this.snapshot) return;
    this.snapshot = next;
    for (const listener of this.listeners) listener();
  };
  private persist(): boolean {
    if (this.disposed) return false;
    try {
      this.storage?.setItem(
        VIEWS_KEY,
        JSON.stringify({
          views: [...this.views].map(([id, view]) => {
            const { attachments: _, ...rest } = view;
            return [id, rest];
          }),
          settings: this.settings,
          plugins: this.plugins,
        }),
      );
      // A pasted picture is megabytes of base64. Kept with the draft, it was written
      // again with every keystroke; it is written when the attachments change.
      const current = new Map(
        [...this.views]
          .filter(([, view]) => view.attachments?.length)
          .map(([id, view]) => [id, view.attachments!]),
      );
      if (
        current.size !== this.storedAttachments.size ||
        [...current].some(
          ([id, attachments]) => this.storedAttachments.get(id) !== attachments,
        )
      ) {
        this.storage?.setItem(ATTACHMENTS_KEY, JSON.stringify([...current]));
        this.storedAttachments = current;
      }
      return true;
    } catch {
      this.report(Error(t('UI preferences could not be saved')));
      return false;
    }
  }
  private receive = (sent: RuntimeUpdate) => {
    if (this.disposed) return;
    const accepted = this.tokenBuffer.accept(sent);
    // A publication made on rows this window does not have: it asks for the state.
    if (accepted === 'history-gap') this.resyncTokens();
    if (accepted !== 'accepted') return;
    const update = this.tokenBuffer.materialize();
    this.seq = update.seq;
    // Rows stay shared with the baseline and between publications, and are never changed.
    this.snapshot = {
      ...update.snapshot,
      sessions: update.snapshot.sessions.map((session) => ({ ...session })),
    };
    this.receivedFullEpoch = update.tokenStream?.epoch;
    this.snapshot.files = this.files;
    this.snapshot.fileListings = this.fileListings;
    this.snapshot.settings = { ...this.snapshot.settings, ...this.settings };
    if (this.plugins) this.snapshot.uiPlugins = this.plugins;
    const existing = new Set(
      this.snapshot.sessions.map((session) => session.id),
    );
    let removedView = false;
    for (const id of this.views.keys()) {
      if (!existing.has(id)) {
        this.views.delete(id);
        removedView = true;
      }
    }
    if (removedView) this.persist();
    for (const id of this.sessionErrors.keys())
      if (!existing.has(id)) {
        this.sessionErrors.delete(id);
        this.sessionFailures.delete(id);
      }
    for (const id of this.commandNotices.keys())
      if (!existing.has(id)) this.commandNotices.delete(id);
    for (const session of this.snapshot.sessions) {
      Object.assign(session, this.views.get(session.id) ?? {});
      session.actionError = this.sessionErrors.get(session.id);
      session.actionFailure = this.sessionFailures.get(session.id);
      this.attachCommandNotices(session);
    }
    this.snapshot = withWaiting(this.snapshot, this.waiting);
    for (const listener of this.listeners) listener();
    // A file tool or a finished turn may have added files: list the folder again.
    const kind = update.event?.kind;
    const session = currentSession(this.snapshot);
    const workspace = session.executionWorkspaceId ?? session.workspaceId;
    if (
      workspace !== this.listed ||
      this.snapshot.activeSessionId !== this.listingSession ||
      kind === 'run_end' ||
      (kind === 'tool_result' &&
        ['write_file', 'edit_file', 'apply_patch', 'delete'].includes(
          String(update.event?.payload.name),
        ))
    )
      void this.listWorkspace(workspace);
  };
  private receiveDelta = (delta: RuntimeTokenDelta) => {
    if (this.disposed) return;
    if (this.tokenResync) {
      this.bufferToken(delta);
      return;
    }
    const result = this.tokenBuffer.apply(delta);
    if (result === 'applied') this.scheduleTokens();
    else if (result !== 'duplicate') {
      this.bufferToken(delta);
      this.resyncTokens();
    }
  };
  private bufferToken(delta: RuntimeTokenDelta) {
    this.tokenPending.push(delta);
  }
  private resyncTokens(attempt = 0) {
    if (this.tokenResync || this.disposed) return;
    this.tokenResync = this.host
      .runtimeState()
      .then((update) => {
        if (this.disposed) return;
        this.receive(update);
        const pending = this.tokenPending.sort((a, b) => a.seq - b.seq);
        this.tokenPending = [];
        for (const delta of pending) {
          const result = this.tokenBuffer.apply(delta);
          if (result === 'applied') this.scheduleTokens();
          else if (result !== 'duplicate') this.bufferToken(delta);
        }
      })
      .catch((error) => {
        if (!this.disposed) this.report(error);
      })
      .finally(() => {
        this.tokenResync = undefined;
        if (this.tokenPending.length && !this.disposed) {
          if (attempt < 1) this.resyncTokens(attempt + 1);
          else {
            this.tokenPending = [];
            this.report(Error(t('Circle runtime disconnected')));
          }
        }
      });
  }
  private scheduleTokens() {
    if (this.tokenTimer) return;
    this.tokenTimer = setTimeout(() => {
      this.tokenTimer = undefined;
      if (this.disposed) return;
      const update = this.tokenBuffer.materialize();
      this.snapshot = {
        ...this.snapshot,
        sessions: update.snapshot.sessions.map((session) => {
          const next = {
            ...session,
            ...(this.views.get(session.id) ?? {}),
            actionError: this.sessionErrors.get(session.id),
            actionFailure: this.sessionFailures.get(session.id),
          };
          this.attachCommandNotices(next);
          return next;
        }),
      };
      this.snapshot = withWaiting(this.snapshot, this.waiting);
      for (const listener of this.listeners) listener();
    }, 16);
  }
  // The active workspace's files when the desktop may list it (trusted), so the files
  // panel and @ completion work without opening the folder again.
  private listWorkspace(workspaceId: string): Promise<void> {
    if (!this.host.listWorkspace) return Promise.resolve();
    this.listed = workspaceId;
    this.listingSession = this.snapshot.activeSessionId;
    const epoch = ++this.listingEpoch;
    const sourceSession = this.snapshot.activeSessionId;
    const active = () => {
      const session = currentSession(this.snapshot);
      return (
        !this.disposed &&
        epoch === this.listingEpoch &&
        this.snapshot.activeSessionId === sourceSession &&
        (session.executionWorkspaceId ?? session.workspaceId) === workspaceId
      );
    };
    const publish = () => {
      this.snapshot = {
        ...this.snapshot,
        files: this.files,
        fileListings: { ...this.fileListings },
      };
      for (const listener of this.listeners) listener();
    };
    const run = async () => {
      if (!active()) return;
      this.fileListings[workspaceId] = {
        loaded: this.files.filter((file) => file.workspaceId === workspaceId)
          .length,
        complete: false,
        truncated: false,
      };
      publish();
      let cursor: string | undefined;
      let accumulated: WorkbenchSnapshot['files'] = [];
      do {
        const listed = await this.host.listWorkspace(workspaceId, cursor);
        if (!active()) return;
        if (!listed) {
          this.files = this.files.filter(
            (file) => file.workspaceId !== workspaceId,
          );
          this.fileListings[workspaceId] = {
            loaded: 0,
            complete: true,
            truncated: false,
          };
          publish();
          return;
        }
        accumulated.push(
          ...listed.files.map((file) => ({
            id: file.id,
            workspaceId,
            path: file.path,
            content: '',
            language: file.language,
            nativeGrant: { workspaceId: listed.id, fileId: file.id },
          })),
        );
        // Keep already loaded document identities while a refresh is paged.
        // Otherwise a file near the end would disappear and remount its editor
        // after each earlier page. On completion, remove genuinely absent files.
        const visible = listed.nextCursor
          ? [
              ...new Map(
                [
                  ...this.files.filter(
                    (file) => file.workspaceId === workspaceId,
                  ),
                  ...accumulated,
                ].map((file) => [file.path, file]),
              ).values(),
            ]
          : accumulated;
        this.files = [
          ...this.files.filter((file) => file.workspaceId !== workspaceId),
          ...visible,
        ];
        this.fileListings[workspaceId] = {
          loaded: visible.length,
          complete: !listed.nextCursor,
          truncated: listed.truncated,
        };
        publish();
        cursor = listed.nextCursor;
      } while (cursor && active());
    };
    this.listing = run().catch((error) => {
      if (!active()) return;
      this.fileListings[workspaceId] = {
        loaded: this.files.filter((file) => file.workspaceId === workspaceId)
          .length,
        complete: false,
        truncated: true,
        error: error instanceof Error ? error.message : 'file listing failed',
      };
      publish();
    });
    return this.listing;
  }
  private report(
    error: unknown,
    sessionId = this.snapshot.activeSessionId,
    retry?: ActionFailure['retry'],
  ) {
    if (this.disposed) return;
    if (error instanceof SessionActionError) sessionId = error.sessionId;
    const formatted = formatDesktopError(error, t('runtime action failed'));
    const detail =
      formatted.number !== undefined
        ? formatted.detail
        : presentHostError(formatted.detail);
    const held = timedOutCommand(detail);
    const message =
      formatted.number !== undefined
        ? formatted.headline
        : held
          ? t('Circle did not answer in {seconds}s', {
              seconds: held.seconds,
            }) + (held.command ? ` · ${held.command}` : '')
          : detail;
    // A channel the runtime has kept can hold a new conversation out of the
    // state it last sent. Say the failure where the person is looking, not
    // nowhere: dropping it was the reason a wait left no trace at all.
    const shown = this.snapshot.sessions.some(
      (session) => session.id === sessionId,
    )
      ? sessionId
      : this.snapshot.activeSessionId;
    const failure: ActionFailure = {
      message,
      kind: held || formatted.number === 1001 ? 'timeout' : 'failed',
      at: new Date().toISOString(),
      ...(formatted.number !== undefined
        ? { number: formatted.number, level: formatted.level }
        : {}),
      detail,
      // A command that timed out may still run: sending it again could do it twice
      ...(retry && !held && formatted.number !== 1001 ? { retry } : {}),
    };
    this.sessionErrors.set(shown, message);
    this.sessionFailures.set(shown, failure);
    this.snapshot = {
      ...this.snapshot,
      sessions: this.snapshot.sessions.map((session) =>
        session.id === shown
          ? { ...session, actionError: message, actionFailure: failure }
          : session,
      ),
    };
    this.snapshot = withWaiting(this.snapshot, this.waiting);
    for (const listener of this.listeners) listener();
  }
  dismissActionError = (sessionId = this.snapshot.activeSessionId) => {
    const dropped = this.sessionErrors.delete(sessionId);
    const droppedCard = this.sessionFailures.delete(sessionId);
    if (!dropped && !droppedCard) return;
    this.snapshot = {
      ...this.snapshot,
      sessions: this.snapshot.sessions.map((session) =>
        session.id === sessionId
          ? { ...session, actionError: undefined, actionFailure: undefined }
          : session,
      ),
    };
    for (const listener of this.listeners) listener();
  };
  /** Ask again the message or command the card says failed. */
  retryActionFailure = async (sessionId = this.snapshot.activeSessionId) => {
    const retry = this.sessionFailures.get(sessionId)?.retry;
    this.dismissActionError(sessionId);
    if (retry) await this.command(retry.name, retry.args, sessionId);
  };
  /** Say a command's answer in the conversation that asked for it: the row it gets
   * stays there, so a toast the person missed is never the only trace (#302). */
  appendNotice = (
    sessionId: string,
    text: string,
    automationNotice?: Message['automationNotice'],
  ): void => {
    if (this.disposed || !text) return;
    const session = this.snapshot.sessions.find(
      (item) => item.id === sessionId,
    );
    if (!session || session.lifecycle === 'deleting') return;
    // Anchor to the last line of the transcript, never to an answer the window
    // kept itself: a trimmed list cannot then orphan the rows behind it.
    const anchor = lastRow(
      session.messages.filter((item) => !item.id.startsWith('command-')),
    );
    const row: Message = {
      id: `command-${crypto.randomUUID()}`,
      ...(automationNotice ? { automationNotice } : {}),
      parentId: anchor.id,
      role: 'notice',
      text,
      at: new Date().toISOString(),
    };
    const rows = this.commandNotices.get(sessionId) ?? [];
    rows.push({ row, anchor });
    this.commandNotices.set(sessionId, rows);
    this.snapshot = {
      ...this.snapshot,
      sessions: this.snapshot.sessions.map((item) => {
        if (item.id !== sessionId) return item;
        const next = { ...item };
        this.attachCommandNotices(next);
        return next;
      }),
    };
    for (const listener of this.listeners) listener();
  };
  /** Put each kept answer back after the row it followed, or after what took the
   * place of that row (notice-anchor.ts). When it left the transcript, a branch
   * switch that hid it, its answer hides too. Answers the window has dropped, an
   * older line over the bound, go with it. */
  private attachCommandNotices(session: Session): void {
    const kept = this.commandNotices.get(session.id);
    const had = session.messages.some((item) => item.id.startsWith('command-'));
    if (!kept?.length && !had) return;
    const messages = had
      ? session.messages.filter((item) => !item.id.startsWith('command-'))
      : session.messages.slice();
    const transcript = messages.slice();
    const rows = kept?.map((notice) => {
      notice.anchor = anchorNow(
        notice.anchor,
        transcript,
        session.state === 'waiting',
      );
      if (notice.row.parentId !== notice.anchor.id)
        notice.row = { ...notice.row, parentId: notice.anchor.id };
      return notice.row;
    });
    const placedAfter = new Map<string | null, string>();
    for (const row of rows ?? []) {
      if (row.parentId === null) {
        const chained = placedAfter.get(null);
        const at = chained
          ? messages.findIndex((item) => item.id === chained)
          : -1;
        if (at >= 0) messages.splice(at + 1, 0, row);
        else messages.unshift(row);
        placedAfter.set(null, row.id);
        continue;
      }
      let at = messages.findLastIndex(
        (item) =>
          item.id === row.parentId ||
          (item.role === 'tool' && item.parentId === row.parentId) ||
          item.id.startsWith(`${row.parentId}:`),
      );
      const chained = placedAfter.get(row.parentId);
      if (chained) {
        const after = messages.findIndex((item) => item.id === chained);
        if (after > at) at = after;
      }
      if (at < 0) continue;
      messages.splice(at + 1, 0, row);
      placedAfter.set(row.parentId, row.id);
    }
    session.messages = messages;
  }
  restartRuntime = async () => {
    if (!this.host.restartRuntime)
      throw Error(t('Circle runtime disconnected'));
    await this.host.restartRuntime();
  };
  // The main window wrote its settings (the text size): a window that only reads them
  // follows.
  storageChanged = (key: string | null) => {
    if (this.disposed || (key !== null && key !== VIEWS_KEY)) return;
    let settings: Partial<WorkbenchSnapshot['settings']>;
    try {
      settings = localSettings(
        JSON.parse(this.storage?.getItem(VIEWS_KEY) ?? '{}'),
      );
    } catch {
      return;
    }
    if (equal(settings, this.settings)) return;
    this.settings = settings;
    this.snapshot = {
      ...this.snapshot,
      settings: { ...this.snapshot.settings, ...settings },
    };
    for (const listener of this.listeners) listener();
  };
  dispose() {
    this.disposed = true;
    this.unsubscribe();
    this.unsubscribeDelta();
    this.unsubscribeWait();
    if (this.tokenTimer) clearTimeout(this.tokenTimer);
    this.tokenPending = [];
    this.listeners.clear();
  }
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private native(
    name: RuntimeCommandName,
    payload: Record<string, unknown> = {},
    sessionId = this.snapshot.activeSessionId,
    reportFailure = true,
  ): Promise<unknown> {
    if (
      reportFailure &&
      (this.sessionErrors.delete(sessionId) ||
        this.sessionFailures.delete(sessionId))
    ) {
      this.snapshot = {
        ...this.snapshot,
        sessions: this.snapshot.sessions.map((session) =>
          session.id === sessionId
            ? { ...session, actionError: undefined, actionFailure: undefined }
            : session,
        ),
      };
      for (const listener of this.listeners) listener();
    }
    const promise = (async () => {
      if (this.disposed) throw Error(t('Circle runtime disconnected'));
      if (!this.snapshot.runtime?.connected)
        throw Error(t('Circle runtime disconnected'));
      const reply = await this.host
        .runtimeCommand({
          id: crypto.randomUUID(),
          name,
          sessionId,
          payload,
        })
        .catch(async (error: unknown) => {
          throw await this.stoppedRuntimeError(error);
        });
      // Token sequence numbers and an unrelated intervening update cannot
      // acknowledge this command. Only its full publication (or a newer one
      // from that same runtime epoch) proves the effect reached this renderer.
      if (!this.disposed && !this.coversAppliedState(reply))
        this.receive(await this.host.runtimeState());
      if (!reply.ok) {
        const localError =
          [
            'session-automation',
            'edit-queued',
            'send-queued',
            'remove-queued',
            'archive-session',
            'archive-workspace',
            'remove-workspace',
          ].includes(name) || reply.error === 'up to 10 messages can be queued';
        if (
          name === 'begin-session' &&
          reply.error === 'destination branch changed; reopen the worktree menu'
        )
          throw Error(
            t('destination branch changed; reopen the worktree menu'),
          );
        throw Object.assign(
          Error(
            (reply.errorCode === 'SESSION_OCCUPIED'
              ? t(
                  'this session is open in another terminal. Close it there to continue, or copy it with circle --fork {id}',
                  { id: reply.errorDetail ?? '' },
                )
              : folderErrorText(
                  reply.errorCode,
                  reply.errorReason,
                  reply.errorDetail,
                )) ??
              (reply.error
                ? localError
                  ? t(reply.error)
                  : openCodeText(reply.error)
                : t('runtime action failed')),
          ),
          {
            ...(reply.errorNumber !== undefined
              ? {
                  errorNumber: reply.errorNumber,
                  errorLevel: reply.errorLevel ?? 'error',
                  rawError: reply.error,
                }
              : {}),
            ...(reply.errorStatus !== undefined
              ? { status: reply.errorStatus }
              : {}),
            ...(reply.errorCode !== undefined ? { code: reply.errorCode } : {}),
            ...(reply.errorDetail !== undefined
              ? { detail: reply.errorDetail }
              : {}),
            ...(reply.errorScope !== undefined
              ? { scope: reply.errorScope }
              : {}),
            ...(reply.errorUploaded !== undefined
              ? { errorUploaded: reply.errorUploaded }
              : {}),
            ...(reply.errorTotal !== undefined
              ? { errorTotal: reply.errorTotal }
              : {}),
            ...(reply.errorFileName !== undefined
              ? { errorFileName: reply.errorFileName }
              : {}),
            ...(reply.errorReason !== undefined
              ? { errorReason: reply.errorReason }
              : {}),
            ...(reply.errorCertificate !== undefined
              ? { certificate: reply.errorCertificate }
              : {}),
          },
        );
      }
      return reply.data;
    })().catch((error) => {
      const message =
        error instanceof Error && error.message
          ? error.message
          : error &&
              typeof error === 'object' &&
              'message' in error &&
              typeof (error as { message?: unknown }).message === 'string' &&
              (error as { message: string }).message
            ? (error as { message: string }).message
            : t('runtime action failed');
      throw new SessionActionError(message, sessionId, error);
    });
    if (reportFailure) {
      const retry = retryOf(name, payload);
      void promise.catch((error) => this.report(error, sessionId, retry));
    }
    return promise;
  }
  /**
   * A command the runtime's stop cut off fails with the main process's English
   * sentence: `Circle runtime exited (1)` for one under way, `runtime disconnected`
   * for one sent after. That is the stop the window already announces, so it is said
   * the same way, in the interface language with the exit code. Any other failure
   * stays as it was.
   */
  private async stoppedRuntimeError(error: unknown): Promise<unknown> {
    const message =
      error instanceof Error
        ? error.message
        : error &&
            typeof error === 'object' &&
            'message' in error &&
            typeof (error as { message?: unknown }).message === 'string'
          ? (error as { message: string }).message
          : String(error);
    // Electron's wrapping of a rejected invoke: `Error invoking remote method
    // '<channel>': Error: <message>`.
    const said =
      /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?(.*)$/s.exec(
        message,
      )?.[1] ?? message;
    // The reply can come before the update that says the runtime stopped.
    if (!this.disposed && this.snapshot.runtime?.connected !== false)
      try {
        this.receive(await this.host.runtimeState());
      } catch {
        /* The stop then reaches the window with its own update. */
      }
    const runtime = this.snapshot.runtime;
    const notice = runtimeStoppedNotice(runtime);
    return notice &&
      (said === runtime?.error || said === 'runtime disconnected')
      ? Error(notice)
      : error;
  }
  private coversAppliedState(reply: RuntimeReply): boolean {
    const marker = reply.ok ? reply.appliedState : undefined;
    return Boolean(
      marker &&
      typeof marker.epoch === 'string' &&
      marker.epoch.length > 0 &&
      marker.epoch === this.receivedFullEpoch &&
      Number.isSafeInteger(marker.seq) &&
      marker.seq >= 1 &&
      this.seq >= marker.seq,
    );
  }
  updateSessionView = (sessionId: string, patch: SessionViewPatch): boolean => {
    if (this.disposed) return false;
    if (
      !patch ||
      typeof patch !== 'object' ||
      Array.isArray(patch) ||
      Object.keys(patch).some(
        (key) => !(LOCAL_SESSION as readonly string[]).includes(key),
      )
    )
      throw Error(t('use a native session operation'));
    const index = this.snapshot.sessions.findIndex(
      (session) => session.id === sessionId,
    );
    if (index < 0) return false;
    const previous = this.snapshot.sessions[index];
    const changed = Object.entries(patch).some(
      ([key, value]) =>
        !Object.is(previous[key as keyof Session], value) &&
        !equal(previous[key as keyof Session], value),
    );
    if (!changed) return this.persist();
    const copy = structuredClone(patch);
    const sessions = this.snapshot.sessions.slice();
    sessions[index] = { ...previous, ...copy };
    this.views.set(sessionId, {
      ...(this.views.get(sessionId) ?? {}),
      ...copy,
    });
    this.snapshot = { ...this.snapshot, sessions };
    const persisted = this.persist();
    for (const listener of this.listeners) listener();
    return persisted;
  };
  change = (update: (draft: WorkbenchSnapshot) => void) => {
    if (this.disposed) return;
    const before = this.snapshot;
    const requested = structuredClone(before);
    update(requested);
    if (
      !equal(
        before.sessions.map((s) => s.id),
        requested.sessions.map((s) => s.id),
      )
    )
      throw Error(t('use a native session operation'));
    const operations: {
      name: RuntimeCommandName;
      payload: Record<string, unknown>;
      sessionId: string;
    }[] = [];
    const add = (
      name: RuntimeCommandName,
      payload: Record<string, unknown>,
      sessionId = before.activeSessionId,
    ) => operations.push({ name, payload, sessionId });
    // Copy only explicit presentation fields; authoritative data remains unchanged until the worker acknowledges it.
    const next = structuredClone(before);
    for (const item of requested.sessions) {
      const previous = before.sessions.find((s) => s.id === item.id)!;
      const target = next.sessions.find((s) => s.id === item.id)!;
      const view = this.views.get(item.id) ?? {};
      for (const key of LOCAL_SESSION)
        if (!equal(item[key], previous[key])) {
          Object.assign(view, { [key]: item[key] });
          Object.assign(target, { [key]: item[key] });
        }
      this.views.set(item.id, view);
      if (item.title !== previous.title)
        add('rename-session', { id: item.id, title: item.title }, item.id);
      if (item.model !== previous.model)
        add('set-model', { modelId: item.model, listed: true }, item.id);
      if (item.effort !== previous.effort)
        add('set-effort', { effort: item.effort }, item.id);
      if (item.readOnly !== previous.readOnly)
        add('set-plan-mode', { enabled: item.readOnly }, item.id);
      if (item.auto !== previous.auto)
        add('set-auto', { enabled: item.auto }, item.id);
      if (item.mode !== previous.mode && item.mode)
        add('set-mode', { mode: item.mode }, item.id);
      if (!equal(item.queue, previous.queue)) {
        if (
          item.queue.some(
            (entry) => !previous.queue.some((old) => equal(old, entry)),
          )
        )
          throw Error(t('queue messages through the composer'));
        for (const entry of previous.queue
          .filter((old) => !item.queue.some((row) => row.id === old.id))
          .reverse())
          add(
            'remove-queued',
            {
              id: entry.id,
            },
            item.id,
          );
      }
      const previousMessages = new Map<string, Session['messages'][number]>();
      for (const message of previous.messages)
        if (!previousMessages.has(message.id))
          previousMessages.set(message.id, message);
      for (const message of item.messages) {
        const old = previousMessages.get(message.id);
        if (old && message.label !== old.label)
          add(
            'label-branch',
            { messageId: message.id, label: message.label ?? '' },
            item.id,
          );
      }
      if (item.messages.some((message) => !previousMessages.has(message.id)))
        throw Error(
          t('history can only be imported through the native runtime'),
        );
    }
    for (const workspace of requested.workspaces) {
      const old = before.workspaces.find((row) => row.id === workspace.id);
      if (!old)
        throw Error(t('choose a workspace through the native folder dialog'));
      if (workspace.trusted !== old.trusted)
        add('trust', { enabled: workspace.trusted, workspaceId: workspace.id });
    }
    const settings: Record<string, unknown> = {};
    for (const key of Object.keys(
      requested.settings,
    ) as (keyof WorkbenchSnapshot['settings'])[])
      if (!equal(requested.settings[key], before.settings[key])) {
        if ((LOCAL_SETTINGS as readonly string[]).includes(key)) {
          Object.assign(this.settings, { [key]: requested.settings[key] });
          Object.assign(next.settings, { [key]: requested.settings[key] });
        } else if (
          // The connection has its own command. The default workspace and the
          // task folder only change through the native folder dialog's grant.
          ![
            'endpoint',
            'protocol',
            'workspaceFolder',
            'oldWorkspaceFolder',
            'taskFolder',
          ].includes(key)
        )
          settings[key] = requested.settings[key];
      }
    if (
      Object.keys(settings).length ||
      !equal(requested.mcp, before.mcp) ||
      !equal(requested.extensions, before.extensions)
    )
      add('save-settings', {
        settings,
        ...(!equal(requested.mcp, before.mcp) ? { mcp: requested.mcp } : {}),
        ...(!equal(requested.extensions, before.extensions)
          ? { extensions: requested.extensions }
          : {}),
      });
    for (const command of requested.commands)
      if (
        !equal(
          command,
          before.commands.find((old) => old.name === command.name),
        )
      )
        add('save-command', {
          name: command.name,
          template: command.template,
          scope: command.scope,
          description: command.description,
          arguments: command.arguments,
        });
    this.files = requested.files;
    next.files = this.files;
    this.plugins = requested.uiPlugins;
    next.uiPlugins = this.plugins;
    this.snapshot = next;
    this.persist();
    for (const listener of this.listeners) listener();
    for (const operation of operations)
      this.changes = this.changes
        .then(async () => {
          await this.native(
            operation.name,
            operation.payload,
            operation.sessionId,
          );
        })
        .catch((error) => {
          this.report(error, operation.sessionId);
        });
  };
  newSession = async (workspaceId?: string) => this.openNew(workspaceId);
  /** `leaves`: the conversation `/new` was typed in, whose goal and loops go. */
  private openNew = async (workspaceId?: string, leaves?: string) => {
    workspaceId ??= currentSession(this.snapshot).workspaceId;
    await this.changes;
    if (
      workspaceId &&
      workspaceId !== currentSession(this.snapshot).workspaceId
    ) {
      const session = this.snapshot.sessions.find(
        (row) => row.workspaceId === workspaceId,
      );
      if (!session)
        throw Error(t('open the workspace through the native folder dialog'));
      await this.selectSession(session.id);
    }
    const result = (await this.native(
      'new-session',
      leaves === undefined ? {} : { leaves },
    )) as { sessionId: string };
    const id = result.sessionId;
    const row = this.snapshot.sessions.find((item) => item.id === id);
    // Reused empty session: drop a leftover draft. A new id has none.
    if (
      row &&
      row.draft &&
      !row.messages.some((message) => message.role === 'user')
    ) {
      this.change((state) => {
        const target = state.sessions.find((item) => item.id === id);
        if (
          target &&
          target.draft &&
          !target.messages.some((message) => message.role === 'user')
        )
          target.draft = '';
      });
    }
    return id;
  };
  beginConversation = async (
    input: BeginConversation,
  ): Promise<BeginResult> => {
    const text = input.text.trim();
    if (!text) throw Error(t('prompt is empty'));
    if (input.attachments !== undefined && !Array.isArray(input.attachments))
      throw Error('invalid attachments');
    await this.changes;
    const workspaceId = input.workspaceId || undefined;
    if (workspaceId) {
      const workspace = this.snapshot.workspaces.find(
        (item) => item.id === workspaceId,
      );
      if (!workspace)
        throw Error(t('open the workspace through the native folder dialog'));
      if (workspace.folderProblem)
        throw Error(folderProblemText(workspace.folderProblem, workspace.path));
      if (!workspace.trusted) return { dialog: 'trust' };
    }
    // First commands use exactly the session composer dispatch path. Prepare
    // the owner first, without ever forwarding command text to the model.
    const commandInput = text.startsWith('/') || text.startsWith('!');
    const folded = promptAttachments(text, input.attachments ?? []);
    const result = (await this.native('begin-session', {
      ...(workspaceId ? { workspaceId } : {}),
      ...(input.checkoutId ? { checkoutId: input.checkoutId } : {}),
      ...(input.expectedTargetBranch !== undefined
        ? { expectedTargetBranch: input.expectedTargetBranch }
        : {}),
      ...(input.worktreeBase ? { worktreeBase: input.worktreeBase } : {}),
      text: commandInput ? text : folded.text,
      display: commandInput ? text : folded.display,
      ...(commandInput ? { prepareOnly: true } : {}),
      ...(folded.attachments.length ? { attachments: folded.attachments } : {}),
      ...(commandInput || folded.filesOffset === undefined
        ? {}
        : { filesOffset: folded.filesOffset }),
      ...(input.model ? { modelId: input.model, listed: true } : {}),
      ...(input.effort ? { effort: input.effort } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
    })) as { sessionId: string };
    if (commandInput) {
      this.updateSessionView(result.sessionId, {
        draft: text,
        attachments: input.attachments ?? [],
      });
      const commandResult = await this.send('steering', result.sessionId);
      return { sessionId: result.sessionId, commandResult };
    }
    return { sessionId: result.sessionId };
  };
  selectSession = async (id: string) => {
    await this.changes;
    await this.native('select-session', { id });
  };
  deleteSession = async (id: string, confirmed = false) => {
    await this.changes;
    await this.native('delete-session', { id, confirmed });
  };
  branch = async (messageId: string, kind: 'tree' | 'fork') => {
    const sessionId = this.snapshot.activeSessionId;
    await this.changes;
    await this.native(
      kind === 'tree' ? 'select-branch' : 'fork',
      {
        messageId,
      },
      sessionId,
    );
  };
  answer = async (id: string, revision: number, answer: string) => {
    const item = this.snapshot.interactions.find((row) => row.id === id);
    if (!item) throw Error(t('interaction is no longer available'));
    if (item.kind === 'approval')
      answer =
        answer === 'allow once'
          ? 'approve'
          : answer === 'allow for this session'
            ? 'always'
            : answer;
    await this.native('answer', { id, revision, answer }, item.sessionId);
  };
  request = (
    kind: string,
    payload: Record<string, unknown> = {},
    sourceSessionId?: string,
  ): Promise<unknown> => {
    const owner =
      kind === 'stop-job'
        ? this.snapshot.jobs.find((item) => item.id === payload.id)?.sessionId
        : kind === 'cancel-interaction'
          ? this.snapshot.interactions.find((item) => item.id === payload.id)
              ?.sessionId
          : undefined;
    const sessionId = owner ?? sourceSessionId ?? this.snapshot.activeSessionId;
    if (kind === 'abort' && payload.compactionOperationId === undefined) {
      const compaction = this.snapshot.sessions.find(
        (s) => s.id === sessionId,
      )?.compaction;
      if (compaction?.status === 'running')
        payload = { ...payload, compactionOperationId: compaction.operationId };
    }
    const operation = async () => {
      await this.changes;
      if (
        kind === 'list-external-file-grants' ||
        kind === 'revoke-external-file-grant' ||
        kind === 'plan-usage'
      )
        return this.native(kind, payload, sessionId, false);
      if (kind === 'extension.enabled') {
        if (
          typeof payload.name !== 'string' ||
          typeof payload.enabled !== 'boolean'
        )
          throw Error(t('invalid extension setting'));
        return this.native(
          'save-settings',
          {
            settings: {},
            extensions: [{ name: payload.name, enabled: payload.enabled }],
          },
          sessionId,
          false,
        );
      }
      const names: Record<string, RuntimeCommandName> = {
        checkouts: 'checkouts',
        'checkout-branches': 'checkout-branches',
        'checkout-move-status': 'checkout-move-status',
        'switch-checkout': 'switch-checkout',
        'move-session': 'move-session',
        'list-external-file-grants': 'list-external-file-grants',
        'revoke-external-file-grant': 'revoke-external-file-grant',
        'configure-connection': 'configure',
        'probe-connection': 'probe-connection',
        'chatgpt-sign-in': 'chatgpt-sign-in',
        'chatgpt-connect': 'chatgpt-connect',
        'cancel-interaction': 'answer',
        'run-in-terminal': 'terminal-tab-run',
        'import-native-session': 'import',
        'export-session': 'export',
        'mcp.reload': 'reload',
        'mcp.reload-server': 'mcp-reload-server',
        'mcp.reauthorize-server': 'mcp-reauthorize-server',
        'extensions.reload': 'reload',
        'set-model': 'set-model',
        'set-plan-mode': 'set-plan-mode',
        'set-mode': 'set-mode',
        'revoke-approval': 'revoke-approval',
        'stop-job': 'stop-job',
        abort: 'abort',
        compact: 'compact',
        background: 'background',
        knowledge: 'knowledge',
        logout: 'logout',
        'open-workspace': 'open-workspace',
        'archive-session': 'archive-session',
        'archive-workspace': 'archive-workspace',
        'remove-workspace': 'remove-workspace',
        'set-default-workspace': 'set-default-workspace',
        'set-task-folder': 'set-task-folder',
        reload: 'reload',
        'resume-paused-turn': 'resume-paused-turn',
        'clear-queue': 'clear-queue',
        'edit-queued': 'edit-queued',
        'remove-queued': 'remove-queued',
        'send-queued': 'send-queued',
        'preview-file-undo': 'preview-file-undo',
        'restore-turn-files': 'restore-turn-files',
        'write-file': 'write-file',
        'check-update': 'check-update',
        'dismiss-whats-new': 'dismiss-whats-new',
        'confirm-version-upgrade': 'confirm-version-upgrade',
        'dismiss-version-requirement': 'dismiss-version-requirement',
        'link-opened': 'link-opened',
        'remote-bot': 'remote-bot',
        'hub-connect': 'hub-connect',
        'hub-login': 'hub-login',
        'hub-disconnect': 'hub-disconnect',
        'trust-certificate': 'trust-certificate',
        'discover-models': 'discover-models',
        'launch-options': 'launch-options',
        'trust-workspace': 'trust',
        'save-secret': 'save-secret',
        'remove-secret': 'remove-secret',
        'create-skill': 'create-skill',
      };
      if (kind === 'export-session') {
        const data = (await this.native(
          'export',
          {
            format:
              payload.format === 'json' ? 'jsonl' : (payload.format ?? 'jsonl'),
          },
          sessionId,
        )) as { content: string; name: string };
        return saveExport(data.name, data.content, 'application/x-ndjson');
      }
      if (kind === 'exit') return this.host.windowControl('quit');
      if (kind === 'cancel-interaction') {
        const row = this.snapshot.interactions.find(
          (row) => row.id === payload.id,
        );
        if (!row) throw Error(t('interaction is no longer available'));
        return this.native(
          'answer',
          { ...payload, cancel: true },
          row.sessionId,
        );
      }
      const name = names[kind];
      if (!name) throw Error(t('{kind} is not connected yet', { kind }));
      return this.native(
        name,
        payload,
        sessionId,
        kind !== 'remote-bot' &&
          kind !== 'hub-connect' &&
          kind !== 'hub-login' &&
          kind !== 'hub-disconnect' &&
          kind !== 'trust-certificate',
      );
    };
    const result = operation();
    if (
      ![
        'extension.enabled',
        'checkouts',
        'checkout-branches',
        'checkout-move-status',
        'switch-checkout',
        'move-session',
        'list-external-file-grants',
        'revoke-external-file-grant',
        'plan-usage',
        'run-in-terminal',
        'remote-bot',
        'hub-connect',
        'hub-disconnect',
        'trust-certificate',
      ].includes(kind)
    )
      void result.catch((error) => this.report(error, sessionId));
    return result;
  };
  send = async (
    kind: 'steering' | 'follow-up' | 'now' = 'steering',
    sessionId = this.snapshot.activeSessionId,
  ): Promise<CommandResult> => {
    await this.changes;
    const session = this.snapshot.sessions.find(
      (item) => item.id === sessionId,
    );
    if (!session) throw Error(t('session not found'));
    const raw = session.draft.trim();
    if (raw === '/') {
      this.updateSessionView(session.id, { draft: '' });
      return { page: 'help' };
    }
    if (raw.startsWith('!')) {
      await this.native(
        'shell',
        {
          command: raw.replace(/^!!?/, ''),
          quiet: raw.startsWith('!!'),
          returnOnStart: true,
        },
        session.id,
      );
      this.change((state) => {
        const target = state.sessions.find((item) => item.id === session.id);
        if (target?.draft === session.draft) target.draft = '';
      });
      return {};
    }
    const slash = parseSlash(
      raw,
      new Set(this.snapshot.commands.map((item) => item.name)),
    );
    if (slash) {
      const taken = commandAttachments(
        slash.name,
        slash.args,
        session.attachments,
      );
      // Said here, with the line and the files left where they are
      if (taken?.refused)
        return {
          notice: t(
            'a loop takes no attached files ({names}) · name a file of the folder with @ in its text',
            { names: taken.refused.join(', ') },
          ),
        };
      this.change((state) => {
        const target = state.sessions.find((item) => item.id === session.id);
        if (target?.draft === session.draft) target.draft = '';
      });
      try {
        const result = await this.command(
          slash.name,
          taken?.args ?? slash.args,
          session.id,
          undefined,
          taken?.given,
        );
        if (taken) this.dropAttachments(session.id, session.attachments);
        return result;
      } catch (error) {
        // The words of a refused goal go back to the box, unless others are there by now
        if (
          (error instanceof SessionActionError &&
            error.code === GOAL_TEXT_REFUSED) ||
          (slash.name === 'goal' && holdsWords(slash.args)) ||
          taken
        )
          this.change((state) => {
            const target = state.sessions.find(
              (item) => item.id === session.id,
            );
            if (target && !target.draft) target.draft = session.draft;
          });
        throw error;
      }
    }
    if (commandWord(raw)) {
      const word = commandWord(raw);
      const off = this.turnedOffExtension(word);
      if (off) {
        this.change((state) => {
          const target = state.sessions.find((item) => item.id === session.id);
          if (target?.draft === session.draft) target.draft = '';
        });
        return {
          notice: t(
            'unknown command /{name} · turn it on with /extensions enable {extension}',
            { name: word, extension: off },
          ),
        };
      }
      return {
        notice: t('unknown command /{name}', { name: word }),
      };
    }
    if (!raw && !session.attachments.length) {
      const last = session.queue.at(-1);
      if (kind === 'now' && last)
        await this.native('send-queued', { id: last.id }, session.id);
      return {};
    }
    const folded = promptAttachments(raw, session.attachments);
    const payload = {
      ...folded,
      kind,
    };
    await this.native('prompt', payload, session.id);
    this.change((state) => {
      const item = state.sessions.find((item) => item.id === session.id);
      if (item?.draft === session.draft) item.draft = '';
    });
    this.dropAttachments(session.id, session.attachments);
    return {};
  };
  /** What was sent leaves the box; what was added meanwhile stays. */
  private dropAttachments(id: string, sent: readonly Attachment[]): void {
    const gone = new Set(sent.map((attachment) => attachment.id));
    if (!gone.size) return;
    this.change((state) => {
      const item = state.sessions.find((item) => item.id === id);
      if (item)
        item.attachments = item.attachments.filter(
          (attachment) => !gone.has(attachment.id),
        );
    });
  }
  runSkill = async (
    input: { name: string; text: string; display: string },
    sessionId = this.snapshot.activeSessionId,
  ): Promise<void> => {
    await this.changes;
    const session = this.snapshot.sessions.find(
      (item) => item.id === sessionId,
    );
    if (!session) throw Error(t('session not found'));
    const loaded = (await this.native(
      'load-skill',
      { name: input.name },
      session.id,
    )) as { name: string; content: string };
    const folded = promptAttachments(input.text, [
      {
        id: crypto.randomUUID(),
        name: loaded.name,
        kind: 'skill',
        content: loaded.content,
      },
    ]);
    await this.native(
      'prompt',
      {
        text: folded.text,
        display: input.display,
        attachmentOffset: folded.attachmentOffset,
        filesOffset: folded.filesOffset,
        kind: 'steering',
        attachments: folded.attachments,
      },
      session.id,
    );
  };
  command = async (
    name: string,
    args = '',
    sessionId = this.snapshot.activeSessionId,
    goal?: Parameters<RuntimePort['command']>[3],
    given?: GivenFiles,
  ): Promise<CommandResult> => {
    const opening = (parseSlash('/' + name)?.name ?? name) === 'new';
    // Before the awaits, so keys during the native round-trip are kept.
    if (opening) armComposerFocus();
    try {
      return await this.dispatchCommand(name, args, sessionId, goal, given);
    } catch (error) {
      if (opening) cancelComposerFocus();
      throw error;
    }
  };
  private dispatchCommand = async (
    name: string,
    args = '',
    sessionId = this.snapshot.activeSessionId,
    goal?: Parameters<RuntimePort['command']>[3],
    given?: GivenFiles,
  ): Promise<CommandResult> => {
    await this.changes;
    name = parseSlash('/' + name)?.name ?? name;
    const session = this.snapshot.sessions.find(
      (item) => item.id === sessionId,
    );
    if (!session) throw Error(t('session not found'));
    const native = (
      name: RuntimeCommandName,
      payload: Record<string, unknown> = {},
    ) => this.native(name, payload, session.id);
    if (name === 'new') {
      await this.openNew(session.workspaceId, session.id);
      return { openSession: true, focusComposer: true };
    }
    if (name === 'resume' && args) {
      const visible = this.snapshot.sessions.filter(sessionHasContent);
      const target =
        visible.find((s) => s.id === args || s.id.endsWith(args)) ??
        visible[Number(args) - 1];
      if (!target) throw Error(t('session not found'));
      await this.selectSession(target.id);
      return { openSession: true };
    }
    if (name === 'resume') return { page: 'sessions' };
    if (name === 'continue') {
      if (!this.snapshot.previousSessionId)
        return { notice: t('no previous session') };
      await this.selectSession(this.snapshot.previousSessionId);
      return { openSession: true };
    }
    if (name === 'name' && args) {
      await native('rename-session', { title: args });
      return {};
    }
    if (name === 'clone') {
      await native('clone');
      return { openSession: true };
    }
    if (name === 'plan') {
      await native('set-plan-mode', {
        enabled:
          args === 'on' ? true : args === 'off' ? false : !session.readOnly,
      });
      return {};
    }
    if (name === 'yolo') {
      await native('set-auto', {
        enabled: args === 'off' ? false : args === 'on' ? true : !session.auto,
      });
      return {};
    }
    if (name === 'mode') {
      const mode = parseMode(args, sessionMode(session));
      if (!mode)
        return { notice: t('choose manual, accept-edits, plan or auto') };
      await native('set-mode', { mode });
      return {};
    }
    if (['thinking', 'details'].includes(name) && !args) {
      this.change((s) => {
        const target = s.sessions.find((item) => item.id === session.id);
        if (!target) return;
        if (name === 'thinking') target.showThinking = !target.showThinking;
        else target.expandTools = !target.expandTools;
      });
      return {};
    }
    if (['effort', 'thinking'].includes(name) && args) {
      if (args !== 'default' && !(EFFORTS as string[]).includes(args))
        throw Error(t('unknown thinking depth'));
      if (!modelEfforts(this.snapshot.models, session.model).length)
        return { notice: t('this model has no selectable thinking depth') };
      await native('set-effort', { effort: args });
      return {};
    }
    if (name === 'models' && args) {
      await native('set-model', { modelId: args, listed: false });
      return {};
    }
    if (name === 'themes' && args) {
      this.change((s) => {
        s.settings.theme = args as WorkbenchSnapshot['settings']['theme'];
      });
      return {};
    }
    if (name === 'skill' && args) {
      const result = (await native('load-skill', {
        name: args.split(/\s/)[0],
      })) as { name: string; content: string };
      this.change((s) => {
        const target = s.sessions.find((item) => item.id === session.id);
        if (!target || target.lifecycle === 'deleting') return;
        target.attachments.push({
          id: crypto.randomUUID(),
          name: result.name,
          kind: 'skill',
          content: result.content,
        });
      });
      return { notice: t('skill added to the next message') };
    }
    if (name === 'undo' || name === 'redo') {
      this.change((s) => {
        const item = s.sessions.find((row) => row.id === session.id);
        if (!item) return;
        if (name === 'redo') {
          const previous = item.undoStack.pop();
          if (previous) item.hiddenIds = previous;
        } else {
          const visible = visibleMessages(item);
          const index = visible.findLastIndex((m) => m.role === 'user');
          if (index >= 0) {
            item.undoStack.push([...item.hiddenIds]);
            item.hiddenIds.push(...visible.slice(index).map((m) => m.id));
          }
        }
      });
      return {
        notice:
          name === 'undo'
            ? t('last turn hidden; saved history and files remain')
            : t('transcript restored'),
      };
    }
    if (name === 'approvals' && args.startsWith('revoke ')) {
      const rule = this.snapshot.approvalRules.filter(
        (r) => r.sessionId === session.id,
      )[Number(args.slice(7)) - 1];
      if (!rule) throw Error(t('rule not found'));
      await native('revoke-approval', { ruleId: rule.id });
      return { page: 'approvals' };
    }
    if (name === 'logout') {
      await native('logout');
      return { dialog: 'connect' };
    }
    if (
      name === 'reload' ||
      (['mcp', 'extensions'].includes(name) && args === 'reload')
    ) {
      await native('reload');
      return { notice: t('Circle integrations reloaded') };
    }
    if (name === 'goal' || name === 'loop') {
      const result = (await native('session-automation', {
        name,
        args,
        ...(goal ? { goal } : {}),
        ...(given ?? {}),
      })) as {
        notice: AutomationNotice;
      };
      return {
        notice: desktopAutomationText(result.notice),
        automationNotice: result.notice,
      };
    }
    // As the terminal's /queue does, an empty queue is said rather than opened.
    if (name === 'queue')
      return session.queue.length
        ? { openQueue: true }
        : { notice: t('no queued messages') };
    if (name === 'jobs') return { panel: 'jobs', selection: args };
    // A workflow run is a background job: its progress is its job's
    if (name === 'workflows') return { panel: 'jobs' };
    if (name === 'terminals') return { panel: 'terminal', selection: args };
    if (name === 'usage') return { panel: 'overview', selection: 'usage' };
    // The bridge is Circle's own listener in the terminal: the window has no
    // editor of that kind to open or close.
    if (name === 'bridge')
      return {
        notice: t(
          'the editor bridge is the terminal’s · run /bridge start in circle',
        ),
      };
    // The window reads MEMORY.md into every prompt; a line is written by the
    // terminal's /memory add, or by the person in the file itself.
    if (name === 'knowledge') return { page: 'knowledge' };
    if (name === 'memory') {
      if (
        !args.trim() ||
        /^(team|personal|loaded|refresh|write|edit|enable|disable|delete)(?:\s|$)/.test(
          args.trim(),
        )
      )
        return { page: 'memory' };
      const note = args
        .trim()
        .replace(/^add\s+(account\s+)?/, '')
        .trim();
      return {
        notice: note
          ? t(
              'add this line to MEMORY.md, and the next session reads it: {line}',
              { line: entryLine(today(), note) },
            )
          : t(
              'memory lives in MEMORY.md · the next session reads what that file holds',
            ),
      };
    }
    // The window shows the subagents of this conversation; the folder definitions it
    // cannot list yet are the terminal's /agents.
    if (name === 'agents')
      return {
        panel: 'agents',
        notice: t(
          'subagents of this conversation · file definitions: /agents in the terminal',
        ),
      };
    // The application undoes a turn's files from that message, not from the composer.
    if (name === 'rewind')
      return { notice: t('undo files from the message that changed them') };
    if (name === 'copy') return { effect: 'copy' };
    if (name === 'import') return { effect: 'import' };
    if (name === 'init') {
      await native('init');
      return {};
    }
    if (name === 'share' || name === 'unshare') {
      const data = (await native(name)) as { path: string };
      return {
        notice:
          name === 'share'
            ? t('local share saved · {path}', { path: data.path })
            : t('local share removed'),
      };
    }
    if (this.snapshot.commands.some((command) => command.name === name)) {
      await native('custom-command', { name, args });
      return {};
    }
    // Compaction runs at once, as /compact does in the terminal: what follows the command
    // is what the summary should keep, and its progress shows under the message box
    if (name === 'compact') {
      await native('compact', { hint: args.trim() });
      return {};
    }
    // The folder comes from the system's own dialog: a path typed here names nothing
    if (name === 'cd') return { dialog: 'move-session' };
    const dialogs: Record<string, CommandResult['dialog']> = {
      login: 'connect',
      trust: 'trust',
      name: 'rename',
      session: 'session',
      tree: 'tree',
      fork: 'fork',
      export: 'export',
      share: 'export',
      unshare: 'export',
      editor: 'editor',
      exit: 'exit',
      hotkeys: 'hotkeys',
    };
    if (dialogs[name]) return { dialog: dialogs[name], selection: args };
    const pages: Record<string, CommandResult['page']> = {
      help: 'help',
      settings: 'settings',
      themes: 'appearance',
      variables: 'variables',
      secrets: 'variables',
      // The hooks group lists each hook and the files that wait for approval.
      hooks: 'hooks',
      mcp: 'mcp',
      extensions: 'extensions',
      approvals: 'approvals',
      models: 'models',
      effort: 'models',
      skill: 'skills',
    };
    if (pages[name]) return { page: pages[name] };
    if (!BUILTIN_SLASH.some((item) => item.name === name)) {
      const off = this.turnedOffExtension(name);
      return {
        notice: off
          ? t(
              'unknown command /{name} · turn it on with /extensions enable {extension}',
              { name, extension: off },
            )
          : t('unknown command /{name}', { name }),
      };
    }
    throw Error(t('/{name} is not connected yet', { name }));
  };
  reset = () => {
    throw Error(t('live sessions are managed through the sessions page'));
  };
  private turnedOffExtension(name: string): string | undefined {
    return this.snapshot.extensions.find(
      (item) => !item.enabled && item.declaredCommands?.includes(name),
    )?.name;
  }
}

import {
  BUILTIN_SLASH,
  closeMatch,
  commandWord,
  parseSlash,
} from '../../../../src/tui/slash_commands.ts';
import { entryLine, today } from '../../../../src/memory_line.ts';
import type {
  BeginResult,
  CommandResult,
  Attachment,
  Effort,
  Message,
  RuntimePort,
  Session,
  SessionMode,
  WorkbenchSnapshot,
  Workspace,
} from './types.ts';
import { createFixtures } from '../preview/fixtures.ts';
import { t } from '../i18n/index.ts';
import { fallbackTitle, titleWorthy } from '../../../../src/session_title.ts';
import { armComposerFocus, cancelComposerFocus } from './composer-focus.ts';
/** A session's title; the core's placeholder for an untitled one reads in the interface language. */
export const sessionTitle = (title: string) =>
  title === 'new session' ? t('new session') : title;
/** An empty placeholder is not a saved conversation. It stays out of the lists. */
export function sessionListed(session: Session): boolean {
  if (session.messages.some((message) => message.role === 'user')) return true;
  return session.title !== 'new session' && session.title !== '';
}
export const STORAGE_KEY = 'circle.workbench.preview.v1';
export const EFFORTS: Effort[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];
export function modelEfforts(
  models: WorkbenchSnapshot['models'],
  id: string,
): Effort[] {
  return models.find((model) => model.id === id)?.effortLevels ?? EFFORTS;
}
/**
 * The models that alt+m goes through: those a person chose or, while nobody has, all but those
 * that train on what they are sent. A key pressed in passing brings nobody to one of them.
 */
export function cycledModels({
  models,
  settings: { enabledModels },
}: Pick<WorkbenchSnapshot, 'models' | 'settings'>): string[] {
  return enabledModels.length
    ? enabledModels
    : models.filter((model) => !model.training).map(({ id }) => id);
}
/** Whether a search means a model: each of its words stands somewhere in what the model is called. */
export function matchesModel(
  query: string,
  ...called: (string | undefined)[]
): boolean {
  const text = called.filter(Boolean).join(' ').toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}
export const MODES: SessionMode[] = ['manual', 'accept-edits', 'plan', 'auto'];
/** The session's approval mode; older snapshots only had the plan and auto flags. */
export const sessionMode = (session: Session): SessionMode =>
  session.mode ??
  (session.readOnly ? 'plan' : session.auto ? 'auto' : 'manual');
export const nextMode = (mode: SessionMode): SessionMode =>
  MODES[(MODES.indexOf(mode) + 1) % MODES.length]!;
/**
 * Text files are inlined in the prompt. Pictures and PDFs stay attachments.
 * `display` is what the person typed, without the inlined files.
 */
export function promptAttachments(
  text: string,
  attachments: readonly Attachment[],
): {
  text: string;
  display: string;
  attachments: Attachment[];
  attachmentOffset?: number;
  /** Where the files and skills begin: pasted text before them is the person's own words. */
  filesOffset?: number;
} {
  const copied = attachments.filter(
    (item) => !['image', 'document'].includes(item.kind),
  );
  const media = attachments.filter((item) =>
    ['image', 'document'].includes(item.kind),
  );
  const fold = (items: readonly Attachment[]) =>
    items
      .map(
        (item) =>
          `\n\n<attachment name=${JSON.stringify(item.name)}>\n${item.content}\n</attachment>`,
      )
      .join('');
  const words = text + fold(copied.filter((item) => item.kind === 'paste'));
  const prompt = words + fold(copied.filter((item) => item.kind !== 'paste'));
  return {
    text: prompt || (attachments.length ? 'See the attached files.' : ''),
    display: text,
    attachments: media,
    ...(copied.length
      ? { attachmentOffset: text.length, filesOffset: words.length }
      : {}),
  };
}
export function parseMode(args: string, current: SessionMode) {
  const word = args
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (!word) return nextMode(current);
  if (word === 'yolo') return 'auto';
  return MODES.includes(word as SessionMode) ? (word as SessionMode) : null;
}
export const COMMAND_UI: Record<string, string> = {
  help: 'help',
  hotkeys: 'hotkeys',
  login: 'connect',
  logout: 'connect',
  init: 'request',
  trust: 'trust',
  settings: 'settings',
  themes: 'appearance',
  variables: 'variables',
  secrets: 'variables',
  hooks: 'hooks',
  mcp: 'mcp',
  bot: 'remote-bot',
  knowledge: 'knowledge',
  extensions: 'extensions',
  approvals: 'approvals',
  jobs: 'jobs',
  queue: 'queue',
  goal: 'request',
  loop: 'request',
  workflows: 'jobs',
  terminals: 'terminal',
  new: 'sessions',
  resume: 'sessions',
  continue: 'sessions',
  cd: 'move-session',
  name: 'rename',
  session: 'session',
  models: 'models',
  usage: 'overview',
  compact: 'compact',
  plan: 'mode',
  mode: 'mode',
  skill: 'skills',
  tree: 'tree',
  fork: 'fork',
  clone: 'sessions',
  bridge: 'transcript',
  memory: 'memory',
  agents: 'transcript',
  undo: 'transcript',
  redo: 'transcript',
  rewind: 'file-undo',
  thinking: 'transcript',
  effort: 'models',
  details: 'transcript',
  copy: 'copy',
  export: 'export',
  import: 'import',
  share: 'export',
  unshare: 'export',
  editor: 'editor',
  reload: 'request',
  yolo: 'mode',
  exit: 'exit',
};
export function currentSession(snapshot: WorkbenchSnapshot): Session {
  return (
    snapshot.sessions.find(
      (session) => session.id === snapshot.activeSessionId,
    ) ?? snapshot.sessions[0]!
  );
}
export function branchMessages(session: Session): Message[] {
  const messages = new Map(
    session.messages.map((message) => [message.id, message]),
  );
  const result: Message[] = [];
  const seen = new Set<string>();
  let id = session.leafId;
  while (id && !seen.has(id)) {
    seen.add(id);
    const message = messages.get(id);
    if (!message) break;
    result.push(message);
    id = message.parentId;
  }
  return result.reverse();
}
export function visibleMessages(session: Session) {
  const hidden = new Set(session.hiddenIds);
  if (session.branchIds) {
    const branch = new Set(session.branchIds);
    // What the window answered to a command is on no branch: it shows with the row it followed
    const shown = (message: Message) =>
      branch.has(message.id) ||
      (message.id.startsWith('command-') &&
        (message.parentId === null || branch.has(message.parentId)));
    return session.messages.filter(
      (message) => shown(message) && !hidden.has(message.id),
    );
  }
  return branchMessages(session).filter((message) => !hidden.has(message.id));
}
export function sessionText(session: Session) {
  return visibleMessages(session)
    .map(
      (message) =>
        `## ${message.role}\n\n${message.text}${message.tool ? '\n\n' + JSON.stringify({ input: message.tool.input, output: message.tool.output }, null, 2) : ''}`,
    )
    .join('\n\n');
}
function freshSession(
  snapshot: WorkbenchSnapshot,
  workspaceId: string,
): Session {
  return {
    id: crypto.randomUUID(),
    title: 'new session',
    workspaceId,
    model: snapshot.settings.defaultModel,
    effort: snapshot.settings.defaultEffort,
    draft: '',
    messages: [],
    leafId: null,
    hiddenIds: [],
    undoStack: [],
    attachments: [],
    queue: [],
    state: 'idle',
    readOnly: false,
    auto: false,
    showThinking: !snapshot.settings.hideThinking,
    expandTools: false,
    todos: [],
    pinned: false,
    shared: false,
    updatedAt: 'now',
  };
}
interface StoragePort {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}
/** The preview as it was stored, when it can be read. */
function storedPreview(storage?: StoragePort): WorkbenchSnapshot | undefined {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const data = JSON.parse(raw);
    if (
      data.version === 1 &&
      [
        'sessions',
        'workspaces',
        'files',
        'jobs',
        'agents',
        'interactions',
        'requests',
        'skills',
        'models',
        'mcp',
        'extensions',
        'commands',
        'approvalRules',
        'uiPlugins',
      ].every((key) => Array.isArray(data[key])) &&
      data.sessions.length &&
      data.settings
    )
      return data as WorkbenchSnapshot;
  } catch {
    /* Fall back to isolated sample data. */
  }
  return undefined;
}
/** What the preview never keeps across a load: auto mode, hidden messages, undo. */
function fresh(snapshot: WorkbenchSnapshot): WorkbenchSnapshot {
  for (const session of snapshot.sessions) {
    session.auto = false;
    session.hiddenIds = [];
    session.undoStack = [];
  }
  return snapshot;
}
/** A browser-only model for exercising UI behavior. It never runs the Circle runtime. */
export class PreviewRuntime implements RuntimePort {
  readonly mode = 'preview' as const;
  presentationEpoch = 0;
  private snapshot: WorkbenchSnapshot;
  private listeners = new Set<() => void>();
  private storage?: StoragePort;
  constructor(storage?: StoragePort) {
    this.storage = storage;
    this.snapshot = fresh(storedPreview(storage) ?? createFixtures());
  }
  // Another window wrote the preview: a window that only reads it shows it as it is now.
  storageChanged = (key: string | null) => {
    if (key !== null && key !== STORAGE_KEY) return;
    const value = storedPreview(this.storage);
    if (!value) return;
    this.snapshot = fresh(value);
    for (const listener of this.listeners) listener();
  };
  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  updateSessionView = (
    sessionId: string,
    patch: import('./types').SessionViewPatch,
  ): boolean => {
    if (!this.snapshot.sessions.some((session) => session.id === sessionId))
      return false;
    const allowed = [
      'draft',
      'attachments',
      'hiddenIds',
      'undoStack',
      'showThinking',
      'expandTools',
      'pinned',
      'shared',
      'presentation',
    ];
    if (
      !patch ||
      typeof patch !== 'object' ||
      Array.isArray(patch) ||
      Object.keys(patch).some((key) => !allowed.includes(key))
    )
      throw Error('use a native session operation');
    this.change((snapshot) => {
      const session = snapshot.sessions.find((item) => item.id === sessionId);
      if (session) Object.assign(session, structuredClone(patch));
    });
    return true;
  };
  /** A command's one-line answer stays where it was asked, as in the live window. */
  appendNotice = (
    sessionId: string,
    text: string,
    automationNotice?: Message['automationNotice'],
  ): void => {
    if (!text) return;
    this.change((state) => {
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session) return;
      const head = session.messages.at(-1);
      session.messages.push({
        id: `command-${crypto.randomUUID()}`,
        ...(automationNotice ? { automationNotice } : {}),
        parentId: head?.id ?? null,
        role: 'notice',
        text,
        at: new Date().toISOString(),
      });
    });
  };
  change = (update: (draft: WorkbenchSnapshot) => void) => {
    const next = structuredClone(this.snapshot);
    update(next);
    this.snapshot = next;
    let storageError = false;
    try {
      this.storage?.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      storageError = true;
    }
    for (const listener of this.listeners) listener();
    if (storageError)
      throw Error('local storage is full; changes are only kept in this tab');
  };
  newSession = (workspaceId = currentSession(this.snapshot).workspaceId) => {
    const current = currentSession(this.snapshot);
    if (
      current.workspaceId === workspaceId &&
      current.title === 'new session' &&
      !current.messages.some((message) => message.role === 'user') &&
      !current.archivedAt
    ) {
      // Same empty session. A leftover draft is not a new message.
      if (current.draft) {
        this.change((state) => {
          const session = state.sessions.find((item) => item.id === current.id);
          if (
            session &&
            !session.messages.some((message) => message.role === 'user')
          )
            session.draft = '';
        });
      }
      return current.id;
    }
    const session = freshSession(this.snapshot, workspaceId);
    this.change((state) => {
      state.previousSessionId = state.activeSessionId;
      state.activeSessionId = session.id;
      state.sessions = state.sessions.filter(
        (item) => item.id === session.id || sessionListed(item),
      );
      state.sessions.unshift(session);
    });
    return session.id;
  };
  beginConversation = (input: {
    workspaceId?: string | null;
    text: string;
    model?: string;
    effort?: Effort;
    mode?: SessionMode;
    attachments?: Attachment[];
  }): BeginResult => {
    const text = input.text.trim();
    if (!text) throw Error('prompt is empty');
    if (
      input.attachments !== undefined &&
      (!Array.isArray(input.attachments) || input.attachments.length > 16)
    )
      throw Error('invalid attachments');
    if (
      input.effort !== undefined &&
      input.effort !== 'default' &&
      !EFFORTS.includes(input.effort)
    )
      throw Error('unknown thinking depth');
    if (input.mode !== undefined && !MODES.includes(input.mode))
      throw Error('invalid mode');
    let workspace = input.workspaceId
      ? this.snapshot.workspaces.find((item) => item.id === input.workspaceId)
      : this.snapshot.workspaces.find((item) => item.kind === 'scratch');
    if (input.workspaceId && !workspace) throw Error('workspace not found');
    if (workspace && !workspace.trusted) return { dialog: 'trust' };
    let created: Workspace | undefined;
    if (!workspace) {
      created = {
        id: crypto.randomUUID(),
        name: 'unscoped',
        path: 'unscoped',
        branch: '',
        trusted: true,
        kind: 'scratch',
        origin: 'preview',
        instructions: [],
      };
      workspace = created;
    }
    const session = freshSession(this.snapshot, workspace.id);
    const message: Message = {
      id: crypto.randomUUID(),
      parentId: null,
      role: 'user',
      text,
      at: new Date().toISOString(),
      ...(input.attachments?.length
        ? { attachments: structuredClone(input.attachments) }
        : {}),
    };
    const commandInput = text.startsWith('/') || text.startsWith('!');
    if (commandInput) {
      session.draft = text;
      session.attachments = structuredClone(input.attachments ?? []);
    } else {
      session.messages = [message];
      session.leafId = message.id;
      session.title = text.split('\n')[0]!.slice(0, 60);
      session.state = 'waiting';
    }
    if (input.model) session.model = input.model;
    if (input.effort) session.effort = input.effort;
    if (input.mode) {
      session.mode = input.mode;
      session.readOnly = input.mode === 'plan';
      session.auto = input.mode === 'auto';
    }
    this.change((state) => {
      if (created && !state.workspaces.some((item) => item.id === created.id))
        state.workspaces.push(created);
      state.previousSessionId = state.activeSessionId;
      state.activeSessionId = session.id;
      state.sessions.unshift(session);
    });
    if (commandInput) {
      const commandResult = this.send();
      return { sessionId: session.id, commandResult };
    }
    return { sessionId: session.id };
  };
  selectSession = (id: string) => {
    if (id === this.snapshot.activeSessionId) return;
    if (!this.snapshot.sessions.some((session) => session.id === id))
      throw Error('session not found');
    this.change((state) => {
      state.previousSessionId = state.activeSessionId;
      state.activeSessionId = id;
      state.sessions = state.sessions.filter(
        (item) => item.id === id || sessionListed(item),
      );
    });
  };
  deleteSession = (id: string) => {
    if (id === this.snapshot.activeSessionId)
      throw Error('the open session cannot be deleted');
    this.change((state) => {
      state.sessions = state.sessions.filter((session) => session.id !== id);
      if (state.previousSessionId === id) state.previousSessionId = null;
    });
  };
  request = (kind: string, payload: Record<string, unknown> = {}) => {
    const id = crypto.randomUUID();
    this.change((state) => {
      state.requests.unshift({
        id,
        kind,
        sessionId: state.activeSessionId,
        payload: structuredClone(payload),
        at: new Date().toISOString(),
        status: 'not sent',
      });
      if (
        kind === 'extension.enabled' &&
        typeof payload.name === 'string' &&
        typeof payload.enabled === 'boolean'
      ) {
        const extension = state.extensions.find(
          (item) => item.name === payload.name,
        );
        if (extension) extension.enabled = payload.enabled;
      }
      // Stopping one agent of a workflow's run leaves its job as it is
      if (kind === 'stop-job' && payload.agent === undefined) {
        const job = state.jobs.find((item) => item.id === payload.id);
        if (job) job.stopRequested = true;
      }
    });
    return id;
  };
  runSkill = async (input: {
    name: string;
    text: string;
    display: string;
  }): Promise<void> => {
    // The preview runs no model: the request is recorded, as every other action is.
    this.request('load-skill', { name: input.name });
    this.request('prompt', { text: input.text, display: input.display });
  };
  send = (
    kind: 'steering' | 'follow-up' | 'now' = 'steering',
  ): CommandResult => {
    const session = currentSession(this.snapshot);
    const text = session.draft;
    if (!text.trim()) return {};
    const word = commandWord(text);
    if (word) {
      const parsed = parseSlash(
        text,
        new Set(this.snapshot.commands.map((item) => item.name)),
      );
      if (!parsed) {
        const hint = closeMatch(
          word,
          BUILTIN_SLASH.map((item) => item.name),
        );
        return {
          notice: `unknown command /${word}${hint ? `; did you mean /${hint}?` : ''}`,
        };
      }
      this.change((state) => {
        currentSession(state).draft = '';
      });
      return this.command(parsed.name, parsed.args);
    }
    if (text === '/') return { page: 'help' };
    if (text.startsWith('!')) {
      this.request('execute', { command: text.slice(1) });
      this.change((state) => {
        currentSession(state).draft = '';
      });
      return { notice: 'shell request recorded; no command was executed' };
    }
    const workspace = this.snapshot.workspaces.find(
      (item) => item.id === session.workspaceId,
    );
    if (!workspace?.trusted) return { dialog: 'trust' };
    this.change((state) => {
      const target = currentSession(state);
      if (target.state === 'waiting') {
        if (target.queue.length >= 10)
          throw Error(t('up to 10 messages can be queued'));
        target.queue.push({
          id: crypto.randomUUID(),
          text,
          kind: kind === 'now' ? 'steering' : kind,
        });
      } else {
        const message: Message = {
          id: crypto.randomUUID(),
          parentId: target.leafId,
          role: 'user',
          text,
          at: new Date().toISOString(),
          attachments: structuredClone(target.attachments),
        };
        target.messages.push(message);
        target.leafId = message.id;
        target.hiddenIds = [];
        if (target.title === 'new session' && !titleWorthy(text))
          target.title = fallbackTitle(text);
        target.state = 'waiting';
      }
      target.draft = '';
      target.updatedAt = 'now';
    });
    return {
      notice:
        session.state === 'waiting'
          ? `${kind} saved locally; runtime not connected`
          : 'message saved; runtime not connected',
    };
  };
  branch = (messageId: string, kind: 'tree' | 'fork') => {
    const session = currentSession(this.snapshot);
    const message = session.messages.find((item) => item.id === messageId);
    if (!message) throw Error('message not found');
    if (kind === 'fork' && message.role !== 'user')
      throw Error('choose a user message to fork');
    if (kind === 'tree') {
      this.change((state) => {
        const target = currentSession(state);
        target.leafId = messageId;
        target.hiddenIds = [];
        target.undoStack = [];
        target.state = 'paused';
      });
      this.request('select-branch', { messageId });
    } else {
      const path = branchMessages({ ...session, leafId: message.parentId });
      const next = freshSession(this.snapshot, session.workspaceId);
      Object.assign(next, {
        title: `fork · ${session.title}`,
        messages: structuredClone(path),
        leafId: path.at(-1)?.id ?? null,
        draft: message.text,
        attachments: structuredClone(session.attachments),
        model: session.model,
        effort: session.effort,
      });
      this.change((state) => {
        state.previousSessionId = state.activeSessionId;
        state.activeSessionId = next.id;
        state.sessions.unshift(next);
      });
    }
  };
  answer = (id: string, revision: number, answer: string) => {
    const item = this.snapshot.interactions.find(
      (interaction) => interaction.id === id,
    );
    if (!item || item.revision !== revision || item.status !== 'pending')
      throw Error('this request has changed or was already answered');
    const safeAnswer =
      item.kind === 'secret' ? 'secret input discarded by preview' : answer;
    this.change((state) => {
      const interaction = state.interactions.find(
        (candidate) => candidate.id === id,
      )!;
      interaction.status = 'recorded';
      interaction.decision = safeAnswer;
      if (answer === 'allow for this session' && item.kind === 'approval')
        state.approvalRules.push({
          id: crypto.randomUUID(),
          sessionId: item.sessionId,
          kind: 'command',
          description: item.command ?? item.tool ?? item.title,
        });
    });
    this.request('interaction-response', {
      requestId: id,
      revision,
      answer: safeAnswer,
    });
  };
  command = (rawName: string, args = ''): CommandResult => {
    const parsed = parseSlash('/' + rawName);
    const name = parsed?.name ?? rawName;
    const session = currentSession(this.snapshot);
    const busy = session.state === 'waiting';
    const waitCommands = new Set([
      'new',
      'continue',
      'clone',
      'fork',
      'compact',
      'models',
      'effort',
      'reload',
      'init',
    ]);
    if (
      busy &&
      (waitCommands.has(name) ||
        (name === 'skill' && !!args) ||
        (['mcp', 'extensions'].includes(name) && args === 'reload'))
    )
      return {
        notice: 'wait for the current turn, or pause the local conversation',
      };
    // Compaction runs at once; the preview has no runtime to summarize with
    if (name === 'compact') {
      this.request('compact', { hint: args.trim() });
      return { notice: t('compaction requested; raw history is unchanged') };
    }
    const dialogs: Record<string, CommandResult['dialog']> = {
      hotkeys: 'hotkeys',
      login: 'connect',
      name: 'rename',
      session: 'session',
      tree: 'tree',
      fork: 'fork',
      export: 'export',
      share: 'export',
      editor: 'editor',
      trust: 'trust',
      cd: 'move-session',
      exit: 'exit',
    };
    if (name === 'new') {
      armComposerFocus();
      try {
        this.newSession();
      } catch (error) {
        cancelComposerFocus();
        throw error;
      }
      return { openSession: true, focusComposer: true };
    }
    if (name === 'resume') {
      const sessions = this.snapshot.sessions;
      const found = args
        ? /^\d+$/.test(args)
          ? sessions[Number(args) - 1]
          : sessions.find((item) => item.id.endsWith(args))
        : undefined;
      if (found) {
        this.selectSession(found.id);
        return { openSession: true };
      }
      return {
        page: 'sessions',
        notice: args ? 'session not found' : undefined,
      };
    }
    if (name === 'continue') {
      if (this.snapshot.previousSessionId)
        this.selectSession(this.snapshot.previousSessionId);
      return { openSession: true };
    }
    if (name === 'clone') {
      const next = freshSession(this.snapshot, session.workspaceId);
      Object.assign(next, {
        title: `copy · ${session.title}`,
        messages: structuredClone(branchMessages(session)),
        leafId: session.leafId,
        attachments: structuredClone(session.attachments),
        model: session.model,
        effort: session.effort,
      });
      this.change((state) => {
        state.previousSessionId = state.activeSessionId;
        state.activeSessionId = next.id;
        state.sessions.unshift(next);
      });
      return { openSession: true };
    }
    if (name === 'name' && args.trim()) {
      this.change((state) => {
        currentSession(state).title = args.trim().slice(0, 100);
      });
      return { notice: 'session renamed' };
    }
    if (name === 'bridge')
      return {
        notice:
          'the editor bridge is the terminal’s · run /bridge start in circle',
      };
    if (name === 'bot' || name === 'remote-bot') return { page: 'remote-bot' };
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
          ? `add this line to MEMORY.md, and the next session reads it: ${entryLine(today(), note)}`
          : 'memory lives in MEMORY.md · the next session reads what that file holds',
      };
    }
    if (name === 'agents')
      return {
        panel: 'agents',
        notice:
          'subagents of this conversation · file definitions: /agents in the terminal',
      };
    if (name === 'undo') {
      this.change((state) => {
        const target = currentSession(state);
        const visible = visibleMessages(target);
        const lastUser = visible.findLastIndex(
          (message) => message.role === 'user',
        );
        if (lastUser >= 0) {
          target.undoStack.push([...target.hiddenIds]);
          target.hiddenIds.push(
            ...visible.slice(lastUser).map((message) => message.id),
          );
        }
      });
      return { notice: 'last turn hidden; history and files are unchanged' };
    }
    // The application has no rewind list: it undoes files from that message.
    if (name === 'rewind')
      return {
        notice: 'undo files from the message that changed them',
      };
    if (name === 'redo') {
      if (!session.undoStack.length) return { notice: 'nothing to redo' };
      this.change((state) => {
        const target = currentSession(state);
        const previous = target.undoStack.pop();
        if (previous) target.hiddenIds = previous;
      });
      return { notice: 'transcript restored' };
    }
    if (name === 'plan') {
      this.change((state) => {
        const target = currentSession(state);
        target.readOnly =
          args === 'on' ? true : args === 'off' ? false : !target.readOnly;
      });
      this.request('set-plan-mode', {
        enabled: currentSession(this.snapshot).readOnly,
      });
      return { notice: 'preview mode changed; runtime not connected' };
    }
    if (name === 'yolo') {
      this.change((state) => {
        currentSession(state).auto = args !== 'off';
      });
      return { notice: 'auto applies only to this preview session' };
    }
    if (name === 'mode') {
      const mode = parseMode(args, sessionMode(currentSession(this.snapshot)));
      if (!mode) return { notice: 'choose manual, accept-edits, plan or auto' };
      this.change((state) => {
        const target = currentSession(state);
        target.mode = mode;
        target.readOnly = mode === 'plan';
        target.auto = mode === 'auto';
      });
      return {};
    }
    if (name === 'thinking' && !args) {
      this.change((state) => {
        currentSession(state).showThinking =
          !currentSession(state).showThinking;
      });
      return {};
    }
    if ((name === 'effort' || name === 'thinking') && args) {
      if (!EFFORTS.includes(args as Effort))
        return { notice: 'choose minimal, low, medium, high, xhigh or max' };
      this.change((state) => {
        currentSession(state).effort = args as Effort;
      });
      return { notice: `thinking depth · ${args}` };
    }
    if (name === 'details') {
      this.change((state) => {
        currentSession(state).expandTools = !currentSession(state).expandTools;
      });
      return {};
    }
    if (name === 'models' && args) {
      this.change((state) => {
        currentSession(state).model = args;
      });
      return { notice: `model · ${args}` };
    }
    if (name === 'themes' && args) {
      if (!['auto', 'dark', 'light'].includes(args))
        return { notice: 'choose auto, dark or light' };
      this.change((state) => {
        state.settings.theme = args as 'auto' | 'dark' | 'light';
      });
      return {};
    }
    if (name === 'skill' && args) {
      const [skillName] = args.split(/\s/);
      const skill = this.snapshot.skills.find(
        (item) => item.name === skillName,
      );
      if (!skill) return { notice: 'skill not found' };
      this.change((state) => {
        const target = currentSession(state);
        if (
          !target.attachments.some((attachment) => attachment.id === skill.id)
        )
          target.attachments.push({
            id: skill.id,
            name: skill.name,
            kind: 'skill',
            content: skill.content,
          });
      });
      return { notice: 'skill added to the next message context' };
    }
    if (name === 'approvals' && args.startsWith('revoke ')) {
      const rules = this.snapshot.approvalRules.filter(
        (rule) => rule.sessionId === session.id,
      );
      const rule = rules[Number(args.slice(7)) - 1];
      if (rule)
        this.change((state) => {
          state.approvalRules = state.approvalRules.filter(
            (item) => item.id !== rule.id,
          );
        });
      return {
        page: 'approvals',
        notice: rule ? 'preview rule revoked' : 'rule not found',
      };
    }
    if (name === 'copy') return { effect: 'copy' };
    if (name === 'import') return { effect: 'import' };
    if (name === 'unshare') {
      this.change((state) => {
        currentSession(state).shared = false;
      });
      return { notice: 'preview share removed; no upload was made' };
    }
    if (name === 'logout') {
      this.change((state) => {
        state.settings.endpoint = '';
      });
      this.request('logout');
      return {
        dialog: 'connect',
        notice: 'connection draft cleared; real credentials were not accessed',
      };
    }
    // As the terminal's /queue does, an empty queue is said rather than opened.
    if (name === 'queue')
      return session.queue.length
        ? { openQueue: true }
        : { notice: t('no queued messages') };
    if (name === 'goal' || name === 'loop') {
      this.request('session-automation', { name, args });
      return { notice: t('recorded in preview') };
    }
    if (name === 'jobs') return { panel: 'jobs', selection: args };
    // A workflow run is a background job: its progress is its job's
    if (name === 'workflows') return { panel: 'jobs' };
    if (name === 'terminals') return { panel: 'terminal', selection: args };
    if (name === 'usage') return { panel: 'overview', selection: 'usage' };
    if (
      ['reload', 'init'].includes(name) ||
      (['mcp', 'extensions'].includes(name) && args === 'reload')
    ) {
      this.request(name, { args });
      return { notice: 'request recorded; runtime not connected' };
    }
    if (dialogs[name])
      return { dialog: dialogs[name], selection: args || undefined };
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
    const custom = this.snapshot.commands.find((item) => item.name === name);
    if (custom) {
      this.request('custom-command', { name, args, template: custom.template });
      return {
        notice: 'command saved as a request; shell snippets were not executed',
      };
    }
    return { notice: `unknown command /${name}` };
  };
  reset = () => {
    this.presentationEpoch++;
    this.snapshot = createFixtures();
    this.storage?.removeItem(STORAGE_KEY);
    for (const listener of this.listeners) listener();
  };
}

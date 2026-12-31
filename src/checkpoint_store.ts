import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import {
  filesNamedIn,
  filesToldIn,
  TOLD,
  wordsNaming,
} from './conversation_files.js';
import { DATABASE_BUSY_MESSAGE, desktopText } from './locale.js';
import { ensureHome, normalizeWorkspace } from './paths.js';
import type { Message } from './types.js';
import {
  acquireSessionLease,
  sessionOccupied,
  sleepSync,
  sweepStaleSessionLocks,
  type SessionLease,
} from './session_lock.js';
import { InputOutbox } from './input_outbox.js';
import type { FileMutationSnapshot } from './file_mutations.js';
import type { RewindEntry } from './file_rewind.js';
import type { ModelPauseReason, ModelPauseState } from './model_pause.js';
import { CompactionStore } from './compaction_store.js';
import type { CompactionOperation } from './compaction.js';
import { summaryMessage } from './compaction_message.js';
import {
  validateSessionGraph,
  orderedCheckpoints,
  type SessionGraph,
  type SessionGraphNode,
} from './session_graph.js';
import {
  firstUserSource,
  mightBeStaleTitle,
  repairedTitle,
} from './session_title.js';
import { readGoal, type SessionGoal } from './session_goal.js';
import type { AgentOrigin } from './workflows.js';
export interface SubagentMeta {
  type: string;
  model: string;
  effort?: string;
  system: string;
  contextSuffix?: string;
  toolNames: string[];
  permissionMode?: string;
  maxTurns?: number;
  memoryScope?: 'user' | 'project' | 'local';
  hadHooks?: boolean;
  builtinReadOnly?: boolean;
  custom?: boolean;
  /** Conversation-scoped key for continuing a workflow agent across calls/runs. */
  continueKey?: string;
}
/** Validated subagent role metadata from `sessions.agent_meta`, or undefined when absent or malformed. */
export function readAgentMeta(text: unknown): SubagentMeta | undefined {
  if (typeof text !== 'string') return undefined;
  try {
    const raw = JSON.parse(text) as Partial<SubagentMeta>;
    if (
      typeof raw?.type !== 'string' ||
      !raw.type ||
      typeof raw.model !== 'string' ||
      !raw.model ||
      typeof raw.system !== 'string' ||
      !Array.isArray(raw.toolNames) ||
      !raw.toolNames.every((name) => typeof name === 'string') ||
      (raw.continueKey !== undefined &&
        (typeof raw.continueKey !== 'string' || !raw.continueKey))
    )
      return undefined;
    return raw as SubagentMeta;
  } catch {
    return undefined;
  }
}
export interface Session {
  id: string;
  workspace: string;
  origin_workspace?: string | null;
  title: string;
  model: string;
  head: string | null;
  created: number;
  updated: number;
  /**
   * When the last user or assistant message was written. `list` fills this in.
   * Opening a session, a title repair and an internal marker do not move it.
   */
  activity?: number;
  parent_id: string | null;
  /** 1 after /name or /rename. Automatic titles stay unset and can be replaced. */
  title_locked?: number;
  /** A display title for a child. The original type and task stay in title for call matching. */
  agent_summary?: string | null;
  /** What a workflow's run knows a child as, as JSON: `readAgentOrigin` reads it. */
  agent_origin?: string | null;
  /** Persisted role and prompt metadata for resuming a child subagent: `readAgentMeta` reads it. */
  agent_meta?: string | null;
}
export interface Checkpoint {
  id: string;
  session_id: string;
  parent: string | null;
  message: Message | null;
  created: number;
}
// A session's checkpoints as tree() orders them (by created, then rowid), with what
// tells whether they are still all of them.
interface CheckpointRows {
  count: number;
  last: number | null;
  end: { created: number; rowid: number } | null;
  tree: (Checkpoint & { message: Message })[];
  byId: Map<string, Checkpoint>;
}
/**
 * A context state as its row holds it. Up to 1.26.7 a prompt that was to stay beside a summary
 * could be saved without its checkpoint, as a null; it is still known by its message.
 */
function storedState(row: unknown): ContextState {
  const state = JSON.parse(String(row)) as ContextState;
  if (state.summary?.pinnedCheckpointIds?.some((id) => typeof id !== 'string'))
    delete state.summary.pinnedCheckpointIds;
  return state;
}
export interface ContextState {
  compactionOperationId?: string;
  subagentSessionIds?: string[];
  compactionCalls?: {
    id: string;
    model: string;
    usage: import('./types.js').Usage;
    cost?: import('./pricing.js').PriceReceipt;
  }[];
  summary?: {
    /** Prompts that a summary of 1.26.7 or earlier left out, because they were sent beside it. */
    pinnedMessageIds?: string[];
    pinnedCheckpointIds?: string[];
    cutoffCheckpointId?: string;
    cutoffMessageId: string;
    text: string;
    historyPath?: string;
    resumes?: boolean;
    quoteTokens?: number;
    media?: boolean;
    usage?: import('./types.js').Usage;
    response?: Message;
    model?: string;
  };
  prunedIds: string[];
  stripThinkingIds: string[];
  offloaded: Record<string, string>;
  /** Messages whose images and PDFs requests leave out, to make room for newer ones. */
  droppedMedia?: string[];
}
/** The context state of a session at one head, and whether a context version decided it. */
interface KeptContext {
  head: string | null | undefined;
  state: ContextState;
  from: 'version' | 'nothing';
}
/** What a request cost that no message of the conversation holds: a question beside its turns. */
export interface SessionCall {
  model: string;
  usage: import('./types.js').Usage;
  /** False when the endpoint did not say what it read from its cache. */
  cacheReported?: boolean;
  cost?: import('./pricing.js').PriceReceipt;
  /** An answer that could not be used: why, and what it said. */
  unusable?: { why: string; said: string; at: number };
}
export const emptyContextState = (): ContextState => ({
  prunedIds: [],
  stripThinkingIds: [],
  offloaded: {},
});
/** Gives everything else in the process its turn when 10 ms have passed since the last. */
function pauses(): () => Promise<void> {
  let until = performance.now() + 10;
  return async () => {
    if (performance.now() < until) return;
    await nextTick();
    until = performance.now() + 10;
  };
}
const STORE_BUSY_MS = 5000;
const STORE_OPEN_ATTEMPTS = 6;

function isDatabaseLocked(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const errno = (error as { errcode?: number }).errcode;
  // SQLITE_BUSY is 5, SQLITE_LOCKED is 6.
  if (errno === 5 || errno === 6) return true;
  return /database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(
    error.message,
  );
}

/** What to show when opening the store still fails after waiting. Other errors pass through. */
export function databaseOpenError(error: unknown): Error {
  if (!isDatabaseLocked(error))
    return error instanceof Error ? error : new Error(String(error));
  const friendly = Object.assign(
    new Error(desktopText(DATABASE_BUSY_MESSAGE)),
    {
      code: 'CIRCLE_DATABASE_BUSY',
    },
  );
  friendly.cause = error;
  return friendly;
}

export const INTERRUPTED_TOOL_RESULT =
  'Interrupted before a tool result was saved. The tool is not replayed.';
export const INTERRUPTED_TURN_MESSAGE =
  'The previous turn was interrupted before a reply was saved. Continue from the last user message without repeating completed tool calls.';

function assertSupportedSessionsSchema(db: DatabaseSync): {
  hadSessions: boolean;
  existingCols: Set<string>;
} {
  const hadSessions =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
      )
      .get() !== undefined;
  if (!hadSessions) return { hadSessions: false, existingCols: new Set() };
  const version = Number(
    db.prepare('PRAGMA user_version').get()?.user_version ?? 0,
  );
  const existingCols = new Set(
    db
      .prepare('PRAGMA table_info(sessions)')
      .all()
      .map((row) => String(row.name)),
  );
  const missingV129 = [
    'origin_workspace',
    'parent_id',
    'agent_summary',
    'agent_origin',
    'title_locked',
  ].filter((name) => !existingCols.has(name));
  if (version < 5 || missingV129.length > 0) {
    const detail =
      missingV129.length > 0
        ? `, missing columns: ${missingV129.join(', ')}`
        : '';
    throw new Error(
      `This session database was created by an earlier version of Circle (schema version ${version}${detail}). Install Circle 1.29.0 and open it once to upgrade before using this version. On Windows, uninstall this version first before installing 1.29.0; your data folder is kept.`,
    );
  }
  return { hadSessions: true, existingCols };
}

function openDatabase(
  path: string,
  onBusy?: () => void,
  home?: string,
): DatabaseSync {
  let last: unknown;
  let told = false;
  for (let attempt = 0; attempt < STORE_OPEN_ATTEMPTS; attempt++) {
    let db: DatabaseSync | undefined;
    // The first try returns at once, so a held lock can say it is waiting
    // before the longer tries. A free database never takes that pause.
    const timeout = told ? STORE_BUSY_MS : 0;
    try {
      // `timeout` applies before the first statement. `journal_mode` can still
      // return busy at once, so a locked open is tried again.
      db = new DatabaseSync(path, { timeout });
      db.exec(`PRAGMA busy_timeout = ${timeout}; PRAGMA foreign_keys = ON;`);
      // Verify schema before switching to WAL so a rejected pre-1.29.0 DB is untouched on disk.
      assertSupportedSessionsSchema(db);
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('BEGIN IMMEDIATE');
      try {
        const { hadSessions, existingCols } = assertSupportedSessionsSchema(db);
        if (hadSessions) {
          // Added after 1.29.0 while keeping user_version = 5.
          if (!existingCols.has('agent_meta'))
            db.exec('ALTER TABLE sessions ADD COLUMN agent_meta TEXT');
        }
        db.exec(
          `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, head TEXT, created REAL NOT NULL, updated REAL NOT NULL, origin_workspace TEXT, parent_id TEXT, agent_summary TEXT, agent_origin TEXT, agent_meta TEXT, title_locked INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(parent_id);
      CREATE TABLE IF NOT EXISTS checkpoints (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, parent TEXT REFERENCES checkpoints(id), message TEXT NOT NULL, created REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS checkpoints_session ON checkpoints(session_id);
      CREATE INDEX IF NOT EXISTS checkpoints_session_created ON checkpoints(session_id, created);
      -- What a deleted message was the parent of is looked up for each one, in the whole history without this
      CREATE INDEX IF NOT EXISTS checkpoints_parent ON checkpoints(parent);
      CREATE TABLE IF NOT EXISTS context_versions (version INTEGER PRIMARY KEY AUTOINCREMENT, checkpoint_id TEXT NOT NULL REFERENCES checkpoints(id) ON DELETE CASCADE, state TEXT NOT NULL, created REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS context_versions_checkpoint ON context_versions(checkpoint_id, version);
      CREATE TABLE IF NOT EXISTS session_goals (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, goal TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_calls (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, call TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS session_calls_session ON session_calls(session_id);
      CREATE TABLE IF NOT EXISTS labels (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, message_id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY(session_id, message_id));
      `,
        );
        if (!hadSessions) db.exec('PRAGMA user_version = 5');
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* No transaction when the lock failed on BEGIN. */
        }
        throw error;
      }
      if (timeout !== STORE_BUSY_MS)
        db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_MS}`);
      // A turn that died after the user message was saved records its head here.
      // Both this statement and the lock sweep stay inside the retry: outside
      // it, a held lock exits with "database is locked" again.
      db.exec(
        `CREATE TABLE IF NOT EXISTS open_turns (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, head TEXT, started REAL NOT NULL)`,
      );
      db.exec(
        `CREATE TABLE IF NOT EXISTS interrupted_resumes (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, head TEXT NOT NULL)`,
      );
      db.exec(
        `CREATE TABLE IF NOT EXISTS paused_turns (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, head TEXT, reason TEXT NOT NULL, message TEXT NOT NULL, status INTEGER, model TEXT NOT NULL, paused_at REAL NOT NULL)`,
      );
      db.exec(
        `CREATE TABLE IF NOT EXISTS network_interrupts (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, head TEXT)`,
      );
      // One turn's recorded file changes, so /rewind still offers them after a restart.
      // The rows leave with the session.
      db.exec(
        `CREATE TABLE IF NOT EXISTS file_rewind (session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, turn_id TEXT NOT NULL, path TEXT NOT NULL, before_image TEXT NOT NULL, after_image TEXT NOT NULL, recorded REAL NOT NULL, PRIMARY KEY(session_id, turn_id, path))`,
      );
      db.exec(
        `CREATE INDEX IF NOT EXISTS file_rewind_turn ON file_rewind(session_id, turn_id, recorded)`,
      );
      if (home) sweepStaleSessionLocks(home);
      return db;
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* The failed connection cannot be closed. */
      }
      last = error;
      if (!isDatabaseLocked(error) || attempt === STORE_OPEN_ATTEMPTS - 1)
        throw databaseOpenError(error);
      if (!told) {
        told = true;
        onBusy?.();
      }
      sleepSync(40 * (attempt + 1));
    }
  }
  throw databaseOpenError(last);
}

export class CheckpointStore {
  readonly inputs: InputOutbox;
  private db: DatabaseSync;
  private readonly home?: string;
  private readonly dbPath: string;
  private readonly ownership = new Map<string, SessionLease>();
  private readonly ownershipHandlers = new Map<
    string,
    (error: Error) => void
  >();
  private closed = false;
  // The messages of each session's current head, so a repaint does not walk the checkpoint
  // chain (one query per message) again. The array and its messages are shared: callers
  // must not modify them. Invalidated by every write that moves a head. `ids` are the
  // checkpoints of the messages, one for one: a message is known by them, since checkpointCache
  // may hold another decoding of the same row.
  private messageCache = new Map<
    string,
    { head: string | null; messages: Message[]; ids: string[] }
  >();
  // Every checkpoint of each session, decoded, so a repaint does not read and parse the
  // whole conversation again, pictures included: the desktop shows every session's history
  // on each update. A checkpoint never changes once written and goes only with its session,
  // so a read takes only the rows written since, by this connection or another; when the
  // count does not add up, it reads them all again. Shared like messageCache: callers must
  // not modify them.
  private checkpointCache = new Map<string, CheckpointRows>();
  // One recent head per session, bounded independently of conversation length. This
  // connection's writes drop or move only the entry of the session they wrote; after another
  // connection's commit, dropChangedContexts drops the entries that commit can have changed.
  private contextCache = new Map<string, KeptContext>();
  private readonly contextLimit: number | undefined;
  private contextCacheVersion?: number;
  // The newest context version when another connection's commits were last looked at.
  private contextNewest = 0;
  // Moved on every write, so callers can tell whether a derived view of the store
  // (the subagent rows) is still current without re-querying.
  private writeVersion = 0;
  /** For how long the history is looked through before everything else has its turn, in milliseconds. */
  atOnce = 10;
  // This connection's writes to each session. Never reset, not even when a session is
  // deleted: a session made again under the same id must not repeat an earlier count.
  private sessionWrites = new Map<string, number>();
  get version(): number {
    return this.writeVersion;
  }
  /** Moves with every write to the database, by this connection or another. */
  changeVersion(): string {
    const local = this.db.prepare('SELECT total_changes() AS n').get()?.n;
    const other = this.db.prepare('PRAGMA data_version').get()?.data_version;
    return `${this.writeVersion}:${local}:${other}`;
  }
  /**
   * Moves with every write this connection makes to one session, and with nothing done
   * to another. With databaseVersion() it tells whether what was read of that session
   * is still current.
   */
  writesTo(sessionId: string): number {
    return this.sessionWrites.get(sessionId) ?? 0;
  }
  /** Moves when another connection commits; this connection's own writes leave it. */
  databaseVersion(): number {
    const version = this.db.prepare('PRAGMA data_version').get()?.data_version;
    if (typeof version !== 'number' || !Number.isSafeInteger(version))
      throw new Error('database version is unavailable');
    return version;
  }
  /**
   * What was read of a session stays current while this is unchanged: no write here to
   * that session and no commit by another connection. Pass `database` to stamp many
   * sessions against one read of it.
   */
  sessionStamp(sessionId: string, database = this.databaseVersion()): string {
    return `${this.writesTo(sessionId)}:${database}`;
  }
  private wrote(sessionIds: Iterable<string>): void {
    for (const id of sessionIds)
      this.sessionWrites.set(id, this.writesTo(id) + 1);
  }
  constructor(
    home?: string,
    hooks?: { onBusy?: () => void; contextLimit?: number },
  ) {
    this.home = home;
    this.dbPath = home ? join(ensureHome(home), 'circle.sqlite') : ':memory:';
    this.contextLimit = hooks?.contextLimit;
    this.db = openDatabase(this.dbPath, hooks?.onBusy, home);
    this.compactions = new CompactionStore(this.db, (id, action) =>
      this.writing([id], () => {
        this.materialize(id);
        const result = action();
        this.writeVersion++;
        return result;
      }),
    );
    this.inputs = new InputOutbox(
      this.db,
      (id, action) => this.writing([id], action),
      {
        deferred: (id) => this.deferred.has(id) && !this.row(id),
        materialize: (id) => this.materialize(id, true),
        committed: (id) => {
          if (this.deferred.delete(id)) this.writeVersion++;
        },
      },
    );
  }
  readonly compactions: CompactionStore;
  /** Checkpoint identity, not a mutable session-wide projection. */
  ancestorIds(
    sessionId: string,
    head = this.get(sessionId)?.head,
  ): Set<string> {
    const result = new Set<string>();
    const byId = this.checkpoints(sessionId).byId;
    let cursor = head;
    while (cursor) {
      if (result.has(cursor)) throw new Error('checkpoint ancestry cycle');
      const node = byId.get(cursor);
      if (!node || node.session_id !== sessionId)
        throw new Error('invalid checkpoint ancestry');
      result.add(cursor);
      cursor = node.parent;
    }
    return result;
  }
  /** Sessions kept in memory until the first message, so an unused /new leaves no row. */
  private deferred = new Map<string, Session>();
  /**
   * Delete untitled sessions that never received a message and have no goal. A live runtime still
   * holds the lease, so opening another store does not remove a conversation
   * that simply has not been written yet. The terminal calls this on startup.
   */
  purgeEmptySessions(): void {
    const ids = (
      this.db
        .prepare(
          `SELECT id FROM sessions WHERE parent_id IS NULL AND head IS NULL AND title = '' AND NOT EXISTS (SELECT 1 FROM session_goals WHERE session_id = sessions.id) AND NOT EXISTS (SELECT 1 FROM input_outbox WHERE session_id = sessions.id AND state IN ('queued','recovery_pending'))`,
        )
        .all() as { id: string }[]
    ).filter(({ id }) => !this.home || !sessionOccupied(this.home, id));
    if (!ids.length) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id } of ids)
        this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
      this.db.exec('COMMIT');
      this.writeVersion++;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.wrote(ids.map(({ id }) => id));
    }
    for (const { id } of ids) this.contextCache.delete(id);
  }
  /** Drop a session that was never written, or one whose only turn failed before a reply. */
  abandonUnanswered(sessionId: string): boolean {
    const session = this.get(sessionId);
    if (!session) return false;
    const messages = session.head ? this.messages(sessionId) : [];
    if (
      messages.some(
        (message) =>
          message.role === 'assistant' ||
          message.role === 'tool' ||
          Boolean(message.tool_calls?.length),
      )
    )
      return false;
    this.writing([sessionId], () => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.prepare('DELETE FROM sessions WHERE id = ?').run(sessionId);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      this.messageCache.delete(sessionId);
      this.checkpointCache.delete(sessionId);
      this.contextCache.delete(sessionId);
      this.deferred.set(sessionId, {
        ...session,
        title: '',
        head: null,
        updated: Date.now(),
      });
      this.writeVersion++;
    });
    return true;
  }
  dropDeferred(sessionId: string): void {
    if (this.deferred.delete(sessionId)) this.wrote([sessionId]);
  }
  /** Hold execution ownership through turns, background tasks and shutdown. `wait`: see acquireSessionLease. */
  claimSession(
    sessionId: string,
    onCompromised?: (error: Error) => void,
    options?: { wait?: boolean },
  ): void {
    if (!this.home) return;
    const fresh = !this.ownership.has(sessionId);
    if (fresh)
      this.ownership.set(
        sessionId,
        acquireSessionLease(
          this.home,
          sessionId,
          (error) => this.ownershipHandlers.get(sessionId)?.(error),
          options,
        ),
      );
    if (onCompromised) this.ownershipHandlers.set(sessionId, onCompromised);
    if (fresh) this.compactions.interruptAbandoned(sessionId);
  }
  releaseSession(sessionId: string): void {
    this.ownership.get(sessionId)?.release();
    this.ownership.delete(sessionId);
    this.ownershipHandlers.delete(sessionId);
  }
  private writing<T>(sessionIds: string[], operation: () => T): T {
    const temporary: SessionLease[] = [];
    try {
      for (const id of [...new Set(sessionIds)].sort()) {
        const owned = this.ownership.get(id);
        if (owned) owned.assertActive();
        else if (this.home)
          temporary.push(
            acquireSessionLease(this.home, id, undefined, { brief: true }),
          );
      }
      return operation();
    } finally {
      for (const lease of temporary.reverse()) lease.release();
      this.wrote(sessionIds);
    }
  }
  create(
    workspace: string,
    model: string,
    title = '',
    id = 'circle-' + randomUUID().slice(0, 8),
    parentId: string | null = null,
    defer = false,
  ): Session {
    if (defer && !parentId && !this.row(id)) {
      const now = Date.now();
      const session: Session = {
        id,
        workspace: normalizeWorkspace(workspace),
        title,
        model,
        head: null,
        created: now,
        updated: now,
        parent_id: null,
        title_locked: 0,
      };
      this.deferred.set(id, session);
      this.wrote([id]);
      return { ...session };
    }
    if (parentId && this.ownership.has(parentId))
      this.claimSession(id, this.ownershipHandlers.get(parentId));
    return this.writing(parentId ? [parentId, id] : [id], () =>
      this.createOwned(workspace, model, title, id, parentId),
    );
  }
  private row(id: string): Session | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as
      Session | undefined;
  }
  private materialize(sessionId: string, retainUntilCommit = false): void {
    const pending = this.deferred.get(sessionId);
    if (!pending || this.row(sessionId)) {
      if (!retainUntilCommit) this.deferred.delete(sessionId);
      return;
    }
    this.db
      .prepare(
        'INSERT INTO sessions (id,workspace,title,model,head,created,updated,parent_id,title_locked) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)',
      )
      .run(
        pending.id,
        pending.workspace,
        pending.title,
        pending.model,
        pending.created,
        Date.now(),
        pending.parent_id,
        pending.title_locked ? 1 : 0,
      );
    if (!retainUntilCommit) this.deferred.delete(sessionId);
  }
  private createOwned(
    workspace: string,
    model: string,
    title: string,
    id: string,
    parentId: string | null,
  ): Session {
    const existing = this.get(id);
    if (existing) {
      if (existing.workspace !== normalizeWorkspace(workspace))
        throw new Error('session belongs to a different workspace');
      if (existing.parent_id !== parentId)
        throw new Error('session belongs to a different parent');
      return existing;
    }
    const now = Date.now();
    if (parentId && !this.get(parentId))
      throw new Error('parent session is missing');
    this.db
      .prepare(
        'INSERT INTO sessions (id,workspace,title,model,head,created,updated,parent_id) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)',
      )
      .run(id, normalizeWorkspace(workspace), title, model, now, now, parentId);
    return this.get(id)!;
  }
  get(id: string): Session | undefined {
    const stored = this.row(id);
    if (stored) return stored;
    const pending = this.deferred.get(id);
    return pending ? { ...pending } : undefined;
  }
  bindExecution(
    sessionId: string,
    expected: string,
    workspace: string,
    origin?: string | null,
  ): void {
    this.writing([sessionId], () => {
      const current = this.get(sessionId);
      // `expected` is the stored name itself, which may lead to another folder by now
      if (
        !current ||
        (current.workspace !== expected &&
          current.workspace !== normalizeWorkspace(expected))
      )
        throw Error('session execution location changed');
      const target = normalizeWorkspace(workspace);
      const project = origin
        ? normalizeWorkspace(origin)
        : (current.origin_workspace ?? current.workspace);
      this.materialize(sessionId);
      this.db
        .prepare(
          'UPDATE sessions SET workspace=?,origin_workspace=? WHERE id=? AND workspace=?',
        )
        .run(target, project, sessionId, current.workspace);
    });
  }
  find(suffix: string): Session | undefined {
    // list() hides an untitled session with no messages. Opening one by id,
    // including a live empty session another process still leases, must see it.
    // Child sessions stay out of discovery; children() is how a parent finds them.
    const sessions = [
      ...(this.db
        .prepare('SELECT * FROM sessions WHERE parent_id IS NULL')
        .all() as unknown as Session[]),
      ...[...this.deferred.values()].filter((session) => !session.parent_id),
    ].filter((session) => session.id === suffix || session.id.endsWith(suffix));
    const unique = [
      ...new Map(sessions.map((session) => [session.id, session])).values(),
    ];
    if (unique.length > 1) throw new Error('session id is ambiguous');
    return unique[0];
  }
  /**
   * Root sessions, newest message first. An untitled session with no message is
   * left out unless `empty` is set: the terminal never lists one, while the
   * desktop shows the open conversation before its first message.
   */
  list(workspace?: string, includeChildren = false, empty = false): Session[] {
    // Last message, not last open. A mode boundary or an interrupted marker
    // written while opening must not jump the row to the top.
    // Walked from the newest row: reading every message of every session is what this list
    // cost once, and the desktop lists on every publication.
    const activity = `COALESCE((SELECT c.created FROM checkpoints c WHERE c.session_id = sessions.id AND json_extract(c.message, '$.role') IN ('user', 'assistant') AND IFNULL(json_extract(c.message, '$.internal'), '') = '' ORDER BY c.created DESC LIMIT 1), sessions.created)`;
    const hidden = includeChildren
      ? ''
      : empty
        ? 'AND parent_id IS NULL'
        : "AND parent_id IS NULL AND NOT (head IS NULL AND title = '' AND NOT EXISTS (SELECT 1 FROM session_goals WHERE session_id = sessions.id) AND NOT EXISTS (SELECT 1 FROM input_outbox WHERE session_id = sessions.id AND state IN ('queued','recovery_pending')))";
    return (workspace
      ? this.db
          .prepare(
            `SELECT sessions.*, ${activity} AS activity FROM sessions WHERE workspace = ? ${hidden} ORDER BY activity DESC, sessions.created DESC, sessions.id`,
          )
          .all(normalizeWorkspace(workspace))
      : this.db
          .prepare(
            `SELECT sessions.*, ${activity} AS activity FROM sessions WHERE 1 = 1 ${hidden} ORDER BY activity DESC, sessions.created DESC, sessions.id`,
          )
          .all()) as unknown as Session[];
  }
  children(parentId: string): Session[] {
    return this.db
      .prepare('SELECT * FROM sessions WHERE parent_id=? ORDER BY created,id')
      .all(parentId) as unknown as Session[];
  }
  /** The subagents of a conversation and theirs, each followed by its own, in the order of `children`. */
  descendants(sessionId: string): Session[] {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE family(id) AS (
           SELECT id FROM sessions WHERE parent_id = ?
           UNION SELECT s.id FROM sessions s JOIN family f ON s.parent_id = f.id)
         SELECT s.* FROM sessions s JOIN family f ON s.id = f.id ORDER BY s.created, s.id`,
      )
      .all(sessionId) as unknown as Session[];
    const started = new Map<string, Session[]>();
    for (const row of rows) {
      const siblings = started.get(row.parent_id!);
      if (siblings) siblings.push(row);
      else started.set(row.parent_id!, [row]);
    }
    const below = (id: string): Session[] => {
      const own = started.get(id) ?? [];
      started.delete(id);
      return own.flatMap((row) => [row, ...below(row.id)]);
    };
    return below(sessionId);
  }
  /**
   * Replace a title saved by an older build (reasoning text, or `150` cut from
   * `1500`) with the short title of the first message. A rename is not
   * activity, so the row stays where it was.
   */
  repairStaleTitles(): void {
    for (const session of this.list()) {
      if (
        !session.head ||
        session.title_locked ||
        !mightBeStaleTitle(session.title)
      )
        continue;
      const source = firstUserSource(this.messages(session.id));
      const next = source ? repairedTitle(session.title, source) : undefined;
      if (next) this.rename(session.id, next);
    }
  }
  // A side request can finish after a rename or deletion. It never moves the activity clock.
  saveAgentSummary(id: string, original: string, summary: string): boolean {
    const { changes } = this.db
      .prepare(
        'UPDATE sessions SET agent_summary = ? WHERE id = ? AND parent_id IS NOT NULL AND title = ? AND title_locked = 0 AND agent_summary IS NULL',
      )
      .run(summary, id, original);
    if (!changes) return false;
    this.writeVersion++;
    this.wrote([id]);
    return true;
  }
  /** Keeps what a workflow's run knows a child as. It is written once, as the child starts. */
  saveAgentOrigin(id: string, origin: AgentOrigin): void {
    this.db
      .prepare(
        'UPDATE sessions SET agent_origin = ? WHERE id = ? AND parent_id IS NOT NULL',
      )
      .run(JSON.stringify(origin), id);
    this.writeVersion++;
    this.wrote([id]);
  }
  /** Keeps a child subagent's role, prompt and tool metadata so it can be resumed later. */
  saveAgentMeta(id: string, meta: SubagentMeta): void {
    this.db
      .prepare(
        'UPDATE sessions SET agent_meta = ? WHERE id = ? AND parent_id IS NOT NULL',
      )
      .run(JSON.stringify(meta), id);
    this.writeVersion++;
    this.wrote([id]);
  }
  /** Finds the newest saved subagent session under `root` with a matching `continueKey` and `agentType`. */
  findContinueSession(
    root: string,
    workspace: string,
    continueKey: string,
    agentType: string,
  ): Session | undefined {
    const rows = this.db
      .prepare(
        `WITH RECURSIVE tree(id) AS (
           SELECT id FROM sessions WHERE id = ?
           UNION
           SELECT s.id FROM sessions s JOIN tree t ON s.parent_id = t.id
         )
         SELECT s.* FROM sessions s
         JOIN tree t ON s.id = t.id
         WHERE s.id != ? AND s.workspace = ? AND s.agent_meta IS NOT NULL
         ORDER BY s.updated DESC, s.rowid DESC`,
      )
      .all(root, root, workspace) as unknown as Session[];
    for (const row of rows) {
      const meta = readAgentMeta(row.agent_meta);
      if (meta?.continueKey === continueKey && meta.type === agentType)
        return row;
    }
    return undefined;
  }
  rename(id: string, title: string, locked = false): void {
    const pending = this.deferred.get(id);
    if (pending && !this.row(id)) {
      pending.title = title;
      pending.title_locked = locked ? 1 : 0;
      this.wrote([id]);
      return;
    }
    // Leave `updated` alone. The session list is newest-activity first, and a
    // rename is not activity: bumping it jumped the row to the top.
    // `locked` is set when the person chose the name. A generated title stays
    // unlocked so a later open can replace a bad one.
    this.db
      .prepare('UPDATE sessions SET title = ?, title_locked = ? WHERE id = ?')
      .run(title, locked ? 1 : 0, id);
    this.writeVersion++;
    this.wrote([id]);
  }
  private decode(row: Record<string, unknown>): Checkpoint {
    return {
      id: String(row.id),
      session_id: String(row.session_id),
      parent: row.parent === null ? null : String(row.parent),
      message: JSON.parse(String(row.message)) as Message,
      created: Number(row.created),
    };
  }
  checkpoint(id: string): Checkpoint | undefined {
    const row = this.db
      .prepare('SELECT * FROM checkpoints WHERE id = ?')
      .get(id);
    return row ? this.decode(row) : undefined;
  }
  tree(session: string): (Checkpoint & { message: Message })[] {
    return this.checkpoints(session).tree;
  }
  // What the database holds for a session: count(*) and max(rowid) come from its index.
  // A checkpoint is never rewritten, so history with the same extent is the same history.
  checkpointExtent(session: string): {
    count: number;
    last: number | null;
  } {
    const row = this.db
      .prepare(
        'SELECT count(*) AS count, max(rowid) AS last FROM checkpoints WHERE session_id = ?',
      )
      .get(session)!;
    return {
      count: Number(row.count),
      last: row.last === null ? null : Number(row.last),
    };
  }
  private checkpoints(session: string): CheckpointRows {
    const { count, last } = this.checkpointExtent(session);
    const cached = this.checkpointCache.get(session);
    if (cached && cached.count === count && cached.last === last) return cached;
    const read = (after?: number) =>
      this.db
        .prepare(
          after === undefined
            ? 'SELECT rowid AS row_number, * FROM checkpoints WHERE session_id = ? ORDER BY created, rowid'
            : 'SELECT rowid AS row_number, * FROM checkpoints WHERE session_id = ? AND rowid > ? ORDER BY created, rowid',
        )
        .all(...(after === undefined ? [session] : [session, after]))
        .map((row) => ({
          rowid: Number(row.row_number),
          checkpoint: this.decode(row),
        }));
    if (cached && cached.last !== null && count > cached.count) {
      const added = read(cached.last);
      if (cached.count + added.length === count) {
        const extended = this.extendCheckpoints(cached, added);
        if (extended) {
          this.checkpointCache.set(session, extended);
          return extended;
        }
      }
    }
    const fresh = this.extendCheckpoints(
      {
        count: 0,
        last: null,
        end: null,
        tree: [],
        byId: new Map(),
      },
      read(),
    )!;
    this.checkpointCache.set(session, fresh);
    return fresh;
  }
  // The rows after the cached ones, or undefined when one would sort among them.
  private extendCheckpoints(
    cached: CheckpointRows,
    added: { rowid: number; checkpoint: Checkpoint }[],
  ): CheckpointRows | undefined {
    let end = cached.end;
    const byId = new Map(cached.byId);
    const tree: (Checkpoint & { message: Message })[] = [];
    let last = cached.last;
    for (const { rowid, checkpoint } of added) {
      if (
        end &&
        (checkpoint.created < end.created ||
          (checkpoint.created === end.created && rowid < end.rowid))
      )
        return undefined;
      end = { created: checkpoint.created, rowid };
      last = last === null ? rowid : Math.max(last, rowid);
      byId.set(checkpoint.id, checkpoint);
      if (checkpoint.message !== null)
        tree.push(checkpoint as Checkpoint & { message: Message });
    }
    return {
      count: cached.count + added.length,
      last,
      end,
      tree: cached.tree.concat(tree),
      byId,
    };
  }
  append(
    sessionId: string,
    messages: Message[],
    expectedHead?: string | null,
  ): string | null {
    if (!messages.length) return this.get(sessionId)?.head ?? null;
    return this.writing([sessionId], () =>
      this.appendOwned(sessionId, messages, expectedHead),
    );
  }
  /** Commit a queued user message and its consumed receipt in one SQLite transaction. */
  appendInput(
    sessionId: string,
    inputId: string,
    epoch: string,
    message: Message,
  ): string | null {
    if (message.role !== 'user' || message.id !== inputId)
      throw new Error('queued input must append its stable user message id');
    return this.writing([sessionId], () =>
      this.appendOwned(sessionId, [message], undefined, { id: inputId, epoch }),
    );
  }
  private appendOwned(
    sessionId: string,
    messages: Message[],
    expectedHead?: string | null,
    input?: { id: string; epoch: string },
  ): string | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.materialize(sessionId, true);
      const session = this.get(sessionId);
      if (!session) throw new Error('unknown session');
      if (expectedHead !== undefined && expectedHead !== session.head)
        throw new Error('session changed in another process');
      if (input)
        this.inputs.consumeInTransaction(sessionId, input.id, input.epoch);
      let head = session.head;
      const rows = this.checkpointCache.get(sessionId);
      const extent = rows && this.checkpointExtent(sessionId);
      const current =
        rows && rows.count === extent!.count && rows.last === extent!.last;
      const stored = messages.map((message) => JSON.stringify(message));
      const written: { rowid: number; checkpoint: Checkpoint }[] = [];
      for (const text of stored) {
        const id = randomUUID();
        const created = Date.now();
        const { lastInsertRowid } = this.db
          .prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?, ?)')
          .run(id, sessionId, head, text, created);
        written.push({
          rowid: Number(lastInsertRowid),
          checkpoint: {
            id,
            session_id: sessionId,
            parent: head,
            message: JSON.parse(text) as Message,
            created,
          },
        });
        head = id;
      }
      // An internal-only append (an interrupted marker, a mode boundary) is not
      // activity. Touching `updated` made the desktop list that session as just
      // changed when it was only opened.
      if (messages.some((message) => !message.internal))
        this.db
          .prepare('UPDATE sessions SET head = ?, updated = ? WHERE id = ?')
          .run(head, Date.now(), sessionId);
      else
        this.db
          .prepare('UPDATE sessions SET head = ? WHERE id = ?')
          .run(head, sessionId);
      this.db.exec('COMMIT');
      this.deferred.delete(sessionId);
      // When the cache holds the head this append started from, the new messages extend
      // it; otherwise the chain is walked again on the next read. It extends with what was
      // written, decoded, not the caller's objects: a read returns what the database holds.
      const cached = this.messageCache.get(sessionId);
      if (cached && cached.head === session.head) {
        cached.head = head;
        cached.messages = cached.messages.concat(
          written.map(({ checkpoint }) => checkpoint.message!),
        );
        cached.ids = cached.ids.concat(
          written.map(({ checkpoint }) => checkpoint.id),
        );
      } else this.messageCache.delete(sessionId);
      const extended = current && this.extendCheckpoints(rows, written);
      if (extended) this.checkpointCache.set(sessionId, extended);
      else this.checkpointCache.delete(sessionId);
      // An append writes no context version, so the new head has the state of the old one.
      const context = this.contextCache.get(sessionId);
      if (context?.head === session.head) context.head = head;
      this.writeVersion++;
      return head;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  messages(sessionId: string, head?: string | null): Message[] {
    const resolved =
      head === undefined ? (this.get(sessionId)?.head ?? null) : head;
    const cached = this.messageCache.get(sessionId);
    if (cached && cached.head === resolved) return cached.messages;
    const messages: Message[] = [];
    const ids: string[] = [];
    const seen = new Set<string>();
    const checkpoints = resolved ? this.checkpoints(sessionId).byId : undefined;
    let cursor = resolved;
    while (cursor) {
      if (seen.has(cursor)) throw new Error('checkpoint ancestry cycle');
      seen.add(cursor);
      const row = checkpoints!.get(cursor);
      if (!row || row.session_id !== sessionId)
        throw new Error('invalid checkpoint ancestry');
      if (row.message) {
        messages.push(row.message);
        ids.push(row.id);
      }
      cursor = row.parent;
    }
    messages.reverse();
    ids.reverse();
    this.messageCache.set(sessionId, { head: resolved, messages, ids });
    return messages;
  }
  select(sessionId: string, head: string | null): void {
    this.writing([sessionId], () => this.selectOwned(sessionId, head));
  }
  private selectOwned(sessionId: string, head: string | null): void {
    const messages = this.messages(sessionId, head);
    this.requireBalancedTools(messages);
    // Choosing an earlier head is not a new message.
    this.db
      .prepare('UPDATE sessions SET head = ? WHERE id = ?')
      .run(head, sessionId);
    this.writeVersion++;
  }
  fork(sessionId: string, workspace: string, head?: string | null): Session {
    const parent = this.get(sessionId);
    if (!parent) throw new Error('unknown session');
    return this.importGraph(this.exportGraph(sessionId, head, true), workspace);
  }
  /** Deletes conversations with their subagents, all of them or none. */
  delete(
    sessionIds: string | readonly string[],
    beforeDelete?: (ids: string[]) => void,
  ): void {
    const roots = [sessionIds].flat();
    this.writing(roots, () => this.deleteTrees(roots, beforeDelete));
  }
  private deleteTrees(
    roots: readonly string[],
    beforeDelete?: (ids: string[]) => void,
  ): void {
    const ids = [...new Set(roots.flatMap((id) => [...this.family(id)]))];
    // The roots are already leased, so a second store cannot attach new children
    // between discovery and delete. Nested acquisition only needs descendants.
    this.writing(
      ids.filter((id) => !roots.includes(id)),
      () => {
        beforeDelete?.(ids);
        this.deleteOwned(ids);
      },
    );
  }
  /** A conversation and its subagents, and theirs. */
  family(sessionId: string): Set<string> {
    const ids = new Set<string>();
    const collect = (id: string): void => {
      if (ids.has(id)) throw new Error('session parent cycle');
      ids.add(id);
      for (const child of this.children(id)) collect(child.id);
    };
    collect(sessionId);
    return ids;
  }
  private deleteOwned(ids: readonly string[]): void {
    const remove = this.db.prepare('DELETE FROM sessions WHERE id = ?');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const id of ids) {
        this.messageCache.delete(id);
        this.checkpointCache.delete(id);
        this.contextCache.delete(id);
        this.deferred.delete(id);
        remove.run(id);
      }
      this.db.exec('COMMIT');
      this.writeVersion++;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  /**
   * The files made for conversations and their subagents, or for one that such a one is a copy
   * of. A file that is only named in passing is another's, which can be one this database does
   * not have.
   */
  async filesOf(sessionIds: readonly string[]): Promise<Set<string>> {
    const files = new Set<string>();
    const made = (file: string | undefined): void => {
      if (file) files.add(file);
    };
    const contexts = this.db.prepare(
      'SELECT v.version FROM checkpoints c JOIN context_versions v ON v.checkpoint_id = c.id WHERE c.session_id = ?',
    );
    const context = this.db.prepare(
      'SELECT state FROM context_versions WHERE version = ?',
    );
    const pause = pauses();
    for (const id of new Set(
      sessionIds.flatMap((root) => [...this.family(root)]),
    )) {
      await this.eachMessageWith(
        TOLD,
        (message) => {
          filesToldIn(message).forEach(made);
          return false;
        },
        id,
      );
      for (const { version } of contexts.all(id)) {
        const { offloaded, summary } = JSON.parse(
          String(context.get(version!)!.state),
        ) as ContextState;
        Object.values(offloaded).forEach(made);
        made(summary?.historyPath);
        await pause();
      }
      for (const { snapshot } of this.compactions.operations(id))
        made(snapshot.historyPath);
    }
    return files;
  }
  /** Those of these files that a conversation still names. */
  async namedFiles(files: ReadonlySet<string>): Promise<Set<string>> {
    const named = new Set<string>();
    const words = wordsNaming(files);
    for (const texts of [
      ['context_versions', 'state'],
      ['compaction_operations', 'data'],
      ['checkpoints', 'message'],
      // What waits to be sent, and a goal before its first turn: right after the messages, as
      // what waits becomes one of them
      ['input_outbox', 'payload'],
      ['session_goals', 'goal'],
    ] as const)
      await this.eachWith(texts, words, (text) => {
        for (const file of filesNamedIn(text))
          if (files.has(file)) named.add(file);
        return named.size === files.size;
      });
    return named;
  }
  /** Shows `found` every message whose record has one of these words, with its conversation, until it says that it has seen enough. */
  eachMessageWith(
    words: readonly string[],
    found: (message: Message, sessionId: string) => boolean,
    sessionId?: string,
  ): Promise<void> {
    const conversation = this.db.prepare(
      'SELECT session_id FROM checkpoints WHERE rowid = ?',
    );
    return this.eachWith(
      ['checkpoints', 'message'],
      words,
      (text, row) =>
        found(
          JSON.parse(text) as Message,
          sessionId ?? String(conversation.get(row)!.session_id),
        ),
      sessionId,
    );
  }
  /**
   * Shows `found` the texts of a column that have one of these words, until it says that it has
   * seen enough. The history can be long and a message with pictures large, and everything else
   * in the process waits for a query: it is read `atOnce` milliseconds at a time.
   */
  private async eachWith(
    [table, column]: readonly [table: string, column: string],
    words: readonly string[],
    found: (text: string, row: number) => boolean,
    sessionId?: string,
  ): Promise<void> {
    const of = sessionId === undefined ? [] : [sessionId];
    const rows = this.db.prepare(
      `SELECT rowid AS row, CASE WHEN ${words.map(() => `instr(${column}, ?)`).join(' OR ')} THEN ${column} END AS text FROM ${table} WHERE rowid > ?${of.map(() => ' AND session_id = ?').join('')} ORDER BY rowid`,
    );
    let read = 0;
    for (let more = true; more;) {
      more = false;
      const until = performance.now() + this.atOnce;
      for (const { row, text } of rows.iterate(...words, read, ...of)) {
        read = Number(row);
        if (text !== null && found(String(text), read)) return;
        if ((more = performance.now() > until)) break;
      }
      if (more) await nextTick();
    }
  }
  labels(sessionId: string): Record<string, string> {
    return Object.fromEntries(
      this.db
        .prepare('SELECT message_id, label FROM labels WHERE session_id = ?')
        .all(sessionId)
        .map((row) => [String(row.message_id), String(row.label)]),
    );
  }
  setLabel(sessionId: string, messageId: string, label: string): void {
    const clean = label.trim().replace(/\s+/gu, ' ');
    if (
      !this.tree(sessionId).some(
        (checkpoint) => checkpoint.message.id === messageId,
      )
    )
      throw new Error('label names no message');
    if (clean)
      this.db
        .prepare('INSERT OR REPLACE INTO labels VALUES (?, ?, ?)')
        .run(sessionId, messageId, clean);
    else
      this.db
        .prepare('DELETE FROM labels WHERE session_id = ? AND message_id = ?')
        .run(sessionId, messageId);
    this.wrote([sessionId]);
  }
  /** One turn's recorded file changes, oldest turn first, as `/rewind` needs them. */
  rewindLoad(sessionId: string): { turnId: string; entries: RewindEntry[] }[] {
    const turns = new Map<string, { turnId: string; entries: RewindEntry[] }>();
    for (const row of this.db
      .prepare(
        'SELECT turn_id, before_image, after_image FROM file_rewind WHERE session_id = ? ORDER BY recorded, turn_id, path',
      )
      .all(sessionId)) {
      const turnId = String(row.turn_id);
      let turn = turns.get(turnId);
      if (!turn) {
        turn = { turnId, entries: [] };
        turns.set(turnId, turn);
      }
      try {
        turn.entries.push({
          before: JSON.parse(String(row.before_image)) as FileMutationSnapshot,
          after: JSON.parse(String(row.after_image)) as FileMutationSnapshot,
        });
      } catch {
        // A row that is not a snapshot cannot be restored; the turn's other files still can.
      }
    }
    return [...turns.values()];
  }
  /** Replace one turn's rows, then let turns older than the cap go. */
  rewindSave(
    sessionId: string,
    turnId: string,
    entries: RewindEntry[],
    recorded = Date.now(),
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('DELETE FROM file_rewind WHERE session_id = ? AND turn_id = ?')
        .run(sessionId, turnId);
      const insert = this.db.prepare(
        'INSERT INTO file_rewind (session_id, turn_id, path, before_image, after_image, recorded) VALUES (?, ?, ?, ?, ?, ?)',
      );
      for (const entry of entries)
        insert.run(
          sessionId,
          turnId,
          entry.after.path,
          JSON.stringify(entry.before),
          JSON.stringify(entry.after),
          recorded,
        );
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.wrote([sessionId]);
    }
  }
  /** A rewound turn has nothing left to offer. */
  rewindDrop(sessionId: string, turnId: string): void {
    this.db
      .prepare('DELETE FROM file_rewind WHERE session_id = ? AND turn_id = ?')
      .run(sessionId, turnId);
    this.wrote([sessionId]);
  }
  requireBalancedTools(messages: Message[]): void {
    const pending = new Set<string>();
    for (const message of messages) {
      for (const call of message.tool_calls ?? []) pending.add(call.id);
      if (message.role === 'tool') pending.delete(message.tool_call_id!);
    }
    if (pending.size)
      throw new Error('cannot select a checkpoint with pending tool calls');
  }
  exportGraph(
    sessionId: string,
    head?: string | null,
    branchOnly = false,
  ): SessionGraph {
    this.db.exec('BEGIN');
    try {
      const graph: SessionGraph = { root: sessionId, sessions: [] };
      const queue: {
        id: string;
        parent: string | null;
        head?: string | null;
      }[] = [{ id: sessionId, parent: null, head }];
      const owners = new Map<string, string | null>();
      while (queue.length) {
        const item = queue.shift()!;
        if (owners.has(item.id)) {
          if (owners.get(item.id) !== item.parent)
            throw new Error('child session has multiple owners');
          continue;
        }
        owners.set(item.id, item.parent);
        const session = this.get(item.id);
        if (!session) throw new Error('referenced session is missing');
        const selected = item.head === undefined ? session.head : item.head;
        let checkpoints = this.db
          .prepare(
            'SELECT * FROM checkpoints WHERE session_id=? ORDER BY rowid',
          )
          .all(item.id)
          .map((row) => this.decode(row));
        if (branchOnly) {
          const byId = new Map(
            checkpoints.map((checkpoint) => [checkpoint.id, checkpoint]),
          );
          const included = new Set<string>();
          let cursor = selected;
          while (cursor) {
            if (included.has(cursor))
              throw new Error('checkpoint ancestry cycle');
            included.add(cursor);
            const checkpoint = byId.get(cursor);
            if (!checkpoint) throw new Error('checkpoint is missing');
            cursor = checkpoint.parent;
          }
          checkpoints = checkpoints.filter((checkpoint) =>
            included.has(checkpoint.id),
          );
        }
        const checkpointIds = new Set(
          checkpoints.map((checkpoint) => checkpoint.id),
        );
        const contexts = this.db
          .prepare(
            'SELECT v.checkpoint_id,v.state,v.created FROM context_versions v JOIN checkpoints c ON c.id=v.checkpoint_id WHERE c.session_id=? ORDER BY v.version',
          )
          .all(item.id)
          .filter((row) => checkpointIds.has(String(row.checkpoint_id)))
          .map((row) => ({
            checkpoint_id: String(row.checkpoint_id),
            state: storedState(row.state),
            created: Number(row.created),
          }));
        const effective = this.contextState(item.id, selected);
        if (selected && !contexts.some((row) => row.checkpoint_id === selected))
          contexts.push({
            checkpoint_id: selected,
            state: effective,
            created: Date.now(),
          });
        const messageIds = new Set(
          checkpoints.flatMap((checkpoint) =>
            checkpoint.message ? [checkpoint.message.id] : [],
          ),
        );
        const labels = Object.fromEntries(
          Object.entries(this.labels(item.id)).filter(([id]) =>
            messageIds.has(id),
          ),
        );
        const node: SessionGraphNode = {
          session: { ...session, head: selected, parent_id: item.parent },
          checkpoints,
          contexts,
          labels,
          compactions: this.compactions.archive(item.id, checkpointIds),
        };
        graph.sessions.push(node);
        const children = new Set(
          contexts.flatMap((row) => row.state.subagentSessionIds ?? []),
        );
        if (!branchOnly)
          for (const child of this.children(item.id)) children.add(child.id);
        for (const id of children) queue.push({ id, parent: item.id });
      }
      validateSessionGraph(graph);
      this.db.exec('COMMIT');
      return graph;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  importGraph(graph: SessionGraph, workspace: string): Session {
    validateSessionGraph(graph);
    const sessionIds = new Map(
      graph.sessions.map((node) => [node.session.id, 'circle-' + randomUUID()]),
    );
    const checkpointIds = new Map(
      graph.sessions.flatMap((node) =>
        node.checkpoints.map(
          (checkpoint) => [checkpoint.id, randomUUID()] as const,
        ),
      ),
    );
    const operationIds = new Map(
      graph.sessions.flatMap((node) =>
        (node.compactions?.operations ?? []).map(
          (op) => [op.snapshot.operationId, randomUUID()] as const,
        ),
      ),
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const node of graph.sessions) {
        const session = node.session;
        this.db
          .prepare(
            'INSERT INTO sessions (id,workspace,title,model,head,created,updated,parent_id,agent_summary,agent_origin,agent_meta) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
          )
          .run(
            sessionIds.get(session.id)!,
            normalizeWorkspace(workspace),
            session.title,
            session.model,
            session.head ? checkpointIds.get(session.head)! : null,
            session.created,
            session.updated,
            session.parent_id ? sessionIds.get(session.parent_id)! : null,
            session.parent_id && typeof session.agent_summary === 'string'
              ? session.agent_summary
              : null,
            session.parent_id && typeof session.agent_origin === 'string'
              ? session.agent_origin
              : null,
            session.parent_id && typeof session.agent_meta === 'string'
              ? session.agent_meta
              : null,
          );
      }
      for (const node of graph.sessions) {
        for (const checkpoint of orderedCheckpoints(node))
          this.db
            .prepare('INSERT INTO checkpoints VALUES (?,?,?,?,?)')
            .run(
              checkpointIds.get(checkpoint.id)!,
              sessionIds.get(node.session.id)!,
              checkpoint.parent ? checkpointIds.get(checkpoint.parent)! : null,
              JSON.stringify(checkpoint.message),
              checkpoint.created,
            );
        for (const context of node.contexts) {
          const state = structuredClone(context.state);
          if (state.compactionOperationId)
            state.compactionOperationId = operationIds.get(
              state.compactionOperationId,
            );
          if (state.summary?.cutoffCheckpointId)
            state.summary.cutoffCheckpointId = checkpointIds.get(
              state.summary.cutoffCheckpointId,
            )!;
          if (state.summary?.pinnedCheckpointIds)
            state.summary.pinnedCheckpointIds =
              state.summary.pinnedCheckpointIds.map((id) =>
                checkpointIds.get(id)!,
              );
          if (state.subagentSessionIds)
            state.subagentSessionIds = state.subagentSessionIds.map((id) =>
              sessionIds.get(id)!,
            );
          this.db
            .prepare(
              'INSERT INTO context_versions (checkpoint_id,state,created) VALUES (?,?,?)',
            )
            .run(
              checkpointIds.get(context.checkpoint_id)!,
              JSON.stringify(state),
              context.created,
            );
        }
        for (const [id, label] of Object.entries(node.labels))
          this.db
            .prepare('INSERT INTO labels VALUES (?,?,?)')
            .run(sessionIds.get(node.session.id)!, id, label);
        if (node.compactions) {
          const archive = structuredClone(node.compactions);
          const owner = sessionIds.get(node.session.id)!;
          for (const op of archive.operations) {
            op.snapshot.operationId = operationIds.get(
              op.snapshot.operationId,
            )!;
            op.snapshot.sessionId = owner;
            op.snapshot.branchHead = checkpointIds.get(op.snapshot.branchHead)!;
            if (op.snapshot.status === 'running') {
              op.snapshot.status = 'interrupted';
              op.snapshot.recoverable = true;
            }
          }
          for (const attempt of archive.attempts) {
            attempt.id = randomUUID();
            attempt.operationId = operationIds.get(attempt.operationId)!;
            if (attempt.status === 'running') attempt.status = 'cancelled';
          }
          this.compactions.restore(owner, archive);
        }
      }
      this.db.exec('COMMIT');
      this.writeVersion++;
      return this.get(sessionIds.get(graph.root)!)!;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.wrote(sessionIds.values());
    }
  }
  /**
   * The head just after the user message of a turn, before the model answers.
   * A crash between the two leaves this row; a reply, a cancel and a clean
   * error clear it.
   */
  noteTurn(sessionId: string): void {
    const session = this.get(sessionId);
    if (!session?.head) return;
    this.writing([sessionId], () => {
      this.db
        .prepare(
          `INSERT INTO open_turns (session_id, head, started) VALUES (?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET head = excluded.head, started = excluded.started`,
        )
        .run(sessionId, session.head, Date.now());
    });
  }
  /** Drops the open-turn note. Safe while the store is closing. */
  clearTurn(sessionId: string): void {
    try {
      this.writing([sessionId], () => {
        this.db
          .prepare('DELETE FROM open_turns WHERE session_id = ?')
          .run(sessionId);
      });
    } catch {
      /* The store may already be closing. */
    }
  }
  private turnMatches(sessionId: string): boolean {
    const session = this.get(sessionId);
    const row = this.db
      .prepare('SELECT head FROM open_turns WHERE session_id = ?')
      .get(sessionId) as { head: string | null } | undefined;
    return Boolean(row && session && row.head === session.head);
  }
  repairInterrupted(sessionId: string): void {
    const messages = this.messages(sessionId);
    const pending = new Map<string, string>();
    for (const message of messages) {
      for (const call of message.tool_calls ?? [])
        pending.set(call.id, call.name);
      if (message.role === 'tool') pending.delete(message.tool_call_id!);
    }
    if (pending.size) {
      this.append(
        sessionId,
        [...pending].map(([id, name]) => ({
          id: randomUUID(),
          role: 'tool' as const,
          tool_call_id: id,
          name,
          status: 'error' as const,
          content: INTERRUPTED_TOOL_RESULT,
        })),
      );
      this.clearTurn(sessionId);
      return;
    }
    const lastAssistant = messages.findLastIndex(
      (message) => message.role === 'assistant',
    );
    const tail =
      lastAssistant >= 0 ? messages.slice(lastAssistant + 1) : messages;
    if (tail.some((message) => message.internal === 'interrupted')) {
      this.clearTurn(sessionId);
      return;
    }
    const last = messages.filter((message) => !message.internal).at(-1);
    // Only a turn that died while the model was being asked: after this user
    // message, or after the tool results it was about to read, were saved and
    // before any reply moved the head. A saved partial (`interrupted: true`),
    // a finished reply, a shell line and a 1.6 session (no open-turn row) are
    // left alone.
    const unanswered =
      ((last?.role === 'user' && !last.shell) || last?.role === 'tool') &&
      this.turnMatches(sessionId);
    if (unanswered)
      this.append(sessionId, [
        {
          id: randomUUID(),
          role: 'user',
          content: INTERRUPTED_TURN_MESSAGE,
          display: 'Interrupted',
          internal: 'interrupted',
        },
      ]);
    this.clearTurn(sessionId);
  }
  /** Whether this session currently ends at an unreconciled interrupted turn marker or synthetic interrupted tool error. */
  canContinueInterrupted(sessionId: string): boolean {
    const session = this.get(sessionId);
    if (!session?.head) return false;
    const resumed = this.db
      .prepare('SELECT head FROM interrupted_resumes WHERE session_id = ?')
      .get(sessionId) as { head: string } | undefined;
    if (resumed?.head === session.head) return false;
    const messages = this.messages(sessionId);
    const last = messages.findLast(
      (message) =>
        message.internal !== 'job_notice' &&
        message.internal !== 'hook_notice' &&
        message.internal !== 'instructions' &&
        message.internal !== 'workspace-folder' &&
        message.internal !== 'goal-note' &&
        message.internal !== 'restored',
    );
    if (!last) return false;
    if (last.internal === 'interrupted') {
      const lastReal = messages.findLast((message) => !message.internal);
      return Boolean(
        lastReal &&
        ((lastReal.role === 'user' && !lastReal.shell) ||
          lastReal.role === 'tool'),
      );
    }
    return (
      last.role === 'tool' &&
      last.status === 'error' &&
      last.content === INTERRUPTED_TOOL_RESULT
    );
  }
  /** Whether a failure stopped the turn this session ends in, so that it can go on without a new prompt. */
  stoppedByFailure(sessionId: string): boolean {
    const paused = this.pausedTurn(sessionId);
    return (
      (paused !== undefined && paused.head === this.get(sessionId)?.head) ||
      this.canContinueInterrupted(sessionId) ||
      this.canContinueNetworkInterrupted(sessionId)
    );
  }
  /** Mark the current interrupted checkpoint head as claimed once so reopen auto-continue cannot loop. */
  claimInterruptedContinue(sessionId: string): boolean {
    return this.writing([sessionId], () => {
      if (!this.canContinueInterrupted(sessionId)) return false;
      const session = this.get(sessionId);
      if (!session?.head) return false;
      this.db
        .prepare(
          `INSERT INTO interrupted_resumes (session_id, head) VALUES (?, ?)
           ON CONFLICT(session_id) DO UPDATE SET head = excluded.head`,
        )
        .run(sessionId, session.head);
      return true;
    });
  }
  /** Whether a session has any saved row in `session_goals`, even if unreadable. */
  hasGoal(sessionId: string): boolean {
    return (
      this.db
        .prepare('SELECT 1 FROM session_goals WHERE session_id=?')
        .get(sessionId) !== undefined
    );
  }
  /** The goal saved with a session, or undefined when none is saved. Throws UnreadableGoalError when a saved row cannot be read. */
  goal(sessionId: string): SessionGoal | undefined {
    const row = this.db
      .prepare('SELECT goal FROM session_goals WHERE session_id=?')
      .get(sessionId);
    return row
      ? readGoal(String(row.goal), { database: this.dbPath, sessionId })
      : undefined;
  }
  setGoal(sessionId: string, goal?: SessionGoal): void {
    this.writing([sessionId], () => {
      if (!goal)
        this.db
          .prepare('DELETE FROM session_goals WHERE session_id=?')
          .run(sessionId);
      else {
        this.materialize(sessionId);
        this.db
          .prepare(
            'INSERT INTO session_goals VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET goal=excluded.goal',
          )
          .run(sessionId, JSON.stringify(goal));
      }
    });
  }
  addCall(sessionId: string, call: SessionCall): void {
    this.writing([sessionId], () => {
      this.db
        .prepare('INSERT INTO session_calls VALUES (?,?)')
        .run(sessionId, JSON.stringify(call));
    });
  }
  calls(sessionId: string): SessionCall[] {
    return this.db
      .prepare('SELECT call FROM session_calls WHERE session_id=?')
      .all(sessionId)
      .map((row) => JSON.parse(String(row.call)) as SessionCall);
  }
  /** Persist a recoverable model pause (`quota` | `auth` | `rate_limit`) across process restarts. */
  setPausedTurn(pause: ModelPauseState): void {
    try {
      this.writing([pause.sessionId], () => {
        this.db
          .prepare(
            `INSERT INTO paused_turns (session_id, head, reason, message, status, model, paused_at) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(session_id) DO UPDATE SET head = excluded.head, reason = excluded.reason, message = excluded.message, status = excluded.status, model = excluded.model, paused_at = excluded.paused_at`,
          )
          .run(
            pause.sessionId,
            pause.head,
            pause.reason,
            pause.message,
            pause.status ?? null,
            pause.model,
            pause.pausedAt,
          );
      });
    } catch {
      /* The store may already be closing or no longer owned. */
    }
  }
  /** Load any persisted recoverable model pause for `sessionId`. */
  pausedTurn(sessionId: string): ModelPauseState | undefined {
    const row = this.db
      .prepare(
        'SELECT session_id, head, reason, message, status, model, paused_at FROM paused_turns WHERE session_id = ?',
      )
      .get(sessionId) as
      | {
          session_id: string;
          head: string | null;
          reason: string;
          message: string;
          status: number | null;
          model: string;
          paused_at: number;
        }
      | undefined;
    if (!row) return undefined;
    if (
      row.reason !== 'quota' &&
      row.reason !== 'auth' &&
      row.reason !== 'rate_limit'
    )
      return undefined;
    return {
      sessionId: row.session_id,
      head: row.head,
      reason: row.reason as ModelPauseReason,
      message: row.message,
      ...(typeof row.status === 'number' ? { status: row.status } : {}),
      model: row.model,
      pausedAt: row.paused_at,
    };
  }
  /** Clear any persisted recoverable model pause for `sessionId`. */
  clearPausedTurn(sessionId: string): void {
    try {
      this.writing([sessionId], () => {
        this.db
          .prepare('DELETE FROM paused_turns WHERE session_id = ?')
          .run(sessionId);
      });
    } catch {
      /* The store may already be closing or no longer owned. */
    }
  }
  /** Record that a turn ended on a transient network failure at `head` so reopening `-c` can auto-resume once. */
  noteNetworkInterrupted(sessionId: string, head: string | null): void {
    try {
      this.writing([sessionId], () => {
        this.db
          .prepare(
            `INSERT INTO network_interrupts (session_id, head) VALUES (?, ?)
             ON CONFLICT(session_id) DO UPDATE SET head = excluded.head`,
          )
          .run(sessionId, head);
      });
    } catch {
      /* The store may already be closing or no longer owned. */
    }
  }
  /** Clear any recorded reopen-resume marker for a network-interrupted turn. */
  clearNetworkInterrupted(sessionId: string): void {
    try {
      this.writing([sessionId], () => {
        this.db
          .prepare('DELETE FROM network_interrupts WHERE session_id = ?')
          .run(sessionId);
      });
    } catch {
      /* The store may already be closing or no longer owned. */
    }
  }
  /** Whether `sessionId` ended on a recorded network failure at the current head and can auto-continue on reopen. */
  canContinueNetworkInterrupted(sessionId: string): boolean {
    const session = this.get(sessionId);
    if (!session?.head) return false;
    const row = this.db
      .prepare('SELECT head FROM network_interrupts WHERE session_id = ?')
      .get(sessionId) as { head: string | null } | undefined;
    if (!row || row.head !== session.head) return false;
    const last = this.messages(sessionId).findLast(
      (message) => !message.internal,
    );
    return Boolean(
      last && ((last.role === 'user' && !last.shell) || last.role === 'tool'),
    );
  }
  setSummary(sessionId: string, at: string, summary: string): void {
    const checkpoint = this.checkpoint(at);
    if (checkpoint?.session_id !== sessionId || !checkpoint.message)
      throw new Error('invalid summary checkpoint');
    if (
      !this.messages(sessionId).some(
        (message) => message.id === checkpoint.message?.id,
      )
    )
      throw new Error('summary checkpoint is not on the active branch');
    this.setContextState(sessionId, {
      ...this.contextState(sessionId),
      summary: { cutoffMessageId: checkpoint.message.id, text: summary },
    });
  }
  contextState(sessionId: string, head?: string | null): ContextState {
    const session = this.get(sessionId);
    const selected = head === undefined ? session?.head : head;
    // An explicit transaction may observe a different database snapshot from
    // an earlier autocommit read. Never cache that transaction's intermediate state.
    if (!session || this.db.isTransaction)
      return this.readContextState(sessionId, selected).state;
    // The version comes before the rows, so a commit that lands in between moves it again.
    const database = this.databaseVersion();
    if (this.contextCacheVersion !== database) {
      this.dropChangedContexts();
      this.contextCacheVersion = database;
    }
    const cached = this.contextCache.get(sessionId);
    if (cached && cached.head === selected) {
      this.contextCache.delete(sessionId);
      this.contextCache.set(sessionId, cached);
      return structuredClone(cached.state);
    }
    const { state, from } = this.readContextState(sessionId, selected, cached);
    this.contextCache.delete(sessionId);
    this.contextCache.set(sessionId, {
      head: selected,
      state: structuredClone(state),
      from,
    });
    if (
      this.contextLimit !== undefined &&
      this.contextCache.size > this.contextLimit
    )
      this.contextCache.delete(this.contextCache.keys().next().value!);
    return state;
  }
  /**
   * After a commit by another connection. A checkpoint is never rewritten, so the state at a
   * head changes only with a context version added to its session. Versions are only added, and
   * their numbers never used again.
   */
  private dropChangedContexts(): void {
    const newest = Number(
      this.db
        .prepare('SELECT max(version) AS newest FROM context_versions')
        .get()?.newest ?? 0,
    );
    if (!this.contextCache.size) {
      this.contextNewest = newest;
      return;
    }
    if (newest !== this.contextNewest) {
      for (const { id } of this.db
        .prepare(
          'SELECT DISTINCT c.session_id AS id FROM context_versions v JOIN checkpoints c ON c.id = v.checkpoint_id WHERE v.version > ?',
        )
        .all(this.contextNewest))
        this.contextCache.delete(String(id));
      this.contextNewest = newest;
    }
  }
  /** `known`: what holds at an earlier head. The walk ends there when it comes to it. */
  private readContextState(
    sessionId: string,
    head: string | null | undefined,
    known?: KeptContext,
  ): { state: ContextState; from: KeptContext['from'] } {
    let cursor = head;
    const seen = new Set<string>();
    while (cursor) {
      if (known && cursor === known.head)
        return { state: structuredClone(known.state), from: known.from };
      if (seen.has(cursor)) throw new Error('checkpoint ancestry cycle');
      seen.add(cursor);
      const checkpoint = this.checkpoint(cursor);
      if (!checkpoint || checkpoint.session_id !== sessionId)
        throw new Error('invalid checkpoint ancestry');
      const row = this.db
        .prepare(
          'SELECT state FROM context_versions WHERE checkpoint_id = ? ORDER BY version DESC LIMIT 1',
        )
        .get(cursor);
      if (row)
        return {
          state: storedState(row.state),
          from: 'version',
        };
      cursor = checkpoint.parent;
    }
    return { state: emptyContextState(), from: 'nothing' };
  }
  setContextState(
    sessionId: string,
    state: ContextState,
    expectedHead?: string | null,
  ): void {
    this.writing([sessionId], () =>
      this.setContextStateOwned(sessionId, state, expectedHead),
    );
  }
  finalizeCompaction(
    sessionId: string,
    state: ContextState,
    operation: CompactionOperation,
  ): void {
    if (
      operation.snapshot.sessionId !== sessionId ||
      operation.snapshot.status !== 'succeeded' ||
      state.compactionOperationId !== operation.snapshot.operationId
    )
      throw new Error('invalid compaction commit');
    this.writing([sessionId], () =>
      this.setContextStateOwned(
        sessionId,
        state,
        operation.snapshot.branchHead,
        operation,
      ),
    );
  }
  private setContextStateOwned(
    sessionId: string,
    state: ContextState,
    expectedHead?: string | null,
    operation?: CompactionOperation,
  ): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const session = this.get(sessionId);
      if (!session) throw new Error('unknown session');
      if (expectedHead !== undefined && session.head !== expectedHead)
        throw new Error('session changed in another process');
      if (!session.head) throw new Error('context state needs a checkpoint');
      this.db
        .prepare(
          'INSERT INTO context_versions (checkpoint_id, state, created) VALUES (?, ?, ?)',
        )
        .run(session.head, JSON.stringify(state), Date.now());
      if (operation) {
        const updated = this.db
          .prepare(
            'UPDATE compaction_operations SET updated=?,data=? WHERE id=? AND session_id=?',
          )
          .run(
            operation.snapshot.updatedAt,
            JSON.stringify(operation),
            operation.snapshot.operationId,
            sessionId,
          );
        if (Number(updated.changes) !== 1)
          throw new Error('missing compaction operation');
      }
      this.db.exec('COMMIT');
      // Whatever head it was kept for: one later than this, cached before a select back to
      // this one, walks through the new row.
      this.contextCache.delete(sessionId);
      this.writeVersion++;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  projectedMessages(sessionId: string): Message[] {
    const { messages: raw, ids } = this.branch(sessionId);
    const projection = this.contextState(sessionId).summary;
    if (!projection) return raw;
    const index = this.summaryCutoffIndex(sessionId, projection);
    if (index < 0) return raw;
    const checkpoints = new Set(projection.pinnedCheckpointIds);
    const pinned = raw
      .slice(0, index + 1)
      .filter((message, at) =>
        projection.pinnedCheckpointIds
          ? checkpoints.has(ids[at]!)
          : projection.pinnedMessageIds?.includes(message.id),
      );
    return [
      // Before the summary, as they came: after it a prompt reads as a new one, and the work
      // on it is started over
      ...pinned,
      summaryMessage(
        projection.cutoffMessageId,
        projection,
        raw.slice(0, index + 1),
      ),
      ...raw.slice(index + 1),
    ];
  }
  /** The messages of the current head with the checkpoint of each. */
  private branch(sessionId: string): { messages: Message[]; ids: string[] } {
    this.messages(sessionId);
    return this.messageCache.get(sessionId)!;
  }
  summaryCutoffIndex(
    sessionId: string,
    summary: NonNullable<ContextState['summary']>,
  ): number {
    const { messages, ids } = this.branch(sessionId);
    return summary.cutoffCheckpointId
      ? ids.indexOf(summary.cutoffCheckpointId)
      : messages.findIndex((message) => message.id === summary.cutoffMessageId);
  }
  /** The checkpoint of a message that `messages` gave for the current head. */
  messageCheckpointId(sessionId: string, message: Message): string | undefined {
    const { messages, ids } = this.branch(sessionId);
    return ids[messages.indexOf(message)];
  }
  get open(): boolean {
    return !this.closed;
  }
  close(): void {
    if (this.closed) return;
    this.db.close();
    for (const id of this.ownership.keys()) this.releaseSession(id);
    this.closed = true;
  }
}

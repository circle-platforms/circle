import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as nextTick } from 'node:timers/promises';

export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export type TaskState =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'blocked'
  | 'cancelled'
  | 'interrupted'
  | 'needs_review';
export type TaskResource = 'agent' | 'build' | 'ui' | 'browser';
export const TASK_RESOURCES: readonly TaskResource[] = Object.freeze([
  'agent',
  'build',
  'ui',
  'browser',
]);
/** Scheduling grants only: file, tool and credential authorization remain separate. */
export function taskResourceGrants(
  value: unknown,
  host: readonly TaskResource[] = TASK_RESOURCES,
): TaskResource[] {
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some(
      (item) =>
        typeof item !== 'string' ||
        !TASK_RESOURCES.includes(item as TaskResource),
    )
  )
    throw Error(
      'invalid task resource grants; create a new attempt using current host grants',
    );
  const grants = [...new Set(value as TaskResource[])];
  if (
    !grants.includes('agent') ||
    grants.some((resource) => !host.includes(resource))
  )
    throw Error('task resource grants exceed the current host grant');
  return grants;
}
export interface ProposedTask {
  key: string;
  prompt: string;
  access: 'write' | 'readonly';
  acceptanceCriteria: string[];
  /** Only keys in this proposal; the host adds the proposing task as a dependency. */
  dependencies: string[];
  resource?: TaskResource;
}
export interface TaskProposal {
  version: 1;
  source: {
    taskId: string;
    attempt: number;
    sessionId: string;
    runtimeSessionId: string;
    workspace: string;
    baseline: string;
  };
  tasks: ProposedTask[];
}
export interface TaskProposalReceipt {
  artifact: TaskArtifact;
  source: TaskProposal['source'];
  taskKeys: string[];
}
/** A proposal contains recommendations, never caller-selected authority or executable callbacks. */
export function proposedTasks(input: unknown): ProposedTask[] {
  if (!Array.isArray(input) || !input.length || input.length > 100)
    throw Error('a proposal requires 1 to 100 tasks');
  const text = (value: unknown, maximum: number): string => {
    if (typeof value !== 'string' || !value.trim() || value.length > maximum)
      throw Error('invalid proposed task text');
    return value;
  };
  const tasks = input.map((item): ProposedTask => {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw Error('invalid proposed task');
    const value = item as Record<string, unknown>;
    if (
      Object.keys(value).some(
        (key) =>
          ![
            'key',
            'prompt',
            'access',
            'acceptanceCriteria',
            'dependencies',
            'resource',
          ].includes(key),
      )
    )
      throw Error('proposals cannot select task authority');
    const key = text(value.key, 128);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(key))
      throw Error('invalid proposed task key');
    if (value.access !== 'write' && value.access !== 'readonly')
      throw Error('invalid proposed task access');
    if (
      !Array.isArray(value.acceptanceCriteria) ||
      !value.acceptanceCriteria.length ||
      value.acceptanceCriteria.length > 100 ||
      (value.dependencies !== undefined && !Array.isArray(value.dependencies))
    )
      throw Error('invalid proposed task criteria or dependencies');
    const dependencies = (value.dependencies ?? []) as unknown[];
    if (dependencies.length > 100)
      throw Error('too many proposed task dependencies');
    if (
      value.resource !== undefined &&
      (typeof value.resource !== 'string' ||
        !['agent', 'build', 'ui', 'browser'].includes(value.resource))
    )
      throw Error('invalid proposed task resource');
    return {
      key,
      prompt: text(value.prompt, 1024 * 1024),
      access: value.access,
      acceptanceCriteria: value.acceptanceCriteria.map((item) =>
        text(item, 8192),
      ),
      dependencies: [...new Set(dependencies.map((item) => text(item, 128)))],
      ...(value.resource === undefined
        ? {}
        : { resource: value.resource as TaskResource }),
    };
  });
  if (JSON.stringify(tasks).length > 1024 * 1024)
    throw Error('task proposal is too large');
  const byKey = new Map(tasks.map((task) => [task.key, task]));
  if (byKey.size !== tasks.length) throw Error('duplicate proposed task key');
  const visiting = new Set<string>(),
    done = new Set<string>();
  const visit = (key: string) => {
    if (visiting.has(key)) throw Error('proposed task dependency cycle');
    if (done.has(key)) return;
    const task = byKey.get(key);
    if (!task) throw Error('unknown proposed task dependency');
    visiting.add(key);
    for (const dependency of task.dependencies) visit(dependency);
    visiting.delete(key);
    done.add(key);
  };
  for (const task of tasks) visit(task.key);
  return tasks;
}
export interface TaskSpec {
  id: string;
  sessionId?: string;
  parentId?: string;
  workspace: string;
  /** Resolved to a commit before insertion; never inherits uncommitted caller files. */
  baseline?: string;
  dependencies?: string[];
  access: 'write' | 'readonly';
  prompt: string;
  acceptanceCriteria: string[];
  allowedResources?: TaskResource[];
  resource?: TaskResource;
}
export interface TaskRecord {
  spec: TaskSpec & { baseline: string; dependencies: string[] };
  state: TaskState;
  attempt: number;
  worktree?: string;
  runtimeSessionId?: string;
  /** Execution is separate from the task's acceptance result. */
  runtimeState?: TaskState;
  reviewers?: TaskReviewerRecord[];
  branch?: string;
  reason?: string;
  result?: Json;
  /** Earlier attempts a person sent back, oldest first. This attempt's worker is told each reason. */
  sentBack?: TaskSendBack[];
  createdAt: number;
  updatedAt: number;
}
/**
 * A person's decision to send back an attempt that needed review. It is the
 * `result.review` of the attempt it rejected, and an entry in `sentBack` of
 * every later attempt. The field names follow the record of a passing review.
 */
export interface TaskSendBack {
  reviewer: 'human';
  decision: 'rejected';
  /** The attempt sent back, and the candidate patch and HEAD the person was shown. */
  expectedAttempt: number;
  expectedPatchSha256: string;
  head: string;
  reason: string;
  at: number;
}
export interface TaskReviewerRecord {
  sessionId: string;
  workspace: string;
  baseline: string;
  head: string;
  patchSha256: string;
  state: TaskState;
  reason?: string;
  artifact?: { id: string; path: string; sha256: string };
  createdAt: number;
  updatedAt: number;
}
export type TaskReviewerUpdate = Omit<
  TaskReviewerRecord,
  'createdAt' | 'updatedAt'
>;
export interface TaskArtifact {
  id: string;
  taskId: string;
  attempt: number;
  baseline: string;
  path: string;
  sha256: string;
  kind: string;
  createdAt: number;
}
export interface CollaborationEvent {
  cursor: number;
  epoch: string;
  seq: number;
  source: 'collaboration';
  taskId?: string;
  attempt?: number;
  type: string;
  payload: Json;
  createdAt: number;
}
export interface OperationRecord {
  id: string;
  kind: string;
  fingerprint: string;
  taskId?: string;
  attempt?: number;
  state: 'running' | 'succeeded' | 'needs_review';
  result?: Json;
}

const taskKey = (id: string): string =>
  createHash('sha256').update(JSON.stringify(id)).digest('hex');
/** Events removed in one go: everything else in the runtime waits meanwhile. */
const AT_ONCE = 200;
/** A ledger with no more than this left is written anew after a removal. */
const QUICK_TO_COPY = 16 * 1024 * 1024;

/** The tasks an operation was about: enqueuing and retrying name them in their result alone. */
function operationTasks(operation: OperationRecord): string[] {
  if (operation.taskId) return [operation.taskId];
  if (operation.kind === 'enqueue') return operation.result as string[];
  return operation.kind === 'retry'
    ? [(operation.result as { id: string }).id]
    : [];
}

export function taskArtifactDirectory(
  dataDir: string,
  taskId: string,
  attempt: number,
): string {
  return join(dataDir, 'artifacts', taskKey(taskId), String(attempt));
}

/** Dedicated database: no migration or access to the user's Circle session database. */
export class TaskStore {
  readonly epoch = randomUUID();
  private seq = 0;
  private readonly db: DatabaseSync;
  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (
      Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0) >
      1
    ) {
      this.db.close();
      throw new Error('collaboration database requires a newer Circle version');
    }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts(task_id TEXT NOT NULL, attempt INTEGER NOT NULL, record TEXT NOT NULL, PRIMARY KEY(task_id,attempt));
      CREATE TABLE IF NOT EXISTS operations(id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS artifacts(id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(cursor INTEGER PRIMARY KEY AUTOINCREMENT, epoch TEXT NOT NULL, seq INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS removed(task TEXT PRIMARY KEY);
      PRAGMA user_version=1;`);
  }
  transaction<T>(action: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  list(): TaskRecord[] {
    return this.db
      .prepare('SELECT record FROM tasks ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(String(row.record)) as TaskRecord);
  }
  get(id: string): TaskRecord | undefined {
    const row = this.db.prepare('SELECT record FROM tasks WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.record)) as TaskRecord) : undefined;
  }
  put(task: TaskRecord): void {
    const record = JSON.stringify(task);
    this.db
      .prepare(
        'INSERT INTO tasks(id,record) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record',
      )
      .run(task.spec.id, record);
    this.db
      .prepare(
        'INSERT INTO attempts(task_id,attempt,record) VALUES(?,?,?) ON CONFLICT(task_id,attempt) DO UPDATE SET record=excluded.record',
      )
      .run(task.spec.id, task.attempt, record);
  }
  /**
   * Removes the steps recorded of tasks, which are most of the ledger, a few at a time. Gives
   * the last one it has looked at.
   */
  async dropEvents(
    ids: readonly string[],
    stopped: () => boolean,
  ): Promise<number> {
    const range = this.db
      .prepare(
        'SELECT (SELECT MIN(cursor) FROM events) AS first, (SELECT MAX(cursor) FROM events) AS last',
      )
      .get()!;
    const last = Number(range.last);
    const drop = this.db.prepare(
      "DELETE FROM events WHERE cursor>? AND cursor<=? AND json_extract(record,'$.taskId') IN (SELECT value FROM json_each(?))",
    );
    let from = Number(range.first) - 1;
    for (; from < last && !stopped(); from += AT_ONCE) {
      drop.run(from, from + AT_ONCE, JSON.stringify(ids));
      await nextTick();
    }
    return last;
  }
  /**
   * Removes tasks with all that is recorded of them; the events up to `seen` are gone. Their ids
   * are not given again: a worktree, a branch and an integration that stay are known by them.
   */
  remove(ids: readonly string[], seen: number): void {
    const gone = new Set(ids);
    const removed = JSON.stringify(ids);
    const among = 'IN (SELECT value FROM json_each(?))';
    this.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM events WHERE cursor>? AND json_extract(record,'$.taskId') ${among}`,
        )
        .run(seen, removed);
      for (const rows of [
        "artifacts WHERE json_extract(record,'$.taskId')",
        'attempts WHERE task_id',
        'tasks WHERE id',
      ])
        this.db.prepare(`DELETE FROM ${rows} ${among}`).run(removed);
      const operation = this.db.prepare('DELETE FROM operations WHERE id=?');
      for (const row of this.operations())
        if (operationTasks(row).some((id) => gone.has(id)))
          operation.run(row.id);
      const known = this.db.prepare(
        'INSERT OR IGNORE INTO removed(task) VALUES(?)',
      );
      for (const id of ids) known.run(taskKey(id));
    });
    this.shrink();
  }
  /** Whether a task with this id was removed. */
  wasRemoved(id: string): boolean {
    return Boolean(
      this.db.prepare('SELECT 1 FROM removed WHERE task=?').get(taskKey(id)),
    );
  }
  /** What is removed leaves its room, and its text, in the file until that is written anew. */
  private shrink(): void {
    const pragma = (name: string) =>
      Number(this.db.prepare(`PRAGMA ${name}`).get()![name]);
    const used = pragma('page_count') - pragma('freelist_count');
    if (used * pragma('page_size') > QUICK_TO_COPY) return;
    try {
      this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      /* Another connection reads it: the room is used again. */
    }
  }
  attempts(id: string): TaskRecord[] {
    return this.db
      .prepare('SELECT record FROM attempts WHERE task_id=? ORDER BY attempt')
      .all(id)
      .map((row) => JSON.parse(String(row.record)) as TaskRecord);
  }
  /** Update an existing historical attempt without replacing the current one. */
  putHistoricalAttempt(task: TaskRecord): void {
    const result = this.db
      .prepare('UPDATE attempts SET record=? WHERE task_id=? AND attempt=?')
      .run(JSON.stringify(task), task.spec.id, task.attempt);
    if (result.changes !== 1) throw Error('task attempt is missing');
  }
  operation(id: string): OperationRecord | undefined {
    const row = this.db
      .prepare('SELECT record FROM operations WHERE id=?')
      .get(id);
    return row
      ? (JSON.parse(String(row.record)) as OperationRecord)
      : undefined;
  }
  putOperation(operation: OperationRecord): void {
    this.db
      .prepare(
        'INSERT INTO operations(id,record) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET record=excluded.record',
      )
      .run(operation.id, JSON.stringify(operation));
  }
  operations(): OperationRecord[] {
    return this.db
      .prepare('SELECT record FROM operations')
      .all()
      .map((row) => JSON.parse(String(row.record)) as OperationRecord);
  }
  addArtifact(artifact: TaskArtifact): void {
    this.db
      .prepare('INSERT INTO artifacts(id,record) VALUES(?,?)')
      .run(artifact.id, JSON.stringify(artifact));
  }
  artifacts(taskId?: string): TaskArtifact[] {
    const all = this.db
      .prepare('SELECT record FROM artifacts ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(String(row.record)) as TaskArtifact);
    return taskId ? all.filter((artifact) => artifact.taskId === taskId) : all;
  }
  event(type: string, payload: Json, task?: TaskRecord): CollaborationEvent {
    const record: Omit<CollaborationEvent, 'cursor'> = {
      epoch: this.epoch,
      seq: ++this.seq,
      source: 'collaboration',
      type,
      payload,
      ...(task ? { taskId: task.spec.id, attempt: task.attempt } : {}),
      createdAt: Date.now(),
    };
    const result = this.db
      .prepare('INSERT INTO events(epoch,seq,record) VALUES(?,?,?)')
      .run(this.epoch, record.seq, JSON.stringify(record));
    return { ...record, cursor: Number(result.lastInsertRowid) };
  }
  eventsAfter(cursor = 0, limit = 1000): CollaborationEvent[] {
    if (!Number.isSafeInteger(cursor) || cursor < 0)
      throw new Error('invalid event cursor');
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
      throw new Error('invalid event limit');
    return this.db
      .prepare(
        'SELECT cursor,record FROM events WHERE cursor>? ORDER BY cursor LIMIT ?',
      )
      .all(cursor, limit)
      .map(
        (row) =>
          ({
            ...JSON.parse(String(row.record)),
            cursor: Number(row.cursor),
          }) as CollaborationEvent,
      );
  }
  close(): void {
    this.db.close();
  }
}

export interface DeletedConversations {
  gone: (conversation: string) => boolean;
  /**
   * Which of these tasks, each with the conversation that started it, one has used that is left,
   * such as a copy of that conversation.
   */
  used: (started: ReadonlyMap<string, string>) => Promise<ReadonlySet<string>>;
  /** The application is quitting: what is not removed yet goes at its next start. */
  stopped: () => boolean;
}

/** Folders of tasks that are not in the ledger, as a removal that was cut short leaves them. */
function strayFolders(dataDir: string, ids: Iterable<string>): string[] {
  const root = join(dataDir, 'artifacts');
  const known = new Set([...ids].map(taskKey));
  return (existsSync(root) ? readdirSync(root) : [])
    .filter((name) => !known.has(name))
    .map((name) => join(root, name));
}

/** Looks something up in a folder's ledger without opening its tasks. Where there is none, none is made. */
function lookUp<T>(
  dataDir: string,
  otherwise: T,
  read: (db: DatabaseSync) => T,
): T {
  const path = join(dataDir, 'collaboration.sqlite');
  if (!existsSync(path)) return otherwise;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}
/** Whether a conversation has started one of a ledger's tasks that is `gone`. */
const startedByGone = (
  db: DatabaseSync,
  gone: DeletedConversations['gone'],
): boolean =>
  db
    .prepare(
      "SELECT DISTINCT json_extract(record,'$.spec.sessionId') AS id FROM tasks",
    )
    .all()
    .some(({ id }) => id && gone(String(id)));
const records = (rows: Record<string, unknown>[]): TaskRecord[] =>
  rows.map((row) => JSON.parse(String(row.record)) as TaskRecord);

/** Whether a folder's ledger has anything that goes. */
export const hasTasksToForget = (
  dataDir: string,
  gone: DeletedConversations['gone'],
): boolean =>
  lookUp(dataDir, false, (db) => {
    const ids = db.prepare('SELECT id FROM tasks').all();
    return (
      startedByGone(db, gone) ||
      strayFolders(
        dataDir,
        ids.map(({ id }) => String(id)),
      ).length > 0
    );
  });
/** The tasks of a folder, if one of them was started by a conversation that is `gone`. */
export const savedTasks = (
  dataDir: string,
  gone: DeletedConversations['gone'],
): TaskRecord[] =>
  lookUp(dataDir, [], (db) =>
    startedByGone(db, gone)
      ? records(db.prepare('SELECT record FROM tasks ORDER BY rowid').all())
      : [],
  );
/** Every attempt at these tasks of a folder. */
export const savedAttempts = (
  dataDir: string,
  tasks: Iterable<string>,
): TaskRecord[] =>
  lookUp(dataDir, [], (db) =>
    records(
      db
        .prepare(
          'SELECT record FROM attempts WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY task_id,attempt',
        )
        .all(JSON.stringify([...tasks])),
    ),
  );

/**
 * Of these tasks, those that go with conversations that are `gone`, each with the one that
 * started it. One that is `working` stays, one of `kept`, and one that a task which stays came
 * from or waited for.
 */
export function tasksGoing(
  list: readonly TaskRecord[],
  gone: (conversation: string) => boolean,
  kept: ReadonlySet<string>,
  working: (id: string) => boolean,
): Map<string, string> {
  const tasks = new Map(list.map(({ spec }) => [spec.id, spec]));
  const staying = new Set<string>();
  const stay = (id: string | undefined): void => {
    const spec = id === undefined ? undefined : tasks.get(id);
    if (!spec || staying.has(spec.id)) return;
    staying.add(spec.id);
    stay(spec.parentId);
    spec.dependencies.forEach(stay);
  };
  for (const [id, { sessionId }] of tasks)
    if (!sessionId || !gone(sessionId) || kept.has(id) || working(id)) stay(id);
  return new Map(
    [...tasks].flatMap(([id, { sessionId }]) =>
      sessionId && !staying.has(id) ? [[id, sessionId] as const] : [],
    ),
  );
}

/**
 * The tasks that deleted conversations started go, with all that is recorded of each, but for
 * those that a conversation has used which is left. What a task did to files stays, in its
 * worktree.
 */
export async function forgetTasks(
  store: TaskStore,
  dataDir: string,
  { gone, used, stopped }: DeletedConversations,
  working: (id: string) => boolean,
): Promise<void> {
  const going = (kept: ReadonlySet<string>) =>
    tasksGoing(store.list(), gone, kept, working);
  const started = going(new Set());
  if (started.size) {
    const kept = await used(started);
    const seen = await store.dropEvents([...going(kept).keys()], stopped);
    if (stopped()) return;
    // As it is now: a task can have been started again meanwhile
    const ended = [...going(kept).keys()];
    if (ended.length) store.remove(ended, seen);
  }
  const ids = store.list().map((task) => task.spec.id);
  for (const folder of strayFolders(dataDir, ids)) {
    if (stopped()) return;
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

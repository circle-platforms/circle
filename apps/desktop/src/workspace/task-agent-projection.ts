import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CheckpointStore } from '../../../../src/checkpoint_store';
import type { Message } from '../../../../src/types';
import { taskOpening } from './task-executor';
import {
  savedAttempts,
  savedTasks,
  tasksGoing,
  type TaskRecord,
} from './task-store';
import { REVIEW_OPENING } from './task-verification';

/** Read history without creating a scheduler, reconciling state or replaying work. */
export function readArchivedTaskAttempts(options: {
  dataDir: string;
  workspace: string;
  ownerSessionId: string;
}): readonly TaskRecord[] {
  const path = join(options.dataDir, 'collaboration.sqlite');
  try {
    statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const workspace = realpathSync.native(options.workspace);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0) > 1)
      throw Error('collaboration database requires a newer Circle version');
    const records = db
      .prepare('SELECT record FROM attempts ORDER BY task_id,attempt')
      .all()
      .map((row) => JSON.parse(String(row.record)) as TaskRecord)
      .filter(
        (task) =>
          task.spec.sessionId === options.ownerSessionId &&
          task.spec.workspace === workspace,
      );
    const freeze = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      Object.values(value).forEach(freeze);
      Object.freeze(value);
    };
    freeze(records);
    return records;
  } finally {
    db.close();
  }
}

/** Tool output selects an attempt; only the main-process owner-scoped ledger grants identity. */
export function taskToolAgentIds(
  name: string,
  args: Record<string, unknown>,
  output: string,
  attempts: readonly TaskRecord[],
): string[] | undefined {
  if (!name.startsWith('native_tasks_')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  let selection: { id: string; attempt: number }[] = [];
  if (name === 'native_tasks_enqueue' || name === 'native_tasks_analyze') {
    if (
      !Array.isArray(args.tasks) ||
      !parsed ||
      typeof parsed !== 'object' ||
      !('tasks' in parsed) ||
      !Array.isArray(parsed.tasks)
    )
      return undefined;
    const requested = new Set(
      args.tasks.flatMap((task) =>
        task && typeof task === 'object' && typeof task.id === 'string'
          ? [task.id]
          : [],
      ),
    );
    selection = parsed.tasks.flatMap((task) =>
      task &&
      typeof task === 'object' &&
      task.spec &&
      requested.has(task.spec.id) &&
      task.attempt === 1
        ? [{ id: task.spec.id, attempt: 1 }]
        : [],
    );
  } else if (
    [
      'native_tasks_retry',
      'native_tasks_list',
      'native_tasks_wait',
      'native_tasks_adopt_proposal',
    ].includes(name)
  ) {
    const records =
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      'tasks' in parsed
        ? parsed.tasks
        : name === 'native_tasks_retry' &&
            parsed &&
            typeof parsed === 'object' &&
            'task' in parsed
          ? [parsed.task]
          : undefined;
    if (!Array.isArray(records)) return undefined;
    const requested =
      name === 'native_tasks_retry'
        ? [args.id]
        : name === 'native_tasks_wait'
          ? args.ids
          : undefined;
    selection = records.flatMap((record) => {
      if (
        !record ||
        typeof record !== 'object' ||
        !record.spec ||
        typeof record.spec.id !== 'string' ||
        !Number.isSafeInteger(record.attempt)
      )
        return [];
      if (
        requested !== undefined &&
        (!Array.isArray(requested) || !requested.includes(record.spec.id))
      )
        return [];
      return [{ id: record.spec.id, attempt: record.attempt }];
    });
  }
  const ids = selection.flatMap((selected) => {
    const task = attempts.find(
      (task) =>
        task.spec.id === selected.id && task.attempt === selected.attempt,
    );
    return task
      ? [
          task.runtimeSessionId,
          ...(task.reviewers ?? []).map((reviewer) => reviewer.sessionId),
        ].filter((id): id is string => !!id)
      : [];
  });
  return ids.length ? [...new Set(ids)] : undefined;
}

/** What these answer says nothing of who uses a task: a list and the events have every task of the folder, and a task alone can propose. */
const NOT_USE = new Set([
  'native_tasks_list',
  'native_tasks_events',
  'native_tasks_propose',
]);
/** Whether a tool has answered here with the records of tasks that the conversation uses. */
export const usesTasks = ({ role, status, name = '' }: Message): boolean =>
  role === 'tool' &&
  status !== 'error' &&
  name.startsWith('native_tasks_') &&
  !NOT_USE.has(name);
/**
 * Which conversations have used these tasks, each given with the one that started it: a tool
 * has answered there with its record, as in a copy of that one. Looks at all, or at some.
 */
export async function taskUsers(
  store: CheckpointStore,
  started: ReadonlyMap<string, string>,
  among: Iterable<string | undefined> = [undefined],
): Promise<Map<string, Set<string>>> {
  const users = new Map<string, Set<string>>();
  const starters = [...new Set(started.values())];
  for (const conversation of among)
    await store.eachMessageWith(
      ['"native_tasks_'],
      (message, user) => {
        if (!usesTasks(message)) return false;
        const has = (id: string) =>
          message.content.includes(JSON.stringify(id));
        const known = new Set(starters.filter(has));
        if (known.size)
          for (const [task, starter] of started)
            if (known.has(starter) && has(task))
              users.set(task, (users.get(task) ?? new Set()).add(user));
        return false;
      },
      conversation,
    );
  return users;
}

/** A conversation that a task had, and how the only message begins that it got from Circle. */
export interface TaskConversation {
  id: string;
  opening: string;
}
/**
 * The conversations of tasks that go with one that is deleted: of those that it started, or that
 * it is the last to have used, each attempt's and its reviewers'.
 */
export async function conversationsOfTasks(options: {
  store: CheckpointStore;
  /** Has a folder with a ledger of tasks for each project. */
  directory: string;
  deleted: string;
  exists: (conversation: string) => boolean;
  atWork: (ledger: string, task: string) => boolean;
  /** A ledger could not be read. */
  failed: (error: unknown) => void;
}): Promise<TaskConversation[]> {
  const { store, directory } = options;
  const family = store.family(options.deleted);
  const gone = (id: string) => family.has(id) || !options.exists(id);
  const conversations: TaskConversation[] = [];
  const look = async (ledger: string): Promise<void> => {
    const tasks = savedTasks(ledger, gone);
    const going = (kept: ReadonlySet<string>) =>
      tasksGoing(tasks, gone, kept, (id) => options.atWork(ledger, id));
    const started = going(new Set());
    if (!started.size) return;
    // Those of a conversation that went before are there for a copy, which can be this one, or
    // for a task that came from them or waited for them
    const used = await taskUsers(store, started, family);
    const specs = new Map(tasks.map(({ spec }) => [spec.id, spec]));
    const concerned = new Set<string>();
    const concern = (id: string | undefined): void => {
      const spec = id === undefined ? undefined : specs.get(id);
      if (!spec || concerned.has(spec.id)) return;
      concerned.add(spec.id);
      concern(spec.parentId);
      spec.dependencies.forEach(concern);
    };
    for (const [task, starter] of started)
      if (family.has(starter) || used.has(task)) concern(task);
    if (!concerned.size) return;
    const users = await taskUsers(store, started);
    const leaving = going(
      new Set(
        [...started.keys()].filter(
          (task) =>
            !concerned.has(task) ||
            [...(users.get(task) ?? [])].some((user) => !gone(user)),
        ),
      ),
    );
    for (const task of savedAttempts(ledger, leaving.keys())) {
      if (task.runtimeSessionId)
        conversations.push({
          id: task.runtimeSessionId,
          opening: taskOpening(task),
        });
      for (const { sessionId } of task.reviewers ?? [])
        conversations.push({ id: sessionId, opening: REVIEW_OPENING });
    }
  };
  for (const folder of existsSync(directory) ? readdirSync(directory) : [])
    await look(join(directory, folder)).catch(options.failed);
  return conversations;
}
/**
 * Whether a person sent something in the conversation of a task, or gave it a goal, also when
 * that was taken back since or still waits. An answer on a card is part of the task.
 */
export function wroteIn(
  store: CheckpointStore,
  { id, opening }: TaskConversation,
): boolean {
  if (store.hasGoal(id) || store.inputs.list(id).length) return true;
  const sent = store
    .tree(id)
    .map(({ message }) => message)
    .filter(
      ({ role, internal }) =>
        role === 'user' &&
        (!internal || ['goal', 'loop', 'skill'].includes(internal)),
    );
  // One message is Circle's. A person can take its text up again and send it changed
  return sent.some(({ content }, at) => at > 0 || !content.startsWith(opening));
}

export const taskNeedsReconciliation = (
  task: Pick<TaskRecord, 'state'>,
): boolean =>
  ['queued', 'preparing', 'running', 'waiting', 'cancelling'].includes(
    task.state,
  );

/** Disk changes must pass the documents write guard. */
export function assertReadonlyTaskRequest(
  service: string,
  method: string,
): void {
  if (
    service === 'documents' &&
    ![
      'read',
      'refresh',
      'resolveSource',
      'readPlanFolder',
      'readImage',
    ].includes(method)
  )
    throw Error('read-only agent source cannot modify workspace documents');
}

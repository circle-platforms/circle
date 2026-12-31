import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { AgentRuntime } from './runtime.js';
import { normalizeWorkspace } from './paths.js';
import { withPrivateJsonLock, writePrivateJson } from './settings.js';
import { removeFiles, runsOf } from './conversation_files.js';
import { discardOutputOf } from './job_output.js';
import { planFile } from './plan_file.js';

export type SessionLifecycle = 'open' | 'deleting' | 'deleted';
/** How long quitting waits for the files of deleted conversations. In a long history who names them takes longer. */
const FILES_WAIT_MS = 1000;
const PENDING_DELETES_FILE = 'pending-deletes.json';

export interface PendingDeleteEntry {
  id: string;
  sessions: string[];
  files: string[];
  unsentImages: string[];
  projects: string;
}

export interface PendingDeletesRead {
  entries: PendingDeleteEntry[];
  corrupt?: boolean;
  corruptPath?: string;
  error?: string;
}

export const pendingDeletesPath = (home: string): string =>
  join(home, PENDING_DELETES_FILE);

function isPendingDeleteEntry(item: unknown): item is PendingDeleteEntry {
  return (
    !!item &&
    typeof item === 'object' &&
    typeof (item as PendingDeleteEntry).id === 'string' &&
    Array.isArray((item as PendingDeleteEntry).sessions) &&
    Array.isArray((item as PendingDeleteEntry).files) &&
    Array.isArray((item as PendingDeleteEntry).unsentImages) &&
    typeof (item as PendingDeleteEntry).projects === 'string'
  );
}

function preserveCorruptPendingDeletes(home: string): string {
  const src = pendingDeletesPath(home);
  const dest = join(
    home,
    `pending-deletes.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}.json`,
  );
  renameSync(src, dest);
  return dest;
}

export function readPendingDeletes(home: string): PendingDeletesRead {
  const path = pendingDeletesPath(home);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { entries: [] };
    }
    throw error;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {
      entries: [],
      corrupt: true,
      error: error.message,
    };
  }
  if (!Array.isArray(raw)) {
    return {
      entries: [],
      corrupt: true,
      error: 'expected a JSON array',
    };
  }
  const entries = raw.filter(isPendingDeleteEntry);
  if (entries.length !== raw.length) {
    return {
      entries,
      corrupt: true,
      error: `${raw.length - entries.length} invalid pending delete record(s)`,
    };
  }
  return { entries };
}

export function loadPendingDeletes(home: string): PendingDeleteEntry[] {
  const result = readPendingDeletes(home);
  if (result.error) {
    throw new Error(
      `Could not read ${pendingDeletesPath(home)}: ${result.error}`,
    );
  }
  return result.entries;
}

function writePendingDeletes(
  home: string,
  entries: readonly PendingDeleteEntry[],
): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writePrivateJson(pendingDeletesPath(home), entries);
}

export function savePendingDelete(
  home: string,
  entry: PendingDeleteEntry,
): void {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  withPrivateJsonLock(pendingDeletesPath(home), () => {
    const result = readPendingDeletes(home);
    if (result.corrupt === true) preserveCorruptPendingDeletes(home);
    const entries = result.entries.filter((item) => item.id !== entry.id);
    entries.push(entry);
    writePendingDeletes(home, entries);
  });
}

export function removePendingDelete(home: string, id: string): void {
  if (!existsSync(home)) return;
  withPrivateJsonLock(pendingDeletesPath(home), () => {
    const result = readPendingDeletes(home);
    if (result.error) {
      throw new Error(
        `Could not read ${pendingDeletesPath(home)}: ${result.error}`,
      );
    }
    const entries = result.entries.filter((item) => item.id !== id);
    if (entries.length === result.entries.length) return;
    writePendingDeletes(home, entries);
  });
}

/**
 * Finishes persisted conversation file deletions written before removal. When `namedFiles`
 * fails, the entry and its full file list stay on disk so a later start retries it instead
 * of emptying the list.
 */
export async function flushPendingDeletes(
  home: string,
  namedFiles: (files: ReadonlySet<string>) => Promise<Set<string>>,
  onUnsentRemoved?: (paths: readonly string[]) => void,
): Promise<{ finished: number; kept: number }> {
  const entries = loadPendingDeletes(home);
  let finished = 0;
  let kept = 0;
  for (const entry of entries) {
    const files = new Set(entry.files);
    await discardOutputOf(entry.sessions, entry.projects).catch(() => {});
    for (const run of await runsOf(
      new Set(entry.sessions),
      entry.projects,
    ).catch(() => []))
      files.add(run);
    let named: Set<string>;
    try {
      named = files.size ? await namedFiles(files) : new Set();
    } catch {
      savePendingDelete(home, { ...entry, files: [...files] });
      kept++;
      continue;
    }
    for (const file of named) files.delete(file);
    for (const id of entry.sessions) files.add(planFile(id));
    await removeFiles(files, entry.projects);
    if (entry.unsentImages.length) {
      for (const path of entry.unsentImages)
        await rm(path, { force: true, maxRetries: 3 }).catch(() => {});
      onUnsentRemoved?.(entry.unsentImages);
    }
    removePendingDelete(home, entry.id);
    finished++;
  }
  return { finished, kept };
}

/** UI selection belongs to the caller; execution and cleanup belong to the session. */
export class SessionRuntimeManager {
  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly states = new Map<string, SessionLifecycle>();
  private readonly deletions = new Map<string, Promise<void>>();
  /** Deleted conversations whose files are still to go. */
  private readonly clearing = new Map<AgentRuntime, Promise<unknown>>();
  /** Those that go with one that is being deleted. */
  private readonly joined = new Map<string, Set<string>>();
  private closing = false;
  private closePromise?: Promise<void>;
  constructor(
    private readonly factory: (
      workspace: string,
      sessionId?: string,
    ) => AgentRuntime,
  ) {}
  register(runtime: AgentRuntime): AgentRuntime {
    const id = runtime.session.id;
    if (this.closing) throw new Error('session manager is closing');
    const previous = this.runtimes.get(id);
    if (previous && previous !== runtime)
      throw new Error('session already has a runtime');
    if (this.states.get(id) === 'deleted')
      throw new Error('session was deleted');
    this.runtimes.set(id, runtime);
    this.states.set(id, 'open');
    return runtime;
  }
  get(id: string): AgentRuntime | undefined {
    return this.runtimes.get(id);
  }
  values(): IterableIterator<AgentRuntime> {
    return this.runtimes.values();
  }
  lifecycle(id: string): SessionLifecycle {
    return this.states.get(id) ?? 'open';
  }
  open(workspace: string, sessionId?: string): AgentRuntime {
    if (this.closing) throw new Error('session manager is closing');
    if (sessionId) {
      if (this.lifecycle(sessionId) !== 'open')
        throw new Error('session is deleting or deleted');
      const existing = this.get(sessionId);
      if (existing) {
        if (existing.options.workspace !== normalizeWorkspace(workspace))
          throw new Error('session belongs to a different workspace');
        return existing;
      }
    }
    return this.register(
      this.factory(normalizeWorkspace(workspace), sessionId),
    );
  }
  create(workspace: string): AgentRuntime {
    return this.open(workspace);
  }
  reindex(runtime: AgentRuntime, oldId: string): void {
    if (oldId === runtime.session.id) return;
    if (this.runtimes.get(oldId) !== runtime)
      throw new Error('unknown runtime owner');
    if (runtime.busy || runtime.isClosing)
      throw new Error('session is not idle');
    this.runtimes.delete(oldId);
    this.register(runtime);
  }
  async replace(
    id: string,
    workspace: string,
    bind: () => void,
    rollback: () => void,
  ): Promise<AgentRuntime> {
    const previous = this.runtimes.get(id);
    if (
      !previous ||
      previous.busy ||
      previous.isClosing ||
      this.closing ||
      this.lifecycle(id) !== 'open'
    )
      throw Error('session is not idle');
    await previous.close();
    this.runtimes.delete(id);
    try {
      bind();
      return this.open(workspace, id);
    } catch (error) {
      rollback();
      this.open(previous.options.workspace, id);
      throw error;
    }
  }
  /** Resolves when the conversation is gone. Its files go after that, while others can be worked in. */
  delete(id: string, options: { confirmed?: boolean } = {}): Promise<void> {
    if (this.closing)
      return Promise.reject(new Error('session manager is closing'));
    const pending = this.deletions.get(id);
    if (pending) return pending;
    if (this.lifecycle(id) === 'deleted') return Promise.resolve();
    const runtime = this.get(id);
    if (!runtime)
      return Promise.reject(new Error('open the session before deleting it'));
    if (
      !options.confirmed &&
      (runtime.busy ||
        runtime.jobs.list().some((job) => job.status === 'running'))
    )
      return Promise.reject(
        new Error('confirm stopping the session before deleting it'),
      );
    this.states.set(id, 'deleting');
    const deletion = new Promise<void>((gone, failed) => {
      const files = runtime.deleteSession(gone);
      this.clearing.set(
        runtime,
        files.then(gone, failed).finally(() => this.clearing.delete(runtime)),
      );
    })
      .then(() => {
        this.runtimes.delete(id);
        for (const gone of [id, ...runtime.deletedSessions])
          this.states.set(gone, 'deleted');
      })
      .finally(() => {
        this.deletions.delete(id);
        // It failed: those that were to go with it can be opened again
        for (const other of this.joined.get(id) ?? [])
          if (this.lifecycle(other) === 'deleting') this.states.delete(other);
        this.joined.delete(id);
      });
    this.deletions.set(id, deletion);
    return deletion;
  }
  /**
   * Closes a conversation that goes with one that is being deleted, whose runtime deletes it with
   * its own. Nobody can open it meanwhile.
   */
  async join(id: string, other: string): Promise<void> {
    this.joined.set(id, (this.joined.get(id) ?? new Set()).add(other));
    this.states.set(other, 'deleting');
    await this.runtimes.get(other)?.close(false);
    this.runtimes.delete(other);
  }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      const results = await Promise.allSettled([
        ...this.deletions.values(),
        ...[...this.values()]
          .filter((runtime) => !this.clearing.has(runtime))
          .map((runtime) => runtime.close()),
      ]);
      if (this.clearing.size) {
        const late = setTimeout(() => {
          for (const runtime of this.clearing.keys()) runtime.keepFiles();
        }, FILES_WAIT_MS);
        await Promise.all(this.clearing.values());
        clearTimeout(late);
      }
      const failed = results.filter((result) => result.status === 'rejected');
      if (failed.length)
        throw new AggregateError(
          failed.map((result) => result.reason),
          'session cleanup failed',
        );
      this.runtimes.clear();
    })();
    return this.closePromise;
  }
}

import type { AgentRuntime } from './runtime.js';
import { normalizeWorkspace } from './paths.js';

export type SessionLifecycle = 'open' | 'deleting' | 'deleted';
/** How long quitting waits for the files of deleted conversations. In a long history who names them takes longer. */
const FILES_WAIT_MS = 1000;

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

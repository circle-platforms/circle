import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  setImmediate as nextTick,
  setTimeout as delay,
} from 'node:timers/promises';
import { discardOutput, endedRuns } from '../../../../src/job_output.js';
import { isDesktopDataInUse } from '../runtime-failure.ts';
import { forgetClosedTasks } from './collaboration.ts';
import { dropEarlierJournal, takeWriterLease } from './event-stream.ts';
import type { OperationLedger } from './operation-ledger.ts';
import type { TaskService } from './task-service.ts';
import type { DeletedConversations } from './task-store.ts';
import type { TerminalSnapshot } from './terminal.ts';
import {
  JOURNAL,
  TERMINALS,
  type WorkspaceServices,
} from './workspace-services.ts';

/** How long the log of a command is kept after the command ended. */
export const LOG_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 24 * 60 * 60 * 1000;
/** Terminals of a closed folder looked at in one go: their files are read and removed in place. */
const AT_ONCE = 50;
/** In a terminal's folder, beside its log. */
const RECORD = 'metadata.json';
/** In the data folder: since when each conversation that logs name is missing. */
const MISSING = 'missing-conversations.json';
/** How long it has to be missing. The database could only have been set aside. */
const MISSING_MS = 12 * 60 * 60 * 1000;

/**
 * What of a terminal goes: the whole of it, or all but its record, which a tab that replaced it
 * can need. `terminal` is missing when its creation did not finish.
 */
type Unwanted = (
  terminal: TerminalSnapshot | undefined,
  ended: number,
) => 'whole' | 'log' | undefined | false;

export interface CommandLogsOptions {
  /** The data folder of the workspace services. */
  dataDir: string;
  /** The run of the application, as its journals name it. */
  run: string;
  /** The services that are open in this process. */
  open: () => Iterable<WorkspaceServices>;
  /** Whether a conversation still exists. */
  conversation: (id: string) => boolean;
  /** Where Circle keeps what belongs to each project, the output of its commands included. */
  projects: string;
  /** The record of operations, if there is one. */
  ledger: () => Promise<OperationLedger> | undefined;
  tasks: {
    /** Where the tasks of each folder are kept. */
    directory: string;
    /** Those that are open in this process. */
    open: () => Iterable<TaskService>;
    used: DeletedConversations['used'];
  };
  /** Something could not be removed. It is tried again the next day. */
  failed: (error: unknown) => void;
}

/**
 * Removes the logs of commands that nobody needs any more: with their conversation, and a week
 * after the command ended. The records of tasks go with the conversation that started them.
 */
export class CommandLogs {
  readonly #options: CommandLogsOptions;
  #work: Promise<void> = Promise.resolve();
  #closing = false;
  #timer?: ReturnType<typeof setInterval>;

  constructor(options: CommandLogsOptions) {
    this.#options = options;
  }

  /** Sweeps now and every day from now on. */
  start(): void {
    let swept = 0;
    const sweep = () => {
      // By the clock: a timer does not count the hours a computer sleeps. It can be put back.
      if (Math.abs(Date.now() - swept) < SWEEP_EVERY_MS) return;
      swept = Date.now();
      void this.sweep();
    };
    sweep();
    this.#timer = setInterval(sweep, 60 * 60 * 1000);
    this.#timer.unref();
  }

  /**
   * Conversations were deleted: the logs of their commands go, and the records of their tasks.
   * What the commands printed for the model went with the conversation.
   */
  forget(conversations: Iterable<string>): Promise<void> {
    const deleted = new Set(conversations);
    try {
      // Now, not after the work before it: should the application end, the next sweep goes on
      const missing = this.#missing();
      for (const id of deleted) missing.set(id, 0);
      this.#note(missing);
    } catch (error) {
      this.#options.failed(error);
    }
    return this.#clean(
      () =>
        this.#terminals(
          (terminal) => terminal && deleted.has(terminal.owner) && 'whole',
        ),
      () => this.#tasks((conversation) => deleted.has(conversation)),
      async () => (await this.#options.ledger())?.forget(deleted),
    );
  }

  /**
   * The logs past their time go, and those of conversations that are no more: the application
   * can have quit or failed while it removed them.
   */
  sweep(): Promise<void> {
    const now = Date.now();
    const time = now - LOG_KEPT_MS;
    let before = new Map<string, number>();
    const missing = new Map<string, number>();
    const gone = (id: string, after = MISSING_MS) => {
      if (this.#options.conversation(id)) return false;
      const since = before.get(id) ?? now;
      missing.set(id, since);
      return now - since >= after;
    };
    return this.#clean(
      () => {
        before = this.#missing();
      },
      () =>
        this.#terminals((terminal, ended) => {
          if (terminal && gone(terminal.owner)) return 'whole';
          if (ended >= time) return;
          if (!terminal || terminal.managedCommand) return 'whole';
          // A tab that is still in the row stays as long as its conversation does
          return terminal.hidden && 'log';
        }),
      () => this.#endedRuns(),
      () =>
        this.#output(
          (conversation, ended) =>
            ended < time || (!!conversation && gone(conversation)),
        ),
      // Unlike a log a task's record is kept for good, so its conversation is missed for longer
      () => this.#tasks((conversation) => gone(conversation, LOG_KEPT_MS)),
      async () => {
        const ledger = await this.#options.ledger();
        await ledger?.forget(ledger.sessions().filter((id) => gone(id)));
        await ledger?.dropCommandOutput(time);
      },
      () => {
        // With what was deleted meanwhile
        for (const [id, since] of this.#missing())
          if (since !== before.get(id)) missing.set(id, since);
        if (missing.size || before.size) this.#note(missing);
      },
    );
  }

  /** Resolves once the work under way has stopped, after what it is at. */
  async close(): Promise<void> {
    this.#closing = true;
    clearInterval(this.#timer);
    // A large folder can take long to go, and that cannot be stopped: the next start finishes it
    await Promise.race([this.#work, delay(1000, undefined, { ref: false })]);
  }

  /** Conversations that were found missing, each with the time of that: 0 for a deletion here. */
  #missing(): Map<string, number> {
    try {
      const saved = readFileSync(join(this.#options.dataDir, MISSING), 'utf8');
      return new Map(Object.entries<number>(JSON.parse(saved)));
    } catch {
      return new Map();
    }
  }
  #note(missing: Map<string, number>): void {
    mkdirSync(this.#options.dataDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(this.#options.dataDir, MISSING),
      JSON.stringify(Object.fromEntries(missing)),
      { mode: 0o600 },
    );
  }

  /** Runs the steps after the work before them; what fails in one does not keep back the next. */
  #clean(...steps: (() => unknown)[]): Promise<void> {
    return (this.#work = this.#work.then(() =>
      this.#each(steps, (step) => step()),
    ));
  }

  async #each<T>(
    items: Iterable<T>,
    action: (item: T) => unknown,
  ): Promise<void> {
    for (const item of items) {
      if (this.#closing) return;
      try {
        await action(item);
      } catch (error) {
        this.#options.failed(error);
      }
    }
  }

  /** The output Circle's commands left for the model to read back, project by project. */
  #output(unwanted: Parameters<typeof discardOutput>[1]): Promise<void> {
    const { projects, failed } = this.#options;
    return this.#each(folders(projects), (project) =>
      discardOutput(join(projects, project), unwanted, failed),
    );
  }

  /** The records of tasks, folder by folder as the terminals are. */
  #tasks(gone: (conversation: string) => boolean): Promise<void> {
    const { directory: root, open, used } = this.#options.tasks;
    return this.#each(folders(root), (name) => {
      const directory = join(root, name);
      const service = () =>
        [...open()].find((one) => one.directory === directory);
      const deleted = { gone, used, stopped: () => this.#closing };
      return (
        service()?.forget(deleted) ??
        forgetClosedTasks(directory, deleted, () => !!service())
      );
    });
  }

  #endedRuns(): Promise<void> {
    const { projects } = this.#options;
    return this.#each(folders(projects), (project) =>
      this.#each(endedRuns(join(projects, project)), (run) =>
        rm(run, { recursive: true, force: true }),
      ),
    );
  }

  /**
   * Terminals, in every folder Circle has worked in. Most are closed, and some are never opened
   * again, as the worktree of a finished task. An open one is cleaned by its own service, a
   * closed one here, under its writer lease.
   */
  #terminals(unwanted: Unwanted): Promise<void> {
    const root = join(this.#options.dataDir, 'workspaces');
    return this.#each(folders(root, /^[a-f0-9]{64}$/), (name) =>
      this.#folder(join(root, name), unwanted),
    );
  }

  async #folder(directory: string, unwanted: Unwanted): Promise<void> {
    const terminals = folders(join(directory, TERMINALS), /^[a-f0-9-]{36}$/);
    const journal = join(directory, JOURNAL);
    if (
      !terminals.length &&
      !statSync(journal, { throwIfNoEntry: false })?.size
    )
      return;
    do {
      if (this.#closing) return;
      for (const services of this.#options.open())
        if (services.directory === directory)
          // It knows what a tab needs of the terminals before it: they go whole
          return services.discardTerminals(
            (terminal, ended) => !this.#closing && !!unwanted(terminal, ended),
          );
      this.#closedFolder(directory, terminals.splice(0, AT_ONCE), unwanted);
      await nextTick();
    } while (terminals.length);
  }

  /** Never waits: the folder's own service could open meanwhile and find its lease taken. */
  #closedFolder(
    directory: string,
    terminals: string[],
    unwanted: Unwanted,
  ): void {
    const journal = join(directory, JOURNAL);
    let lease;
    try {
      lease = takeWriterLease(journal);
    } catch (error) {
      // Another application has the folder open
      if (isDesktopDataInUse(error)) return;
      throw error;
    }
    const attempt = (action: () => void) => {
      try {
        action();
      } catch (error) {
        this.#options.failed(error);
      }
    };
    try {
      attempt(() => dropEarlierJournal(journal, this.#options.run));
      for (const id of terminals)
        attempt(() => {
          const folder = join(directory, TERMINALS, id);
          const { terminal, ended } = stored(folder);
          const going = unwanted(terminal, ended);
          if (!going) return;
          // The record goes last: a log that cannot be removed now is found by it later. An
          // earlier version left a second copy of the output beside the log.
          for (const name of readdirSync(folder))
            if (name !== RECORD)
              rmSync(join(folder, name), { recursive: true, force: true });
          if (going === 'whole')
            rmSync(folder, { recursive: true, force: true });
        });
    } finally {
      lease.close();
    }
  }
}

/** The folders in a folder, or none where there is no such folder. */
function folders(parent: string, name = /./): string[] {
  try {
    return readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && name.test(entry.name))
      .map((entry) => entry.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** A terminal of a closed folder. It has ended, also when its record says that it runs. */
function stored(folder: string): {
  terminal?: TerminalSnapshot;
  ended: number;
} {
  const record = join(folder, RECORD);
  let terminal: TerminalSnapshot;
  try {
    terminal = JSON.parse(readFileSync(record, 'utf8')) as TerminalSnapshot;
  } catch (error) {
    // Only then is there no record. One that cannot be read now may be a tab in the row.
    if (
      !(error instanceof SyntaxError) &&
      (error as NodeJS.ErrnoException).code !== 'ENOENT'
    )
      throw error;
    return { ended: statSync(folder).mtimeMs };
  }
  if (!terminal.exitedAt) {
    // The application died while it ran: its end is when it is found dead (TerminalManager.discard)
    terminal.exitedAt = new Date().toISOString();
    writeFileSync(`${record}.tmp`, JSON.stringify(terminal, null, 2) + '\n', {
      mode: 0o600,
    });
    renameSync(`${record}.tmp`, record);
  }
  return { terminal, ended: Date.parse(terminal.exitedAt) };
}

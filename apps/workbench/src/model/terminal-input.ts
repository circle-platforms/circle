// What the person types into a shell, on its way to the PTY. One queue per terminal, kept
// here rather than in its screen: a screen can go (a retry, a tab closed or pushed out of
// the panel, the panel itself) while a write is still on its way, and the keys typed
// before it went belong to the shell, not to the screen that took them.
//
// The queue keeps the order the keys were typed in, with one write in flight at a time
// whichever screen writes. Keys typed while a write is in flight join the next one. A
// screen attaches as the writer. When it goes, it goes on writing what it had taken,
// by the terminal's id, until nothing is left: keys are never kept for a screen that
// may come back minutes later. What cannot be written is dropped with a record and a
// report, never written later: keys for a shell that has gone, and keys queued behind
// a write that has not finished within STALL_MS.

export type TerminalInputItem =
  | { kind: 'data'; data: string }
  /** Encoded by the writer, after the terminal's modes are replayed (bracketed paste). */
  | { kind: 'paste'; text: string };

export type TerminalInputPhase =
  'received' | 'write-start' | 'write-done' | 'write-failed' | 'dropped';

/** Metadata only: how much and why, never what was typed. */
export type TerminalInputRecord = {
  terminal: string;
  phase: TerminalInputPhase;
  bytes: number;
  reason?: string;
};

export type TerminalInputWriter = {
  /** Why input cannot reach the shell now (it has exited, input is not allowed), if so. */
  blocked: () => string | undefined;
  /** Sends one item, also after its screen has gone. */
  write: (item: TerminalInputItem) => Promise<void>;
  /** Input that was typed and did not reach the shell, failed or dropped. */
  onError: (
    reason: unknown,
    item: TerminalInputItem,
    phase: 'write-failed' | 'dropped',
  ) => void;
};

/** A write in flight longer than this holds no keys behind it: they are dropped. */
export const STALL_MS = 5000;

/** When to look again; injectable so a check needs no real wait. */
export type InputClock = {
  schedule: (run: () => void, ms: number) => () => void;
};
const realClock: InputClock = {
  schedule: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

/** What the main process says when the shell a write was for has gone. */
const GONE =
  /^terminal (?:is not running|is stopping|not found|manager is closed)$/;
/** Whether a failure means the shell has gone (closed, restarted, exited). */
export const shellGone = (message: string) => GONE.test(message);

/** How many bytes an item carries, for records that never carry the text. */
export const inputBytes = (item: TerminalInputItem) =>
  new TextEncoder().encode(item.kind === 'data' ? item.data : item.text).length;

/**
 * A paste as xterm sends it: line ends as carriage returns, and the bracketed-paste
 * marks around it when the shell asked for them. Used when the screen that would
 * encode it has gone, with the last mode that screen knew.
 */
export function encodePaste(text: string, bracketed: boolean): string {
  const lines = text.replace(/\r?\n/g, '\r');
  return bracketed ? `\x1b[200~${lines}\x1b[201~` : lines;
}

export class TerminalInputQueue {
  readonly #terminal: string;
  readonly #onPhase: (record: TerminalInputRecord) => void;
  readonly #onIdle: () => void;
  readonly #items: TerminalInputItem[] = [];
  #writer: TerminalInputWriter | undefined;
  /** The writer's screen has gone: it writes what is left, then lets go. */
  #leaving = false;
  #writing = false;
  /** The write in flight has taken longer than STALL_MS: nothing waits behind it. */
  #stalled = false;
  readonly #clock: InputClock;
  readonly #stallMs: number;

  /**
   * onPhase observes each step (and may act on it, as a check does); onIdle is told when
   * nothing is left to write and no writer is attached.
   */
  constructor(
    terminal: string,
    {
      onPhase = () => {},
      onIdle = () => {},
      clock = realClock,
      stallMs = STALL_MS,
    }: {
      onPhase?: (record: TerminalInputRecord) => void;
      onIdle?: () => void;
      clock?: InputClock;
      stallMs?: number;
    } = {},
  ) {
    this.#terminal = terminal;
    this.#onPhase = onPhase;
    this.#onIdle = onIdle;
    this.#clock = clock;
    this.#stallMs = stallMs;
  }

  /** Items waiting to be written, not counting one in flight. */
  get pending(): number {
    return this.#items.length;
  }

  /** Whether a write is in flight. */
  get writing(): boolean {
    return this.#writing;
  }

  /** Whether a writer is attached, or still writing what its gone screen took. */
  get attached(): boolean {
    return !!this.#writer;
  }

  /** Keys or a paste the person typed into this terminal. */
  receive(item: TerminalInputItem): void {
    if (item.kind === 'data' && !item.data) return;
    this.#phase('received', inputBytes(item));
    if (this.#stalled) {
      this.#drop({ ...item }, STALLED);
      return;
    }
    const tail = this.#items.at(-1);
    if (item.kind === 'data' && tail?.kind === 'data') tail.data += item.data;
    else this.#items.push({ ...item });
    this.#pump();
  }

  /**
   * The screen that writes from now on. The last one attached writes; the one it
   * replaces stops after any write it has in flight. Returns the detach for this
   * writer: its screen has gone, and it writes what is left by itself.
   */
  attach(writer: TerminalInputWriter): () => void {
    this.#writer = writer;
    this.#leaving = false;
    this.#pump();
    return () => {
      if (this.#writer !== writer) return;
      this.#leaving = true;
      this.#pump();
    };
  }

  #idle(): void {
    if (this.#leaving && !this.#writing && !this.#items.length) {
      this.#writer = undefined;
      this.#leaving = false;
    }
    if (this.#writer || this.#writing || this.#items.length) return;
    try {
      this.#onIdle();
    } catch {
      // Letting go of an idle queue never changes what reaches the shell.
    }
  }

  #phase(phase: TerminalInputPhase, bytes: number, reason?: string): void {
    try {
      this.#onPhase({
        terminal: this.#terminal,
        phase,
        bytes,
        ...(reason ? { reason } : {}),
      });
    } catch {
      // An observer never changes what reaches the shell.
    }
  }

  /** Input that will not be written: recorded and reported, never kept for later. */
  #drop(
    item: TerminalInputItem,
    reason: string,
    writer = this.#writer,
    cause: unknown = new Error(reason),
  ): void {
    this.#phase('dropped', inputBytes(item), reason);
    writer?.onError(cause, item, 'dropped');
  }

  #dropQueued(reason: string, writer = this.#writer): void {
    for (const item of this.#items.splice(0)) this.#drop(item, reason, writer);
  }

  #pump(): void {
    while (!this.#writing && this.#writer && this.#items.length) {
      const writer = this.#writer;
      const item = this.#items.shift()!;
      const bytes = inputBytes(item);
      const blocked = writer.blocked();
      if (blocked) {
        this.#phase('dropped', bytes, blocked);
        writer.onError(new Error(blocked), item, 'dropped');
        continue;
      }
      this.#writing = true;
      this.#phase('write-start', bytes);
      // The observer may have swapped the writer: the one attached now writes.
      const current = this.#writer ?? writer;
      let sent: Promise<void>;
      try {
        sent = current.write(item);
      } catch (reason) {
        sent = Promise.reject(reason);
      }
      // A write that does not finish in time keeps nothing waiting behind it.
      const unstall = this.#clock.schedule(() => {
        this.#stalled = true;
        this.#dropQueued(STALLED);
      }, this.#stallMs);
      const settled = () => {
        unstall();
        this.#writing = false;
        this.#stalled = false;
      };
      sent.then(
        () => {
          settled();
          this.#phase('write-done', bytes);
          this.#pump();
        },
        (reason: unknown) => {
          settled();
          const text =
            reason instanceof Error ? reason.message : String(reason);
          // The shell has gone (closed, restarted): these keys and those behind them
          // will not reach it.
          if (GONE.test(text)) {
            this.#drop(item, text, this.#writer ?? current, reason);
            this.#dropQueued(text, this.#writer ?? current);
          } else {
            this.#phase('write-failed', bytes, text);
            current.onError(reason, item, 'write-failed');
          }
          this.#pump();
        },
      );
    }
    this.#idle();
  }
}

const STALLED = 'the write before did not finish';

const queues = new Map<string, TerminalInputQueue>();

/**
 * The one queue of a terminal, by its owner, id and epoch, for every screen of it in
 * this window. A queue with nothing left to write and no writer is let go; one that
 * still holds keys waits for the terminal's next screen.
 */
export function terminalInputQueue(
  owner: string,
  id: string,
  epoch: string,
  onPhase?: (record: TerminalInputRecord) => void,
): TerminalInputQueue {
  const key = JSON.stringify([owner, id, epoch]);
  const existing = queues.get(key);
  if (existing) return existing;
  const queue: TerminalInputQueue = new TerminalInputQueue(id, {
    onPhase,
    onIdle: () => {
      if (queues.get(key) === queue) queues.delete(key);
    },
  });
  queues.set(key, queue);
  return queue;
}

/**
 * Keystrokes typed into a terminal by the keyboard claim rather than by xterm. The claim
 * cancels the keydown it types, so xterm should never see that keystroke; if its data
 * ever comes from one, it is not written twice. A second, real keystroke of the same
 * character is the person's, and is written.
 */
export class KeystrokeMarks {
  readonly #typed = new WeakSet<object>();

  mark(keystroke: object): void {
    this.#typed.add(keystroke);
  }

  /** Whether the claim already typed what this keystroke makes. */
  typed(keystroke: object | undefined): boolean {
    return !!keystroke && this.#typed.has(keystroke);
  }
}

/** The keystrokes this window's keyboard claim typed. */
export const claimedKeystrokes = new KeystrokeMarks();

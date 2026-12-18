// What the person types into a shell, on its way to the PTY. One queue per terminal, kept
// here rather than in its screen: a screen can go and come back (a retry, a reload of its
// view, a tab opened again) while a write is still on its way, and the keys typed meanwhile
// belong to the shell, not to the screen that took them.
//
// The queue keeps the order the keys were typed in, with one write in flight at a time
// whichever screen writes. Keys typed while a write is in flight join the next one. A
// screen attaches as the writer; when it goes, what it had not sent waits for the next.
// Nothing is dropped without a record and a report.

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
  /**
   * Sends one item. Resolves false when this writer can no longer send it (its screen
   * went while a paste waited): the item goes back to the head for the next writer.
   */
  write: (item: TerminalInputItem) => Promise<boolean | void>;
  /** Input that was typed and did not reach the shell, failed or dropped. */
  onError: (
    reason: unknown,
    item: TerminalInputItem,
    phase: 'write-failed' | 'dropped',
  ) => void;
};

const size = (item: TerminalInputItem) =>
  new TextEncoder().encode(item.kind === 'data' ? item.data : item.text).length;

export class TerminalInputQueue {
  readonly #terminal: string;
  readonly #onPhase: (record: TerminalInputRecord) => void;
  readonly #onIdle: () => void;
  readonly #items: TerminalInputItem[] = [];
  #writer: TerminalInputWriter | undefined;
  #writing = false;

  /**
   * onPhase observes each step (and may act on it, as a check does); onIdle is told when
   * nothing is left to write and no writer is attached.
   */
  constructor(
    terminal: string,
    {
      onPhase = () => {},
      onIdle = () => {},
    }: {
      onPhase?: (record: TerminalInputRecord) => void;
      onIdle?: () => void;
    } = {},
  ) {
    this.#terminal = terminal;
    this.#onPhase = onPhase;
    this.#onIdle = onIdle;
  }

  /** Items waiting to be written, not counting one in flight. */
  get pending(): number {
    return this.#items.length;
  }

  /** Whether a write is in flight. */
  get writing(): boolean {
    return this.#writing;
  }

  /** Whether a writer is attached. */
  get attached(): boolean {
    return !!this.#writer;
  }

  /** Keys or a paste the person typed into this terminal. */
  receive(item: TerminalInputItem): void {
    if (item.kind === 'data' && !item.data) return;
    this.#phase('received', size(item));
    const tail = this.#items.at(-1);
    if (item.kind === 'data' && tail?.kind === 'data') tail.data += item.data;
    else this.#items.push({ ...item });
    this.#pump();
  }

  /**
   * The screen that writes from now on. The last one attached writes; the one it
   * replaces stops after any write it has in flight, and what it had not sent is the new
   * one's. Returns the detach for this writer.
   */
  attach(writer: TerminalInputWriter): () => void {
    this.#writer = writer;
    this.#pump();
    return () => {
      if (this.#writer !== writer) return;
      this.#writer = undefined;
      this.#idle();
    };
  }

  #idle(): void {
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

  #pump(): void {
    while (!this.#writing && this.#writer && this.#items.length) {
      const writer = this.#writer;
      const item = this.#items.shift()!;
      const bytes = size(item);
      const blocked = writer.blocked();
      if (blocked) {
        this.#phase('dropped', bytes, blocked);
        writer.onError(new Error(blocked), item, 'dropped');
        continue;
      }
      this.#writing = true;
      this.#phase('write-start', bytes);
      // The observer may have swapped the writer: the one attached now writes.
      const current = this.#writer;
      if (!current) {
        this.#items.unshift(item);
        this.#writing = false;
        return;
      }
      let sent: Promise<boolean | void>;
      try {
        sent = current.write(item);
      } catch (reason) {
        sent = Promise.reject(reason);
      }
      sent.then(
        (result) => {
          this.#writing = false;
          if (result === false) {
            this.#items.unshift(item);
            // The writer that could not send it has gone; wait for the next one.
            if (this.#writer === current) this.#writer = undefined;
          } else this.#phase('write-done', bytes);
          this.#pump();
        },
        (reason: unknown) => {
          this.#writing = false;
          this.#phase(
            'write-failed',
            bytes,
            reason instanceof Error ? reason.message : String(reason),
          );
          (this.#writer ?? current).onError(reason, item, 'write-failed');
          this.#pump();
        },
      );
    }
    this.#idle();
  }
}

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

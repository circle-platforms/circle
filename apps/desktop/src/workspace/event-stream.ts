import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  openSync,
  readSync,
  statSync,
  truncateSync,
} from 'node:fs';
import { open, mkdir, chmod } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import type { FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DesktopDataInUseError } from '../runtime-failure.ts';
import type { WorkspaceServiceEvent } from '../workspace-protocol.ts';

const LEASE_SUFFIX = '.owner.sqlite';

export interface StreamCursor {
  offset: number;
  seq: number;
}
export interface PersistedWorkspaceEvent extends WorkspaceServiceEvent {
  cursor: StreamCursor;
  /** Producer sequence is distinct from this journal's global sequence. */
  sourceSeq?: number;
  sourceEpoch?: string;
}
export type EventInput = Omit<WorkspaceServiceEvent, 'epoch' | 'seq' | 'at'> & {
  sourceSeq?: number;
  sourceEpoch?: string;
};
export interface ReplayPage {
  events: PersistedWorkspaceEvent[];
  cursor: StreamCursor;
  hasMore: boolean;
}
export interface EventStreamOptions {
  ringBytes?: number;
  maxEventBytes?: number;
  sync?: boolean;
  maxPendingBytes?: number;
  /**
   * The run of the application that the journal serves. One that another run began is started
   * over: only the windows of that run held a cursor into it. Without a run it goes on.
   */
  run?: string;
  /** Fault injection only; production defaults to fsync before publication. */
  beforeWrite?: () => Promise<void>;
}

/**
 * How SQLite is told to open the writer lease. On macOS its build picks a way to lock each
 * file as it opens it, by one question to the kernel; when that question fails it locks
 * with a `.lock` entry beside the file instead. A holder of that entry and a holder of the
 * file's own lock do not see each other, so each takes the lease. The lease is exclusion
 * and nothing else: it names the file's own lock, which is the only one on other systems.
 */
export function leaseDatabaseName(
  leasePath: string,
  platform: string = process.platform,
): string {
  if (platform !== 'darwin') return leasePath;
  // pathToFileURL resolves a POSIX path against the Windows drive on a Windows
  // host, so build the URL from the path itself: the platform argument, not
  // the host, decides the form. Each segment is encoded the way a file URL
  // encodes it.
  const encoded = leasePath
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
  return `file://${encoded}?vfs=unix-posix`;
}

/**
 * The writer lease of a workspace's journal, held until it is closed. It is a SQLite RESERVED
 * lock of its own: cross-process ownership and kernel crash release without stale PID files.
 */
export function takeWriterLease(path: string): DatabaseSync {
  const lease = new DatabaseSync(leaseDatabaseName(path + LEASE_SUFFIX));
  try {
    lease.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    return lease;
  } catch (cause) {
    lease.close();
    const busy = /locked|busy/i.test(
      cause instanceof Error ? cause.message : String(cause),
    );
    if (busy) throw new DesktopDataInUseError({ cause });
    throw new Error(
      'workspace event journal writer lease could not be acquired',
      { cause },
    );
  }
}

/**
 * Empties a journal that `run` did not begin, as its first record says, and one without a
 * complete record: nobody holds a cursor into it. The file stays, since another program may
 * have it open, and it needs only be written to, as opening the journal does. The caller has
 * the writer lease.
 */
export function dropEarlierJournal(path: string, run: string): void {
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || !file.size) return;
  let begunBy: unknown;
  const fd = openSync(path, 'r');
  try {
    const pieces: Buffer[] = [];
    const chunk = Buffer.alloc(65536);
    for (let position = 0; ;) {
      const length = readSync(fd, chunk, 0, chunk.length, position);
      if (!length) break;
      const part = chunk.subarray(0, length);
      const end = part.indexOf(10);
      if (end >= 0) {
        pieces.push(part.subarray(0, end));
        begunBy = JSON.parse(Buffer.concat(pieces).toString('utf8'))?.epoch;
        break;
      }
      pieces.push(Buffer.from(part));
      position += length;
    }
  } catch {
    /* Not a record of ours. */
  } finally {
    closeSync(fd);
  }
  if (typeof begunBy !== 'string' || !begunBy.startsWith(`${run}:`))
    truncateSync(path);
}

/**
 * The lines of a file from an offset on, each with the offset after it. Only a line feed ends
 * one: JSON has other line separators as they are. A last line without its end is left out.
 */
export async function* linesOf(
  handle: FileHandle,
  start: number,
  end?: number,
  longest = Infinity,
): AsyncGenerator<{ text: string; end: number }> {
  let offset = start;
  let lineStart = start;
  let pieces: Buffer[] = [];
  const limit = end ?? (await handle.stat()).size;
  while (offset < limit) {
    const chunk = Buffer.alloc(Math.min(65536, limit - offset));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
    if (!bytesRead) break;
    offset += bytesRead;
    let rest = chunk.subarray(0, bytesRead);
    let newline: number;
    while ((newline = rest.indexOf(10)) >= 0) {
      pieces.push(rest.subarray(0, newline));
      rest = rest.subarray(newline + 1);
      lineStart = offset - rest.length;
      const text = Buffer.concat(pieces).toString('utf8');
      pieces = [];
      yield { text, end: lineStart };
    }
    pieces.push(rest);
    if (offset - lineStart > longest)
      throw Error('workspace event journal record exceeds limit');
  }
}

/** Append-only evidence journal. Publication happens only after durable append.
 * A short final line from a killed producer is truncated on open; malformed complete
 * records fail closed. The ring is a cache, never the source of replay truth.
 */
export class WorkspaceEventStream {
  readonly epoch: string;
  private handle!: FileHandle;
  private writerLease?: DatabaseSync;
  private offset = 0;
  private seq = 0;
  private pending: Promise<unknown> = Promise.resolve();
  private failure: Error | undefined;
  private closed = false;
  private closing = false;
  private closePromise?: Promise<void>;
  private pendingBytes = 0;
  private ring: PersistedWorkspaceEvent[] = [];
  private ringSize = 0;
  private listeners = new Set<(event: PersistedWorkspaceEvent) => void>();
  readonly path: string;
  private options: EventStreamOptions;
  private constructor(path: string, options: EventStreamOptions) {
    this.path = path;
    this.options = options;
    this.epoch = (options.run ? `${options.run}:` : '') + randomUUID();
  }

  static async open(path: string, options: EventStreamOptions = {}) {
    const stream = new WorkspaceEventStream(path, options);
    await mkdir(dirname(path), { recursive: true });
    try {
      stream.writerLease = takeWriterLease(path);
      await chmod(path + LEASE_SUFFIX, 0o600);
      if (options.run) dropEarlierJournal(path, options.run);
      // Windows append-only handles cannot truncate a crash tail. The writer
      // lease serializes appends; use read/write access and explicit offsets.
      stream.handle = await open(
        path,
        constants.O_RDWR | constants.O_CREAT,
        0o600,
      );
      if (!(await stream.handle.stat()).isFile())
        throw Error(
          'workspace event journal must be a regular file, not a directory or device',
        );
      for await (const row of stream.lines(0)) {
        const event = JSON.parse(row.text) as PersistedWorkspaceEvent;
        stream.validateRecord(event, row.end);
        stream.offset = row.end;
        stream.seq = event.seq;
        stream.cache(event);
      }
      // lines() deliberately omits only an unterminated final record.
      if ((await stream.handle.stat()).size !== stream.offset)
        await stream.handle.truncate(stream.offset);
      return stream;
    } catch (error) {
      try {
        await stream.handle?.close();
      } finally {
        stream.writerLease?.close();
        stream.writerLease = undefined;
      }
      throw error;
    }
  }

  get cursor(): StreamCursor {
    return { offset: this.offset, seq: this.seq };
  }
  get cachedBytes() {
    return this.ringSize;
  }
  subscribe(listener: (event: PersistedWorkspaceEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  append(input: EventInput): Promise<PersistedWorkspaceEvent> {
    return this.appendBatch([input]).then((events) => events[0]);
  }

  /** Bridge an independently sequenced service without destroying its cursor. */
  appendSource(event: WorkspaceServiceEvent): Promise<PersistedWorkspaceEvent> {
    const { seq, epoch, at: _at, ...input } = event;
    if (!Number.isSafeInteger(seq) || seq < 1 || !epoch)
      return Promise.reject(Error('invalid workspace source sequence'));
    return this.append({ ...input, sourceSeq: seq, sourceEpoch: epoch });
  }

  appendBatch(
    inputs: readonly EventInput[],
  ): Promise<PersistedWorkspaceEvent[]> {
    if (this.closing || this.closed)
      return Promise.reject(Error('workspace event stream is closed'));
    // Snapshot before scheduling so later producer mutation cannot rewrite history.
    let snapshot: EventInput[];
    let queuedBytes: number;
    try {
      const json = JSON.stringify(inputs);
      queuedBytes = Buffer.byteLength(json);
      snapshot = JSON.parse(json);
    } catch (cause) {
      return Promise.reject(
        new Error('workspace event is not serializable', { cause }),
      );
    }
    if (
      this.pendingBytes + queuedBytes >
      (this.options.maxPendingBytes ?? Infinity)
    )
      return Promise.reject(
        Error(
          'workspace event journal backpressure; producer must await append before retrying',
        ),
      );
    this.pendingBytes += queuedBytes;
    const operation = this.pending.then(async () => {
      if (this.closed) throw Error('workspace event stream is closed');
      if (this.failure) throw this.failure;
      const events: PersistedWorkspaceEvent[] = [];
      const lines: string[] = [];
      let offset = this.offset;
      let seq = this.seq;
      for (const input of snapshot) {
        const event = {
          ...input,
          epoch: this.epoch,
          seq: ++seq,
          at: new Date().toISOString(),
          cursor: { offset: 0, seq },
        };
        // Offset length can change as the decimal offset grows; converge exactly.
        let line = '';
        for (;;) {
          line = JSON.stringify(event) + '\n';
          const end = offset + Buffer.byteLength(line);
          if (event.cursor.offset === end) break;
          event.cursor.offset = end;
        }
        if (Buffer.byteLength(line) > (this.options.maxEventBytes ?? Infinity))
          throw Error(
            'workspace event exceeds maximum size; store the original as a file artifact',
          );
        offset = event.cursor.offset;
        events.push(event);
        lines.push(line);
      }
      try {
        await this.options.beforeWrite?.();
        const buffer = Buffer.from(lines.join(''));
        let written = 0;
        while (written < buffer.length) {
          const result = await this.handle.write(
            buffer,
            written,
            buffer.length - written,
            this.offset + written,
          );
          if (!result.bytesWritten)
            throw Error('workspace event journal made no write progress');
          written += result.bytesWritten;
        }
        if (this.options.sync !== false) await this.handle.sync();
      } catch (cause) {
        this.failure = new Error(
          'workspace event journal persistence failed; no events were published',
          { cause },
        );
        throw this.failure;
      }
      this.offset = offset;
      this.seq = seq;
      for (const event of events) {
        this.cache(event);
        for (const listener of this.listeners) {
          // Consumer errors cannot turn a committed append into a failed retry.
          try {
            listener(event);
          } catch {
            /* consumer must reconnect using cursor */
          }
        }
      }
      return events;
    });
    this.pending = operation
      .finally(() => {
        this.pendingBytes -= queuedBytes;
      })
      .catch(() => undefined);
    return operation;
  }

  async replay(
    after: StreamCursor = { offset: 0, seq: 0 },
    limit = 256,
  ): Promise<ReplayPage> {
    await this.pending;
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw Error('invalid replay page size');
    if (
      !Number.isSafeInteger(after.offset) ||
      !Number.isSafeInteger(after.seq) ||
      after.offset < 0 ||
      after.seq < 0 ||
      after.offset > this.offset ||
      after.seq > this.seq
    )
      throw Error('invalid workspace event cursor');
    const events: PersistedWorkspaceEvent[] = [];
    let seq = after.seq;
    for await (const row of this.lines(after.offset, this.offset)) {
      const event = JSON.parse(row.text) as PersistedWorkspaceEvent;
      if (event.seq !== seq + 1 || event.cursor.offset !== row.end)
        throw Error('workspace event cursor gap');
      events.push(event);
      seq = event.seq;
      if (events.length === limit) break;
    }
    const cursor = events.at(-1)?.cursor ?? after;
    if (cursor.offset === this.offset && cursor.seq !== this.seq)
      throw Error('workspace event cursor gap');
    return { events, cursor, hasMore: cursor.offset < this.offset };
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      await this.pending;
      this.closed = true;
      this.listeners.clear();
      try {
        await this.handle.close();
      } finally {
        this.writerLease?.close();
        this.writerLease = undefined;
      }
    })();
    return this.closePromise;
  }

  private validateRecord(event: PersistedWorkspaceEvent, end: number) {
    if (
      !event ||
      event.seq !== this.seq + 1 ||
      event.cursor?.seq !== event.seq ||
      event.cursor?.offset !== end ||
      typeof event.epoch !== 'string' ||
      !event.epoch
    )
      throw Error('corrupt workspace event journal');
  }
  private cache(event: PersistedWorkspaceEvent) {
    const size = Buffer.byteLength(JSON.stringify(event));
    const bound = this.options.ringBytes ?? 2 * 1024 * 1024;
    this.ring.push(event);
    this.ringSize += size;
    while (this.ringSize > bound && this.ring.length)
      this.ringSize -= Buffer.byteLength(JSON.stringify(this.ring.shift()));
  }
  private lines(start: number, end?: number) {
    return linesOf(
      this.handle,
      start,
      end,
      this.options.maxEventBytes ?? Infinity,
    );
  }
}

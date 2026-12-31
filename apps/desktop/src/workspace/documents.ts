import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  constants,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  unlink,
} from 'node:fs/promises';
import type { BigIntStats, Dirent } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { ScanPacer } from './scan-pacer.ts';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  DEFAULT_CREDENTIAL_FILES,
  protectedNameMessage,
  protectedWorkspaceName,
} from '../../../../src/file_patterns.ts';

export interface WorkspaceDocument {
  /** Stable across reads, saves and refreshes of the same workspace path. */
  id: string;
  /** A workspace-relative path, never an untrusted renderer-provided absolute path. */
  path: string;
  content: string;
  revision: string;
  mtime: number;
  size: number;
  /** Ordinary permission bits captured from the same open file as content/revision. */
  mode?: number;
}

export interface WorkspaceDocumentChange {
  path: string;
  /** null deletes an existing file after checking its revision. */
  content: string | null;
  /** null explicitly means that the file must not exist yet. */
  expectedRevision: string | null;
}

export interface WorkspaceDocumentRestore extends WorkspaceDocumentChange {
  /** Trusted journal metadata, excluding setuid/setgid/sticky bits. */
  mode?: number;
}

export interface WorkspaceDocumentEdit extends WorkspaceDocumentChange {
  content: string;
}

export interface WorkspaceFileEntry {
  id: string;
  path: string;
  mtime: number;
  size: number;
}

export interface WorkspaceFilesSnapshot {
  version: number;
  files: WorkspaceFileEntry[];
  changes: {
    kind: 'added' | 'changed' | 'removed';
    file: WorkspaceFileEntry;
  }[];
  truncated: boolean;
}

/**
 * What a window is told when files changed: which, by path. The listing stays behind, as it is
 * long in a large folder and would be told whole again with every change.
 */
export function changedFiles(snapshot: WorkspaceFilesSnapshot) {
  return {
    version: snapshot.version,
    changes: snapshot.changes.map(({ kind, file }) => ({
      kind,
      file: { path: file.path },
    })),
    truncated: snapshot.truncated,
  };
}

export interface WorkspaceEditFailure {
  path: string;
  kind: 'conflict' | 'cancelled' | 'invalid' | 'io';
  message: string;
  /** Present on a revision conflict; null means the file was deleted. */
  current?: WorkspaceDocument | null;
}

export interface WorkspaceChangeResult {
  status: 'applied' | 'rejected' | 'partial';
  applied: WorkspaceDocument[];
  /** Includes a replacement even if reading its resulting document failed. */
  committedPaths: string[];
  failures: WorkspaceEditFailure[];
  /** Inputs not committed, including the failed input. Safe to present for recovery. */
  remaining: WorkspaceDocumentChange[];
}

export interface WorkspaceEditResult extends WorkspaceChangeResult {
  remaining: WorkspaceDocumentEdit[];
}

/** Native exact-file capabilities can narrow this service's existing root authority. */
export interface WorkspaceDocumentAccess {
  check(path: string): void;
  checkFile(path: string, identity: string | null): void;
  committed(path: string, identity: string | null): void;
}

export interface WorkspaceDocumentsOptions {
  access?: WorkspaceDocumentAccess;
  credentialFiles?: string[];
  maxBytes?: number;
  /** The largest picture the window is sent to draw. */
  maxPictureBytes?: number;
  maxFiles?: number;
  maxDepth?: number;
  ignoredDirectories?: string[];
  /** Whose filesystem rules apply; Windows lets another program hold a file for a moment. */
  platform?: NodeJS.Platform;
}

const TORN_READ_ATTEMPTS = 5;
const TORN_READ_PAUSE_MS = 20;
// How long a save waits on Windows for another program to let go of the file.
const HELD_FILE_WAIT_MS = 2000;
// Node reports a Windows error that has no POSIX name as UNKNOWN, as it does for a file
// another program has mapped into memory, which a virus scan or an indexer may do for a
// moment after a save. The wait is the same as for a file held open.
const HELD_FILE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'UNKNOWN']);
export class TornReadError extends Error {}

export class DocumentConflictError extends Error {
  readonly code = 'DOCUMENT_CONFLICT';
  constructor(
    readonly path: string,
    readonly expectedRevision: string | null,
    readonly current: WorkspaceDocument | null,
  ) {
    super(`file changed on disk: ${path}`);
    this.name = 'DocumentConflictError';
  }
}

export class DocumentPathError extends Error {
  readonly code = 'DOCUMENT_PATH_DENIED';
}

const ignoredDirectories = [
  '.git',
  'node_modules',
  '.circle',
  '.venv',
  'dist',
  'build',
  'coverage',
];
const rootQueues = new Map<string, Promise<void>>();
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
/** What a read of a file that is not text says; the window shows it in its own words. */
export const NOT_TEXT = 'binary files cannot be edited as text';
/** The pictures the window draws where a file opens, by name; their first bytes must agree. */
const PICTURES: Record<
  string,
  { mime: string; is: (bytes: Buffer) => boolean }
> = {
  png: {
    mime: 'image/png',
    is: (b) => b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  },
  jpg: {
    mime: 'image/jpeg',
    is: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  jpeg: {
    mime: 'image/jpeg',
    is: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  },
  gif: {
    mime: 'image/gif',
    is: (b) => /^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')),
  },
  webp: {
    mime: 'image/webp',
    is: (b) =>
      b.subarray(0, 4).toString('latin1') === 'RIFF' &&
      b.subarray(8, 12).toString('latin1') === 'WEBP',
  },
};
export function pictureType(path: string): string | undefined {
  return PICTURES[path.split('.').pop()!.toLowerCase()]?.mime;
}

/** The text of an open file up to the size it was opened with, in pieces, or a refusal of one that is not text. */
async function* textPieces(
  handle: FileHandle,
  size: bigint,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const text = (bytes?: Buffer): string => {
    let piece: string;
    try {
      piece = decoder.decode(bytes, { stream: bytes !== undefined });
    } catch {
      throw Error(NOT_TEXT);
    }
    if (piece.includes('\0')) throw Error(NOT_TEXT);
    return piece;
  };
  const chunk = Buffer.allocUnsafe(1 << 18);
  for (let position = 0; position < Number(size);) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(
      chunk,
      0,
      Math.min(chunk.length, Number(size) - position),
      position,
    );
    if (!bytesRead) break;
    position += bytesRead;
    yield text(chunk.subarray(0, bytesRead));
  }
  yield text();
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * File access for an already granted workspace. The main process owns this
 * instance; callers still validate their workspace grant before selecting it.
 * All in-process writers sharing this root serialize their compare-and-save.
 */
export class WorkspaceDocuments {
  readonly root: string;
  private rootIdentity: string;
  private readonly options: Required<Omit<WorkspaceDocumentsOptions, 'access'>>;
  private readonly access?: WorkspaceDocumentAccess;
  private identities = new Map<string, string>();
  private indexed = new Map<
    string,
    { file: WorkspaceFileEntry; stamp: string }
  >();
  private version = 0;
  private indexedTruncated = false;
  private catalogQueue: Promise<void> = Promise.resolve();
  private listeners = new Set<{
    next: (snapshot: WorkspaceFilesSnapshot) => void;
    error?: (error: Error) => void;
    version: number;
  }>();
  private watcher?: FSWatcher;
  private poll?: NodeJS.Timeout;
  private pollIntervalMs?: number;
  private debounce?: NodeJS.Timeout;
  private pacer?: ScanPacer;
  private closed = false;

  constructor(root: string, options: WorkspaceDocumentsOptions = {}) {
    // Use the same OS resolver as fs.promises.realpath() in target(). The JS
    // resolver can retain Windows 8.3 names that the native resolver expands.
    this.access = options.access;
    this.root = realpathSync.native(resolve(root));
    const info = statSync(this.root, { bigint: true });
    if (!info.isDirectory())
      throw new DocumentPathError('workspace is not a folder');
    this.rootIdentity = `${info.dev}:${info.ino}`;
    this.options = {
      credentialFiles: [
        ...DEFAULT_CREDENTIAL_FILES,
        ...(options.credentialFiles ?? []),
      ],
      maxBytes: options.maxBytes ?? Infinity,
      maxPictureBytes: options.maxPictureBytes ?? Infinity,
      maxFiles: options.maxFiles ?? Infinity,
      maxDepth: options.maxDepth ?? Infinity,
      ignoredDirectories: options.ignoredDirectories ?? ignoredDirectories,
      platform: options.platform ?? process.platform,
    };
  }

  /**
   * Go on with the folder that is at this path now: the host has seen that the one granted was
   * deleted and another made in its place. Every file is compared by its content, so a change
   * prepared against the old folder still conflicts here.
   */
  adoptRoot(): void {
    if (this.closed) throw Error('workspace documents are closed');
    const info = statSync(this.root, { bigint: true });
    if (!info.isDirectory() || realpathSync.native(this.root) !== this.root)
      throw new DocumentPathError('workspace is not a folder');
    this.rootIdentity = `${info.dev}:${info.ino}`;
    // The system's watcher still holds the deleted folder
    if (!this.poll) return;
    this.stopWatching();
    this.startWatching();
    this.pacer?.request();
  }

  /** Keep a cached workspace service aligned with saved approval settings. */
  setCredentialFiles(patterns: string[]): void {
    this.options.credentialFiles = [...DEFAULT_CREDENTIAL_FILES, ...patterns];
  }

  private async serial<T>(
    run: () => Promise<T>,
    signal?: AbortSignal,
    mutationQueue = true,
  ): Promise<T> {
    if (this.closed) throw Error('workspace documents are closed');
    signal?.throwIfAborted();
    const previous = mutationQueue
      ? (rootQueues.get(this.root) ?? Promise.resolve())
      : this.catalogQueue;
    let release!: () => void;
    const next = new Promise<void>((done) => {
      release = done;
    });
    if (mutationQueue) rootQueues.set(this.root, next);
    else this.catalogQueue = next;
    await previous;
    try {
      if (this.closed) throw Error('workspace documents are closed');
      signal?.throwIfAborted();
      const info = await lstat(this.root, { bigint: true });
      if (
        info.isSymbolicLink() ||
        !info.isDirectory() ||
        `${info.dev}:${info.ino}` !== this.rootIdentity
      )
        throw new DocumentPathError(
          'selected workspace moved; grant the folder again',
        );
      return await run();
    } finally {
      release();
      if (mutationQueue && rootQueues.get(this.root) === next)
        rootQueues.delete(this.root);
    }
  }

  private async target(
    raw: string,
    allowMissing = false,
  ): Promise<{ full: string; path: string }> {
    const parts = this.checkSpelling(raw);
    let current = this.root;
    let existingParent = this.root;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      try {
        const info = await lstat(current, { bigint: true });
        if (index === parts.length - 1)
          this.access?.checkFile(raw, `${info.dev}:${info.ino}`);
        if (info.isSymbolicLink())
          throw new DocumentPathError('symbolic link was not granted');
        if (index < parts.length - 1 && !info.isDirectory())
          throw new DocumentPathError('file parent is not a folder');
        if (index < parts.length - 1) existingParent = current;
      } catch (error) {
        if (!(allowMissing && missing(error))) throw error;
        if (index === parts.length - 1) this.access?.checkFile(raw, null);
      }
    }
    await this.realInside(existingParent);
    this.access?.check(raw);
    return { full: current, path: parts.join('/') };
  }

  /** Where a path leads, which has to be in the workspace. */
  private async realInside(path: string): Promise<string> {
    const real = await realpath(path);
    const local = relative(this.root, real);
    if (local === '..' || local.startsWith('..' + sep) || isAbsolute(local))
      throw new DocumentPathError('file moved outside the selected workspace');
    return real;
  }

  /** Whether a path may be named at all. It reads nothing from the disk. */
  private checkSpelling(raw: string): string[] {
    if (
      !raw ||
      raw.includes('\0') ||
      raw.includes('\\') ||
      isAbsolute(raw) ||
      /^[A-Za-z]:/.test(raw)
    )
      throw new DocumentPathError('use a workspace-relative file path');
    this.access?.check(raw);
    const parts = raw.split('/');
    if (parts.some((part) => !part || part === '.' || part === '..'))
      throw new DocumentPathError('path traversal not allowed');
    // Check every spelling, not just the real target: aliases must never hide a
    // credential or expose the repository's internal state as an editable file.
    for (const part of parts) {
      // The default macOS volume is case-insensitive, although the sandbox's
      // pattern matcher only folds case on Windows. Do not let .ENV or .GIT
      // spelling variants extend this native workspace grant. An MCP tool's file
      // parameter is refused by the same rule (src/file_access.ts).
      if (
        protectedWorkspaceName(
          part,
          this.options.credentialFiles,
          process.platform,
        )
      )
        throw new DocumentPathError(protectedNameMessage(part));
    }
    return parts;
  }

  /** A linked Git worktree is another checkout of the project, not part of this folder. */
  private async isLinkedWorktree(
    folder: string,
    entries: Dirent[],
  ): Promise<boolean> {
    if (!entries.some((entry) => entry.name === '.git' && entry.isFile()))
      return false;
    try {
      return /^gitdir:.*[\\/]worktrees[\\/]/.test(
        await readFile(join(folder, '.git'), 'utf8'),
      );
    } catch {
      return false;
    }
  }

  private identity(path: string): string {
    let id = this.identities.get(path);
    if (!id) {
      id = randomUUID();
      this.identities.set(path, id);
    }
    return id;
  }

  // What a save just put on disk. Another program can write the file between
  // our rename and this read. Reporting its version as ours would let the
  // editor take that write for the saved file and overwrite it on the next
  // save. Then describe our own write with a revision no read can produce: the
  // next read shows the change, and a save before it meets a conflict.
  private async readWritten(
    full: string,
    path: string,
    content: string,
  ): Promise<WorkspaceDocument> {
    const written = decode.decode(Buffer.from(content, 'utf8'));
    try {
      const document = await this.readTarget(full, path);
      if (document.content === written) return document;
    } catch (error) {
      if (!(error instanceof TornReadError)) throw error;
    }
    return {
      id: this.identity(path),
      path,
      content: written,
      revision: createHash('sha256')
        .update(`overwritten:${randomUUID()}:`)
        .update(written)
        .digest('hex'),
      mtime: Date.now(),
      size: Buffer.byteLength(written, 'utf8'),
    };
  }

  // A file written while it is read (by the agent, a formatter or Git) gives a
  // torn read. Read it again a few times before telling the person, since the
  // next read normally sees the whole new file.
  private async readTarget(
    full: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceDocument> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.readTargetOnce(full, path, signal);
      } catch (error) {
        if (!(error instanceof TornReadError) || attempt >= TORN_READ_ATTEMPTS)
          throw error;
        await delay(TORN_READ_PAUSE_MS * attempt, undefined, { signal });
      }
    }
  }

  private tooLarge(size: number | bigint): Error {
    return Error(
      `file is too large to edit: ${size} bytes, and the limit is ${this.options.maxBytes} bytes`,
    );
  }

  // What a read of one regular file makes of its open handle, when the file is the granted one
  // before and after it. A folder on the way can have been changed for a link after the path was
  // checked: what was opened has to be the file that the path names in the workspace now.
  private async readOpen<T>(
    full: string,
    path: string,
    signal: AbortSignal | undefined,
    read: (handle: FileHandle, info: BigIntStats) => Promise<T>,
  ): Promise<{ value: T; before: BigIntStats; after: BigIntStats }> {
    signal?.throwIfAborted();
    const handle = await open(
      full,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const before = await handle.stat({ bigint: true });
      this.access?.check(path);
      this.access?.checkFile(path, `${before.dev}:${before.ino}`);
      if (!before.isFile()) throw new DocumentPathError('not a regular file');
      if (before.nlink > 1n)
        throw new DocumentPathError('hard-linked files were not granted');
      const named = await lstat(await this.realInside(full), { bigint: true });
      if (named.dev !== before.dev || named.ino !== before.ino)
        throw new TornReadError(
          `file changed while reading: ${path}; read it again`,
        );
      const value = await read(handle, before);
      const after = await handle.stat({ bigint: true });
      this.access?.check(path);
      this.access?.checkFile(path, `${after.dev}:${after.ino}`);
      return { value, before, after };
    } finally {
      await handle.close();
    }
  }

  private async readTargetOnce(
    full: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceDocument> {
    const {
      value: bytes,
      before,
      after,
    } = await this.readOpen(full, path, signal, async (handle, info) => {
      if (
        Number.isFinite(this.options.maxBytes) &&
        info.size > BigInt(this.options.maxBytes)
      )
        throw this.tooLarge(info.size);
      const bytes = await handle.readFile({ signal });
      if (bytes.length > this.options.maxBytes)
        throw this.tooLarge(bytes.length);
      return bytes;
    });
    if (
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      before.size !== after.size
    )
      throw new TornReadError(
        `file changed while reading: ${path}; read it again`,
      );
    // Bytes that are not UTF-8 are a file that is not text: said in the file view's
    // words, never the decoder's
    let content: string;
    try {
      content = decode.decode(bytes);
    } catch {
      throw Error(NOT_TEXT);
    }
    if (content.includes('\0')) throw Error(NOT_TEXT);
    const revision = createHash('sha256')
      .update(
        `${after.dev}:${after.ino}:${after.mtimeNs}:${after.ctimeNs}:${after.size}:`,
      )
      .update(bytes)
      .digest('hex');
    return {
      id: this.identity(path),
      path,
      content,
      revision,
      mtime: Number(after.mtimeMs),
      size: bytes.length,
      mode: Number(after.mode & 0o777n),
    };
  }

  /**
   * The text of a file over the limit of an edit, piece by piece, and what `use` made of it: a
   * read holds only the lines it gives, so no size keeps a file from being read. Undefined for a
   * missing file and for one within the limit, which are read whole. The same checks apply, and a
   * file that is not text is refused.
   */
  async readLarge<T>(
    path: string,
    use: (pieces: AsyncIterable<string>) => Promise<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ value: T } | undefined> {
    const { signal } = options;
    return this.serial(async () => {
      const target = await this.target(path, true);
      try {
        const { value } = await this.readOpen(
          target.full,
          target.path,
          signal,
          async (handle, info) =>
            Number.isFinite(this.options.maxBytes) &&
            info.size > BigInt(this.options.maxBytes)
              ? { value: await use(textPieces(handle, info.size, signal)) }
              : undefined,
        );
        return value;
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    }, signal);
  }

  async read(
    path: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceDocument> {
    return this.serial(async () => {
      const target = await this.target(path);
      return this.readTarget(target.full, target.path, options.signal);
    }, options.signal);
  }

  /**
   * A picture of the workspace, as the window draws one where a file opens: its bytes, when
   * its name and its first bytes agree on a type the window draws, within a size limit. The
   * same grants and checks as a text read apply.
   */
  async readImage(
    path: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ path: string; mime: string; data: string; size: number }> {
    return this.serial(async () => {
      const target = await this.target(path);
      const picture = PICTURES[target.path.split('.').pop()!.toLowerCase()];
      if (!picture) throw Error('not a picture the window shows');
      const { value: bytes } = await this.readOpen(
        target.full,
        target.path,
        options.signal,
        async (handle, info) => {
          if (
            Number.isFinite(this.options.maxPictureBytes) &&
            info.size > BigInt(this.options.maxPictureBytes)
          )
            throw Error('picture is too large to show');
          const bytes = await handle.readFile({ signal: options.signal });
          if (bytes.length > this.options.maxPictureBytes)
            throw Error('picture is too large to show');
          return bytes;
        },
      );
      if (!picture.is(bytes))
        throw Error('file is not the picture its name says');
      return {
        path: target.path,
        mime: picture.mime,
        data: bytes.toString('base64'),
        size: bytes.length,
      };
    }, options.signal);
  }

  /** That a path names a regular file the window may open, read without decoding it. */
  async locate(
    path: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ path: string }> {
    return this.serial(async () => {
      const target = await this.target(path);
      if (!(await lstat(target.full)).isFile())
        throw new DocumentPathError('not a regular file');
      return { path: target.path };
    }, options.signal);
  }

  private async current(
    path: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceDocument | null> {
    const target = await this.target(path, true);
    try {
      return await this.readTarget(target.full, target.path, signal);
    } catch (error) {
      if (missing(error)) return null;
      throw error;
    }
  }

  /** Preparation-time read, including an explicit missing-file version. */
  async snapshot(
    path: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceDocument | null> {
    return this.serial(
      () => this.current(path, options.signal),
      options.signal,
    );
  }

  private async check(
    edit: WorkspaceDocumentChange,
    signal?: AbortSignal,
  ): Promise<WorkspaceDocument | null> {
    if (
      (edit.content !== null && typeof edit.content !== 'string') ||
      (edit.expectedRevision !== null &&
        typeof edit.expectedRevision !== 'string')
    )
      throw Error('content and expected revision are required');
    if (
      edit.content !== null &&
      (Buffer.byteLength(edit.content) > this.options.maxBytes ||
        edit.content.includes('\0'))
    )
      throw Error('content is too large or is binary');
    const current = await this.current(edit.path, signal);
    if ((current?.revision ?? null) !== edit.expectedRevision)
      throw new DocumentConflictError(
        edit.path,
        edit.expectedRevision,
        current,
      );
    if (edit.content === null && current === null)
      throw Error('cannot delete a missing file');
    return current;
  }

  private async stage(
    edit: WorkspaceDocumentEdit,
    signal?: AbortSignal,
    restoreMode?: number,
  ): Promise<{ full: string; temporary: string; identity: string }> {
    const { full } = await this.target(edit.path, true);
    await mkdir(dirname(full), { recursive: true });
    await this.target(edit.path, true);
    const temporary = join(
      dirname(full),
      `.circle-document-${randomUUID()}.tmp`,
    );
    const originalMode = await stat(full).then(
      (info) => info.mode & 0o777,
      (error) => {
        if (missing(error)) return undefined;
        throw error;
      },
    );
    const desiredMode = restoreMode ?? originalMode;
    const handle = await open(temporary, 'wx', desiredMode ?? 0o600);
    let identity: string;
    try {
      await handle.writeFile(edit.content, { encoding: 'utf8', signal });
      // Creation applies umask. Reapply only an existing file's mode; new files
      // must retain the user's creation mask rather than gaining permissions.
      if (desiredMode !== undefined) await handle.chmod(desiredMode);
      await handle.sync();
      const stagedStat = await handle.stat({ bigint: true });
      identity = `${stagedStat.dev}:${stagedStat.ino}`;
    } catch (error) {
      await handle.close();
      await rm(temporary, { force: true });
      throw error;
    }
    await handle.close();
    return { full, temporary, identity };
  }

  private async commit(
    edit: WorkspaceDocumentChange,
    staged: { full: string; temporary?: string },
  ): Promise<void> {
    if (edit.content === null) await unlink(staged.full);
    else await rename(staged.temporary!, staged.full);
  }

  // Replace or delete the file while its revision still matches. On Windows a
  // program that has the file open, as a virus scan or Git reading it does,
  // makes that fail with EBUSY, EPERM, EACCES or UNKNOWN until it lets go: wait
  // for it a moment, checking the revision before each attempt so no write is lost.
  private async commitChecked(
    edit: WorkspaceDocumentChange,
    staged: { full: string; temporary?: string },
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + HELD_FILE_WAIT_MS;
    for (let attempt = 1; ; attempt++) {
      await this.check(edit, signal);
      signal?.throwIfAborted();
      this.access?.check(edit.path);
      try {
        return await this.commit(edit, staged);
      } catch (error) {
        if (
          this.options.platform !== 'win32' ||
          !HELD_FILE_CODES.has((error as NodeJS.ErrnoException).code ?? '') ||
          Date.now() >= deadline
        )
          throw error;
      }
      await delay(Math.min(10 * attempt, 100), undefined, { signal });
    }
  }

  async save(
    path: string,
    content: string,
    expectedRevision: string | null,
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceDocument> {
    return this.serial(async () => {
      const edit = { path, content, expectedRevision };
      await this.check(edit, options.signal);
      const staged = await this.stage(edit, options.signal);
      try {
        // External programs do not share our queue. Re-check after staging, as
        // close to the atomic replacement as the filesystem permits.
        await this.commitChecked(edit, staged, options.signal);
        this.access?.committed(path, staged.identity);
        return await this.readWritten(staged.full, path, content);
      } finally {
        await rm(staged.temporary, { force: true });
      }
    }, options.signal);
  }

  async applyEdits(
    edits: WorkspaceDocumentEdit[],
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceEditResult> {
    return this.applyChanges(edits, options) as Promise<WorkspaceEditResult>;
  }

  async applyChanges(
    edits: WorkspaceDocumentChange[],
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceChangeResult> {
    return this.serial(
      () => this.applyChangesUnlocked(edits, options),
      options.signal,
    );
  }

  private async applyChangesUnlocked(
    edits: WorkspaceDocumentChange[],
    options: { signal?: AbortSignal; restoreModes?: Map<string, number> } = {},
  ): Promise<WorkspaceChangeResult> {
    const applied: WorkspaceDocument[] = [];
    const committedPaths: string[] = [];
    const staged: { full: string; temporary?: string; identity?: string }[] =
      [];
    let result: WorkspaceChangeResult | undefined;
    let active = 0;
    try {
      if (new Set(edits.map((edit) => edit.path)).size !== edits.length)
        throw new DocumentPathError('a batch may edit each file only once');
      // Validate every document before creating staging files or changing one.
      for (const [index, edit] of edits.entries()) {
        active = index;
        await this.check(edit, options.signal);
      }
      for (const [index, edit] of edits.entries()) {
        active = index;
        staged.push(
          edit.content === null
            ? { full: (await this.target(edit.path)).full }
            : await this.stage(
                { ...edit, content: edit.content },
                options.signal,
                options.restoreModes?.get(edit.path),
              ),
        );
      }
      for (const [index, edit] of edits.entries()) {
        active = index;
        await this.check(edit, options.signal);
      }
      for (const [index, edit] of edits.entries()) {
        active = index;
        await this.commitChecked(edit, staged[index]!, options.signal);
        committedPaths.push(edit.path);
        this.access?.committed(
          edit.path,
          edit.content === null ? null : staged[index]!.identity!,
        );
        // Once replacement happened, report it even if cancellation arrives.
        if (edit.content !== null)
          applied.push(
            await this.readWritten(
              staged[index]!.full,
              edit.path,
              edit.content,
            ),
          );
      }
      result = {
        status: 'applied',
        applied,
        committedPaths,
        failures: [],
        remaining: [],
      };
      return result;
    } catch (error) {
      const failure: WorkspaceEditFailure = {
        path: edits[active]?.path ?? '',
        kind:
          error instanceof DocumentConflictError
            ? 'conflict'
            : options.signal?.aborted
              ? 'cancelled'
              : error instanceof DocumentPathError
                ? 'invalid'
                : 'io',
        message: errorMessage(error),
        ...(error instanceof DocumentConflictError
          ? { current: error.current }
          : {}),
      };
      const committed = new Set(committedPaths);
      result = {
        status: committedPaths.length ? 'partial' : 'rejected',
        applied,
        committedPaths,
        failures: [failure],
        remaining: edits.filter((edit) => !committed.has(edit.path)),
      };
      return result;
    } finally {
      const cleanup = await Promise.allSettled(
        staged.map(({ temporary }) =>
          temporary ? rm(temporary, { force: true }) : Promise.resolve(),
        ),
      );
      for (const [index, outcome] of cleanup.entries()) {
        if (outcome.status !== 'rejected') continue;
        if (!result) throw outcome.reason;
        result.status = committedPaths.length ? 'partial' : 'rejected';
        result.failures.push({
          path: relative(this.root, staged[index]!.full).split(sep).join('/'),
          kind: 'io',
          message: `could not remove staged file ${basename(staged[index]!.temporary!)}: ${errorMessage(outcome.reason)}`,
        });
      }
    }
  }

  /** A rewind is one guarded transaction; ordinary batches retain partial-result semantics. */
  async restoreAtomic(
    edits: WorkspaceDocumentRestore[],
    options: { signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.serial(async () => {
      const restoreModes = new Map<string, number>();
      for (const edit of edits) {
        if (edit.mode === undefined) continue;
        if (!Number.isInteger(edit.mode) || edit.mode < 0 || edit.mode > 0o777)
          throw new DocumentPathError('invalid original file permissions');
        if (edit.content !== null) restoreModes.set(edit.path, edit.mode);
      }
      const before = new Map<string, WorkspaceDocument | null>();
      for (const edit of edits)
        before.set(edit.path, await this.check(edit, options.signal));
      const result = await this.applyChangesUnlocked(edits, {
        ...options,
        restoreModes,
      });
      if (result.status === 'applied') return;
      const compensationFailures: string[] = [];
      for (const path of [...result.committedPaths].reverse()) {
        try {
          const original = before.get(path)!;
          const current = await this.current(path);
          const written = result.applied.find(
            (document) => document.path === path,
          );
          const edit = edits.find((edit) => edit.path === path)!;
          // Never compensate over an outside writer, even on the failure path.
          if (
            edit.content === null
              ? current !== null
              : !written || current?.revision !== written.revision
          )
            throw Error('file changed during failed restore');
          const recovery = await this.applyChangesUnlocked(
            [
              {
                path,
                content: original?.content ?? null,
                expectedRevision: current?.revision ?? null,
              },
            ],
            {
              restoreModes:
                original?.mode === undefined
                  ? undefined
                  : new Map([[path, original.mode]]),
            },
          );
          if (recovery.status !== 'applied')
            throw Error(
              recovery.failures.map((failure) => failure.message).join('; '),
            );
        } catch (error) {
          compensationFailures.push(`${path}: ${errorMessage(error)}`);
        }
      }
      throw Object.assign(
        Error(
          `file undo failed: ${result.failures.map((failure) => failure.message).join('; ')}; ${compensationFailures.length ? 'compensation incomplete: ' + compensationFailures.join('; ') : 'no file contents left restored'}`,
        ),
        {
          committedPaths: result.committedPaths,
          compensationFailures,
        },
      );
    }, options.signal);
  }

  async refresh(
    options: { signal?: AbortSignal } = {},
  ): Promise<WorkspaceFilesSnapshot> {
    return this.serial(
      async () => {
        const indexed = new Map<
          string,
          { file: WorkspaceFileEntry; stamp: string }
        >();
        let truncated = false;
        const walk = async (folder: string, depth: number): Promise<void> => {
          options.signal?.throwIfAborted();
          if (depth > this.options.maxDepth) {
            truncated = true;
            return;
          }
          if (folder !== this.root)
            await this.target(relative(this.root, folder).split(sep).join('/'));
          const entries = await readdir(folder, { withFileTypes: true });
          if (
            folder !== this.root &&
            (await this.isLinkedWorktree(folder, entries))
          )
            return;
          for (const entry of entries) {
            if (indexed.size >= this.options.maxFiles) {
              truncated = true;
              break;
            }
            if (
              entry.isSymbolicLink() ||
              entry.name.startsWith('.circle-document-')
            )
              continue;
            const path = relative(this.root, join(folder, entry.name))
              .split(sep)
              .join('/');
            if (entry.isDirectory()) {
              if (!this.options.ignoredDirectories.includes(entry.name)) {
                try {
                  await walk(join(folder, entry.name), depth + 1);
                } catch (error) {
                  if (!(error instanceof DocumentPathError) && !missing(error))
                    throw error;
                }
              }
            } else if (entry.isFile()) {
              try {
                // Its folder was checked above: one call per file, as this runs for
                // every file of the workspace again and again.
                this.checkSpelling(path);
                const info = await lstat(join(folder, entry.name), {
                  bigint: true,
                });
                this.access?.checkFile(path, `${info.dev}:${info.ino}`);
                if (!info.isFile() || info.nlink > 1n) continue;
                const file = {
                  id: this.identity(path),
                  path,
                  mtime: Number(info.mtimeMs),
                  size: Number(info.size),
                };
                indexed.set(path, {
                  file,
                  stamp: `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}:${info.size}`,
                });
              } catch (error) {
                if (!(error instanceof DocumentPathError) && !missing(error))
                  throw error;
              }
            }
          }
        };
        await walk(this.root, 0);
        const changes: WorkspaceFilesSnapshot['changes'] = [];
        for (const [path, value] of indexed) {
          const previous = this.indexed.get(path);
          if (!previous || previous.stamp !== value.stamp)
            changes.push({
              kind: previous ? 'changed' : 'added',
              file: value.file,
            });
        }
        for (const [path, value] of this.indexed)
          if (!indexed.has(path))
            changes.push({ kind: 'removed', file: value.file });
        this.indexed = indexed;
        if (
          changes.length ||
          this.version === 0 ||
          this.indexedTruncated !== truncated
        )
          this.version++;
        this.indexedTruncated = truncated;
        const snapshot = {
          version: this.version,
          files: [...indexed.values()]
            .map(({ file }) => file)
            .sort((a, b) => a.path.localeCompare(b.path)),
          changes,
          truncated,
        };
        for (const listener of this.listeners) {
          if (listener.version === snapshot.version) continue;
          listener.version = snapshot.version;
          try {
            listener.next(structuredClone(snapshot));
          } catch {
            /* One consumer cannot break another subscription. */
          }
        }
        return snapshot;
      },
      options.signal,
      false,
    );
  }

  watch(
    next: (snapshot: WorkspaceFilesSnapshot) => void,
    options: {
      signal?: AbortSignal;
      onError?: (error: Error) => void;
      pollIntervalMs?: number;
    } = {},
  ): { ready: Promise<WorkspaceFilesSnapshot>; close: () => void } {
    if (this.closed) throw Error('workspace documents are closed');
    const listener = { next, error: options.onError, version: -1 };
    this.listeners.add(listener);
    const close = () => {
      this.listeners.delete(listener);
      options.signal?.removeEventListener('abort', close);
      if (!this.listeners.size) this.stopWatching();
    };
    options.signal?.addEventListener('abort', close, { once: true });
    if (options.signal?.aborted) close();
    if (this.listeners.size && !this.poll) {
      this.pollIntervalMs = options.pollIntervalMs;
      this.startWatching();
    }
    return { ready: this.refresh({ signal: options.signal }), close };
  }

  private startWatching(): void {
    const pacer = new ScanPacer(() =>
      this.refresh()
        .then(() => undefined)
        .catch((error) => {
          this.notifyError(
            error instanceof Error ? error : Error(String(error)),
          );
        }),
    );
    this.pacer = pacer;
    const refresh = () => pacer.request();
    try {
      this.watcher = watch(
        this.root,
        { recursive: true, persistent: false },
        () => {
          clearTimeout(this.debounce);
          this.debounce = setTimeout(refresh, 40);
          this.debounce.unref();
        },
      );
      this.watcher.on('error', (error) => {
        this.notifyError(error);
        this.watcher?.close();
        this.watcher = undefined;
      });
    } catch {
      /* Polling is also needed for dropped or unsupported native events. */
    }
    this.poll = setInterval(
      refresh,
      // With native events a poll only catches the ones that were dropped.
      Math.max(40, this.pollIntervalMs ?? (this.watcher ? 5000 : 1000)),
    );
    this.poll.unref();
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = undefined;
    this.pacer?.stop();
    this.pacer = undefined;
    clearInterval(this.poll);
    this.poll = undefined;
    clearTimeout(this.debounce);
    this.debounce = undefined;
  }

  private notifyError(error: Error): void {
    for (const subscriber of this.listeners) {
      try {
        subscriber.error?.(error);
      } catch {
        /* Isolate consumer callbacks. */
      }
    }
  }

  close(): void {
    this.closed = true;
    this.stopWatching();
    this.listeners.clear();
  }
}

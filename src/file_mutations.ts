import { planPatch, patchFilePaths, patchSummary } from './apply_patch.js';
import type { Sandbox } from './sandbox.js';
import type { Tool, ToolContext } from './types.js';
import { oldStringMissing } from './edit_miss.js';
import { folderMadeAgainText } from './workspace_folder.js';

export interface FileMutationSnapshot {
  /** Canonical absolute path in the granted workspace or an exact-file grant. */
  path: string;
  content: string | null;
  revision: string | null;
  /** Recorded ordinary permission bits, excluding setuid/setgid/sticky. */
  mode?: number;
}

export interface FileMutationChange {
  path: string;
  content: string | null;
  expectedRevision: string | null;
}

export interface FileMutationRestore extends FileMutationChange {
  /** Original permission bits from the trusted before-image, never renderer input. */
  mode?: number;
}

/** What a call does with a file: `text` is read_file giving the model the text of one file, `read` any other read. */
export type FileAccess = 'text' | 'read' | 'write';

/** Optional native workspace backend. CLI file semantics stay unchanged without it. */
export interface FileMutations {
  /** Host-owned exact-file authority. A tool approval must never create a grant.
   * Backends exposing this must also recheck authority in read/apply/restoreAtomic,
   * because a grant can be revoked after preparation or before undo.
   */
  authorize?(
    path: string,
    sessionId: string,
    access: FileAccess,
  ): void | Promise<void>;
  /** A missing file returns null content and revision; denied paths must reject. `text` is said by read_file alone. */
  read(
    path: string,
    signal: AbortSignal,
    access?: 'text',
  ): Promise<FileMutationSnapshot>;
  /** Gives the text of a file that is too large for `read` piece by piece, under the same checks, and
   * what `use` made of it. Undefined, with `use` not called, for a file that `read` takes. A backend
   * without it refuses such a file. */
  readLarge?<T>(
    path: string,
    signal: AbortSignal,
    use: (pieces: AsyncIterable<string>) => Promise<T>,
  ): Promise<{ value: T } | undefined>;
  /** Checked all-file restore with compensation on failure; never ordinary partial apply. */
  restoreAtomic?(
    changes: FileMutationRestore[],
    signal: AbortSignal,
  ): Promise<void>;
  /** Compare all versions before writing; throw on any failure, naming committed paths. */
  apply(changes: FileMutationChange[], signal: AbortSignal): Promise<void>;
}

const argument = (
  args: Record<string, unknown>,
  ...names: string[]
): string => {
  for (const name of names)
    if (typeof args[name] === 'string') return args[name] as string;
  throw Error(`missing string parameter: ${names.join(' / ')}`);
};

/** Read versions belong to each real session, including child-agent sessions. */
export class FileMutationTools {
  private versions = new Map<string, Map<string, FileMutationSnapshot>>();
  constructor(
    private sandbox: Sandbox,
    private backend: FileMutations,
  ) {}

  private session(context: ToolContext): Map<string, FileMutationSnapshot> {
    let versions = this.versions.get(context.sessionId);
    if (!versions) {
      versions = new Map();
      this.versions.set(context.sessionId, versions);
    }
    return versions;
  }

  /** The injected native backend owns external authority; CLI tools do not use it. */
  async authorize(
    path: string,
    context: ToolContext,
    access: FileAccess,
  ): Promise<void> {
    context.signal.throwIfAborted();
    this.sandbox.checkCredentialPath(path);
    // Another checkout of the workspace's repository is read and written as the workspace
    // is; its backend refuses `.git`, `.circle` and credential names there as it does here
    if (this.sandbox.isInside(path) || this.sandbox.worktreeRoot(path)) return;
    if (!this.backend.authorize)
      throw Error(
        `native file access requires an explicit external file grant: ${path}`,
      );
    await this.backend.authorize(path, context.sessionId, access);
    context.signal.throwIfAborted();
  }

  async read(
    path: string,
    context: ToolContext,
  ): Promise<FileMutationSnapshot> {
    context.signal.throwIfAborted();
    await this.authorize(path, context, 'text');
    const value = await this.backend.read(path, context.signal, 'text');
    context.signal.throwIfAborted();
    if (value.content === null || value.revision === null)
      throw Error(`file does not exist: ${path}`);
    this.session(context).set(path, value);
    return value;
  }

  /**
   * What `use` makes of the text of a file too large to be held for an edit; undefined for any
   * other. No version of it is kept: such a file is read, and not edited.
   */
  async readLarge<T>(
    path: string,
    context: ToolContext,
    use: (pieces: AsyncIterable<string>) => Promise<T>,
  ): Promise<{ value: T } | undefined> {
    context.signal.throwIfAborted();
    await this.authorize(path, context, 'text');
    const large = await this.backend.readLarge?.(path, context.signal, use);
    context.signal.throwIfAborted();
    if (large) this.session(context).delete(path);
    return large;
  }

  private async snapshot(
    path: string,
    context: ToolContext,
    requireRead = false,
  ): Promise<FileMutationSnapshot> {
    this.sandbox.checkMutablePath(path);
    await this.authorize(path, context, 'write');
    const previous = this.session(context).get(path);
    // First, so that a file too large to edit is refused for that, however often it was read
    const current = await this.backend.read(path, context.signal);
    context.signal.throwIfAborted();
    if (requireRead && !previous)
      throw Error('read_file must be called before editing this file');
    if (!this.sandbox.isInside(path) && current.content === null)
      throw Error(`an external file grant cannot create a new file: ${path}`);
    if (previous && previous.revision !== current.revision)
      throw Error(
        `file changed since read_file: ${path}; read it again before writing`,
      );
    // An unread write is based on the preparation-time disk snapshot. It is
    // still checked after approval; it is never a blind post-approval snapshot.
    return previous ?? current;
  }

  private async commit(
    changes: FileMutationChange[],
    context: ToolContext,
  ): Promise<void> {
    context.signal.throwIfAborted();
    for (const change of changes)
      await this.authorize(change.path, context, 'write');
    await this.backend.apply(changes, context.signal);
    const versions = this.session(context);
    for (const change of changes) {
      versions.delete(change.path);
      if (change.content === null) continue;
      try {
        const current = await this.backend.read(change.path, context.signal);
        // Only the content the model just wrote is a known model-side version.
        if (current.content === change.content && current.revision !== null)
          versions.set(change.path, current);
      } catch {
        /* A committed write must not become a failure because read-back failed. */
      }
    }
  }

  private madeAgain(again: boolean): string {
    return again ? `\n${folderMadeAgainText(this.sandbox.workspace)}` : '';
  }

  readonly prepareWrite: NonNullable<Tool['prepare']> = async (
    args,
    context,
  ) => {
    const path = this.sandbox.resolvePath(argument(args, 'file_path', 'path'));
    const content = argument(args, 'content');
    const original = await this.snapshot(path, context);
    const changes = [{ path, content, expectedRevision: original.revision }];
    return async (_args, approved) => {
      const again = this.sandbox.makesFolder(path);
      await this.commit(changes, approved);
      return `Wrote ${path}` + this.madeAgain(again);
    };
  };

  readonly prepareEdit: NonNullable<Tool['prepare']> = async (
    args,
    context,
  ) => {
    const path = this.sandbox.resolvePath(argument(args, 'file_path', 'path'));
    this.sandbox.checkFolder(path);
    const original = await this.snapshot(path, context, true);
    const content = original.content;
    if (content === null) throw Error('cannot edit a missing file');
    const old = argument(args, 'old_string', 'oldString');
    const replacement = argument(args, 'new_string', 'newString');
    if (!old) throw Error('old_string cannot be empty');
    const count = content.split(old).length - 1;
    if (!count) throw Error(oldStringMissing(content, old, context.shown));
    if (count > 1 && !args.replace_all && !args.replaceAll)
      throw Error(
        'Found multiple matches for oldString. Provide more surrounding lines or use replaceAll.',
      );
    // By a function: in a text, `$'`, `$&` and `$$` would stand for parts of the file
    const put = (): string => replacement;
    const changes = [
      {
        path,
        content:
          args.replace_all || args.replaceAll
            ? content.replaceAll(old, put)
            : content.replace(old, put),
        expectedRevision: original.revision,
      },
    ];
    return async (_args, approved) => {
      await this.commit(changes, approved);
      return `Edited ${path}`;
    };
  };

  readonly preparePatch: NonNullable<Tool['prepare']> = async (
    args,
    context,
  ) => {
    const patch = argument(args, 'patchText');
    const snapshots = new Map<string, FileMutationSnapshot>();
    const paths = patchFilePaths(patch, this.sandbox);
    const external = paths.filter((path) => !this.sandbox.isInside(path));
    // Workspace documents and exact-file grants use separate host transactions.
    // Refuse mixed batches rather than imply an atomic cross-backend write.
    if (external.length > 0 && external.length !== paths.length)
      throw Error(
        'native patches cannot mix workspace and external files; use separate patches',
      );
    for (const path of paths)
      snapshots.set(path, await this.snapshot(path, context));
    const planned = planPatch(patch, this.sandbox, (path) => {
      if (!snapshots.has(path))
        throw Error('patch referenced an unprepared path');
      return snapshots.get(path)!.content;
    });
    const changes = planned.map(({ path, content }) => ({
      path,
      content,
      expectedRevision: snapshots.get(path)!.revision,
    }));
    return async (_args, approved) => {
      const again = paths.some((path) => this.sandbox.makesFolder(path));
      await this.commit(changes, approved);
      return patchSummary(planned) + this.madeAgain(again);
    };
  };
}

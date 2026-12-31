import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { decodeSyncObject } from './canonical.js';
import {
  isNodeBufferBoundaryError,
  isObjectId,
  isV8StringBoundaryError,
  nodeBufferBoundaryError,
  V8_MAX_UTF8_BYTES,
  v8BoundaryError,
} from './protocol.js';
import type { SyncObject } from './types.js';
import { sleepSync } from '../session_lock.js';

export function privateDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw Error('knowledge directory is not a private directory');
  chmodSync(path, 0o700);
}
function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function renameObject(
  from: string,
  to: string,
  rename: (from: string, to: string) => void = renameSync,
  pause: (ms: number) => void = sleepSync,
): void {
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code ?? '') || attempt >= 4)
        throw error;
      pause(10 * (attempt + 1));
    }
  }
}
/** Caller holds its SQLite write transaction while publishing or recovering files. */
export class ObjectFiles {
  constructor(readonly directory: string) {
    privateDirectory(directory);
  }
  path(id: string): string {
    if (!isObjectId(id))
      throw new TypeError('invalid knowledge object identity');
    return join(this.directory, id);
  }
  readBytes(id: string): Buffer {
    const path = this.path(id),
      stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw Error('invalid knowledge object file');
    if (stat.size > V8_MAX_UTF8_BYTES)
      throw v8BoundaryError('knowledge object file', stat.size, 'utf8');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      let bytes: Buffer;
      try {
        bytes = readFileSync(fd);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === 'ERR_FS_FILE_TOO_LARGE')
          throw new RangeError(
            `knowledge object file exceeds Node.js file read limit (ERR_FS_FILE_TOO_LARGE, got ${stat.size} bytes)`,
          );
        if (isNodeBufferBoundaryError(error))
          throw nodeBufferBoundaryError('knowledge object file', stat.size);
        if (isV8StringBoundaryError(error))
          throw v8BoundaryError('knowledge object file', stat.size, 'utf8');
        throw error;
      }
      decodeSyncObject(bytes, id);
      return bytes;
    } finally {
      closeSync(fd);
    }
  }
  read(id: string): SyncObject {
    return decodeSyncObject(this.readBytes(id), id);
  }
  publish(id: string, bytes: Buffer): void {
    const path = this.path(id);
    decodeSyncObject(bytes, id);
    if (existsSync(path)) {
      if (!this.readBytes(id).equals(bytes))
        throw Error('existing knowledge object differs');
      return;
    }
    const temporary = join(this.directory, `.tmp-${randomUUID()}`);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      renameObject(temporary, path);
      syncDirectory(this.directory);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  recover(registered: (id: string) => boolean): number {
    let removed = 0;
    for (const name of readdirSync(this.directory)) {
      if (
        !/^\.tmp-[0-9a-f-]{36}$/.test(name) &&
        !(isObjectId(name) && !registered(name))
      )
        continue;
      const path = join(this.directory, name);
      // Never follow a file substituted by a link, even in a scratch home.
      if (!lstatSync(path).isFile())
        throw Error('invalid orphan knowledge object');
      rmSync(path);
      removed++;
    }
    if (removed) syncDirectory(this.directory);
    return removed;
  }
}

// What every file passes before it is read for a prompt, whatever brought it there: an
// instruction file's own name, a rule's place in a rules folder, an `@path` in another file.
// Where its links lead is found one name at a time, so that nothing is looked at on another
// machine; a credential file is refused by the name it was reached by and by its own; and a
// file a project's links or imports lead out of the project to waits for the person's yes.
import {
  closeSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  statSync,
} from 'node:fs';
import { posix, win32 } from 'node:path';
import { DEFAULT_CREDENTIAL_FILES, matchPattern } from './file_patterns.js';
import { canonicalPath } from './paths.js';

type Platform = NodeJS.Platform | string;
const pathsOf = (platform: Platform) => (platform === 'win32' ? win32 : posix);

/**
 * The share a path is on when it is written as a path on another machine: on Windows
 * `\\server\share`, elsewhere the folder under `/net` or `/Network`. Nothing for a path of this
 * machine. What Windows keeps on this machine under two slashes is such a path only when it is
 * not plainly a drive (`\\?\C:\`) or the files of its Linux subsystem (`\\wsl$`): a device or
 * another namespace is refused with the shares, since where it leads is not known from its name.
 */
export function shareRoot(
  path: string,
  platform: Platform = process.platform,
): string | undefined {
  if (platform === 'win32') {
    if (!/^[\\/]{2}/.test(path)) return undefined;
    if (/^[\\/]{2}(?:wsl\$|wsl\.localhost)(?:[\\/]|$)/i.test(path))
      return undefined;
    if (/^[\\/]{2}\?[\\/][A-Za-z]:(?:[\\/]|$)/.test(path)) return undefined;
    const names = path.split(/[\\/]+/).filter(Boolean);
    return ('\\\\' + names.slice(0, 2).join('\\')).toLowerCase();
  }
  const match = /^\/(net|Network)(?:\/([^/]+))?(?:\/|$)/.exec(path);
  return match ? `/${match[1]}/${match[2] ?? ''}` : undefined;
}

/** Whether a path is written as one on another machine. */
export function networkPath(
  written: string,
  platform: Platform = process.platform,
): boolean {
  return shareRoot(written, platform) !== undefined;
}

/** What the walk asks of the file system: whether a name is a link, and where a link leads. */
export interface LinkReader {
  /** Nothing when there is no such name. */
  lstat(path: string): { link: boolean } | undefined;
  readlink(path: string): string;
}
const disk: LinkReader = {
  lstat: (path) => {
    try {
      return { link: lstatSync(path).isSymbolicLink() };
    } catch {
      return undefined;
    }
  },
  readlink: (path) => readlinkSync(path),
};

export interface WalkOptions {
  /**
   * A folder known to be where its name says, with no link on the way to it: a path inside it
   * is walked from there. The workspace as the system names it, or a folder found below it.
   */
  from?: string;
  /** A place the person already works in: a path on the same share as it is followed. */
  trusted?: string;
  platform?: Platform;
  fs?: LinkReader;
}

/**
 * Where a path leads, following its links one name at a time. Before a link is followed its
 * target is read as text: one that names another machine is not followed, since looking at
 * such a path already reaches out to that machine with the person's name. `network` for such
 * a path, `missing` when a name on the way is not there.
 */
export function localRealPath(
  path: string,
  options: WalkOptions = {},
): { real: string } | { network: true } | { missing: true } {
  const platform = options.platform ?? process.platform;
  const api = pathsOf(platform);
  const fs = options.fs ?? disk;
  const allowed = options.trusted
    ? shareRoot(api.resolve(options.trusted), platform)
    : undefined;
  const refused = (target: string): boolean => {
    const share = shareRoot(target, platform);
    return share !== undefined && share !== allowed;
  };
  const names = (target: string): { root: string; rest: string[] } => {
    const root = api.parse(target).root;
    return {
      root,
      rest: target
        .slice(root.length)
        .split(/[\\/]+/)
        .filter(Boolean),
    };
  };
  const absolute = api.resolve(path);
  let current: string;
  let todo: string[];
  const from = options.from ? api.resolve(options.from) : undefined;
  const below = from ? api.relative(from, absolute) : undefined;
  if (
    from !== undefined &&
    below !== undefined &&
    !below.startsWith('..') &&
    !api.isAbsolute(below)
  ) {
    current = from;
    todo = below.split(/[\\/]+/).filter(Boolean);
  } else {
    if (refused(absolute)) return { network: true };
    const parts = names(absolute);
    current = parts.root;
    todo = parts.rest;
  }
  for (let hops = 0; todo.length;) {
    const name = todo.shift()!;
    const next = api.join(current, name);
    const found = fs.lstat(next);
    if (!found) return { missing: true };
    if (!found.link) {
      current = next;
      continue;
    }
    // A link that leads round, or a chain longer than any honest one
    if (++hops > 40) return { missing: true };
    let target: string;
    try {
      target = fs.readlink(next);
    } catch {
      return { missing: true };
    }
    const to = api.isAbsolute(target)
      ? api.normalize(target)
      : api.resolve(current, target);
    if (refused(to)) return { network: true };
    // On from where the link leads: each name of that is walked too, as any may be a link
    const parts = names(to);
    current = parts.root;
    todo.unshift(...parts.rest);
  }
  return { real: current };
}

/**
 * Whether a file's name is one Circle keeps the model from reading whatever names it: a
 * credential file, by Circle's own list. A runtime gives its sandbox's check in place of this
 * one, which also knows the names the person added.
 */
export function credentialFileName(
  path: string,
  platform: Platform = process.platform,
): boolean {
  const name = path.replace(/\\/g, '/').split('/').at(-1)!;
  return DEFAULT_CREDENTIAL_FILES.some((pattern) =>
    matchPattern(pattern, name, platform === 'win32'),
  );
}

/** Whether a file is text by its start: one with a zero byte in it is not read into a prompt. */
function looksLikeText(path: string): boolean {
  try {
    const file = openSync(path, 'r');
    try {
      const start = Buffer.alloc(4096);
      const read = readSync(file, start, 0, start.length, 0);
      return !start.subarray(0, read).includes(0);
    } finally {
      closeSync(file);
    }
  } catch {
    return false;
  }
}

const insideTests = new Map<string, (real: string) => boolean>();
/** Whether a place, as the system names it, is in a folder or is the folder. */
export function insideOf(folder: string): (real: string) => boolean {
  const kept = insideTests.get(folder);
  if (kept) return kept;
  const api = pathsOf(process.platform);
  let root: string;
  try {
    root = canonicalPath(folder);
  } catch {
    root = api.resolve(folder);
  }
  const test = (real: string): boolean => {
    const rel = api.relative(root, real);
    return rel === '' || (!rel.startsWith('..') && !api.isAbsolute(rel));
  };
  // Asked for the same few folders again and again; a folder renamed since is asked anew
  if (insideTests.size > 256) insideTests.clear();
  insideTests.set(folder, test);
  return test;
}

/** What decides whether a file is read for a prompt: the same for every way a file gets there. */
export interface Gate {
  /** The folder the session works in. */
  workspace: string;
  /** Whether a path is a credential file by its name: the sandbox's check, or Circle's own list without one. */
  credential?: (path: string) => boolean;
  /** The person's yes for this project's files from outside it. */
  external: boolean;
  /**
   * Told of each file that was not read for want of that yes: the name it was reached by, and
   * where that leads when a link is on the way.
   */
  held?: (named: string, real: string) => void;
  /** The files the settings leave out, by the name a file was reached by or by its own. */
  excluded?: (path: string) => boolean;
  platform?: Platform;
  fs?: LinkReader;
}

/** Whose a file is, for the gate. */
export interface Owner {
  /** A file of the person's own: where its links and imports lead is theirs to say. */
  own: boolean;
  /**
   * The folder a project's file belongs to: the folder its instruction file was found in, the
   * one that holds its rules folder, or that of the file that imports it. A place inside that
   * folder is the folder's own, as one inside the workspace is.
   */
  home?: string;
  /** See WalkOptions.from. */
  from?: string;
}

/**
 * A file that may be read: where it is, by a name with no link in it, and which file that is.
 * Or why not: there is no such name, it is on another machine, it is no file, it has a
 * credential file's name, the settings leave it out, it waits for the person's yes, or it is
 * not text. The file is named where it was found before the answer was no.
 */
export type Admission =
  | { ok: true; real: string; identity: string }
  | {
      ok: false;
      why:
        | 'missing'
        | 'network'
        | 'kind'
        | 'credential'
        | 'excluded'
        | 'held'
        | 'binary';
      identity?: string;
    };

/**
 * Whether a file may be read for a prompt, and the file to read. A project's file that a link
 * or an import leads out of the project to is not opened without the person's yes: it is
 * named to `held`. What is read afterwards is the place found here, so that a link changed in
 * between leads nowhere else.
 */
export function admitFile(path: string, gate: Gate, owner: Owner): Admission {
  const where = localRealPath(path, {
    ...(owner.from ? { from: owner.from } : {}),
    trusted: gate.workspace,
    ...(gate.platform ? { platform: gate.platform } : {}),
    ...(gate.fs ? { fs: gate.fs } : {}),
  });
  if ('network' in where) return { ok: false, why: 'network' };
  if ('missing' in where) return { ok: false, why: 'missing' };
  let real = where.real;
  let stat;
  try {
    // The name the system has for it: the same letters in another case are the same place
    real = canonicalPath(real);
    stat = statSync(real, { bigint: true });
  } catch {
    return { ok: false, why: 'missing' };
  }
  if (!stat.isFile()) return { ok: false, why: 'kind' };
  const identity = `${stat.dev}:${stat.ino}`;
  const credential = gate.credential ?? credentialFileName;
  if (credential(path) || credential(real))
    return { ok: false, why: 'credential', identity };
  if (gate.excluded?.(path) || gate.excluded?.(real))
    return { ok: false, why: 'excluded', identity };
  if (!owner.own && !gate.external) {
    const inside =
      insideOf(gate.workspace)(real) ||
      (owner.home !== undefined && insideOf(owner.home)(real));
    if (!inside) {
      gate.held?.(path, real);
      return { ok: false, why: 'held', identity };
    }
  }
  if (!looksLikeText(real)) return { ok: false, why: 'binary', identity };
  return { ok: true, real, identity };
}

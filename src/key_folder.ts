import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { commandSegments, commandTokens, wildcard } from './approvals.js';
import { canonicalPath } from './paths.js';

/** The names of certificates and keys a test generates. Every other credential name stays closed. */
const NAMES = ['*.pem', '*.p12', '*.pfx'];
/** Programs that put a file under its name into another folder, or a link in its place. */
const COPIES = '(?:\\S*/)?(?:cp|scp|mv|install|rsync|ditto|ln)(?:\\s|$)';
const RUNS_COPY = new RegExp(`(?:^| -(?:exec|execdir|ok|okdir) )${COPIES}`);
const NAMES_COPY = new RegExp(`(?:^|[\\s;&|({\`])${COPIES}`);

/** Whether a command, or one inside it, copies, moves or links files. */
function copies(text: string, seen = new Set<string>()): boolean {
  if (seen.has(text)) return false;
  seen.add(text);
  if (/\bshutil\.(?:copy|move)/.test(text)) return true;
  const tokens = commandTokens(text);
  if (!tokens) return NAMES_COPY.test(text);
  return (
    commandSegments(text)!.segments.some((one) => RUNS_COPY.test(one)) ||
    tokens.some((token) => /\s/.test(token) && copies(token, seen))
  );
}

/**
 * This run's own folder, where commands may name certificates and keys, as a test of TLS needs
 * them: it is made empty for the run, and holds nothing but what the run put there. A name counts
 * by its full path alone, since only the shell knows which folder a relative one is read in. A
 * command that copies files may not name one: it would put it over a project's key of that name.
 */
export class KeyFolder {
  constructor(
    /** The folder, made when it is asked for. Nothing where it cannot be made. */
    private readonly folder: () => string | undefined,
    private readonly patterns: readonly string[],
  ) {}

  /** Whether a file name is closed only as that of a certificate or key. */
  covers(name: string): boolean {
    const found = this.patterns.filter((one) => wildcard(one, name));
    return found.length > 0 && found.every((one) => NAMES.includes(one));
  }
  /** Whether a word of `text`, a command or a program's code, may name a file for being in the folder. */
  allows(word: string, text: string): boolean {
    if (!this.covers(basename(word))) return false;
    const folder = this.folder();
    if (!folder) return false;
    try {
      const real = canonicalPath(folder);
      const norm = (value: string) =>
        sep === '\\' ? value.replace(/\\/g, '/') : value;
      const normWord = norm(word);
      const root = [folder, real].find((one) =>
        normWord.includes(norm(one) + '/'),
      );
      if (!root) return false;
      const at = normWord.indexOf(norm(root) + '/');
      // `--cert=/a/b.pem` or `file=@/a/b.pem`, and no other file that is closed before it
      const before = normWord.slice(0, at);
      if (
        !/(?:^|[=,:;@\s])$/.test(before) ||
        before.includes('/') ||
        before
          .split(/[=,:;@\s]+/)
          .some((one) => this.patterns.some((closed) => wildcard(closed, one)))
      )
        return false;
      const rest = word.slice(at + root.length + 1);
      const name = word.slice(at, at + root.length + 1 + rest.length);
      const allowedRest =
        sep === '\\'
          ? /^[\p{L}\p{M}\p{N}._@+%\\/-]+$/u
          : /^[\p{L}\p{M}\p{N}._@+%/-]+$/u;
      if (!allowedRest.test(rest) || norm(resolve(name)) !== norm(name))
        return false;
      // After `${HOME}` or `$(pwd)` it is the end of another path
      for (let from = -1; (from = text.indexOf(name, from + 1)) >= 0;)
        if (/[)}`]/.test(text[from - 1] ?? '')) return false;
      const rel = relative(real, canonicalPath(name));
      return (
        rel !== '..' &&
        !rel.startsWith('..' + sep) &&
        !isAbsolute(rel) &&
        !copies(text)
      );
    } catch {
      return false;
    }
  }
  /** What the refusal of such a name says beside it. */
  advice(name: string): string {
    const folder = this.covers(name) ? this.folder() : undefined;
    return folder
      ? ` Commands may name a certificate or key in this run's own folder, ${folder}, by its full path, but not in a command that also copies, moves or links files.`
      : '';
  }
}

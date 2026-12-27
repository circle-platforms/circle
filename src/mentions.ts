import {
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MediaAttachment, Message } from './types.js';
import {
  MAX_ATTACHMENTS,
  fitMedia,
  mediaType,
  readMedia,
  validateAttachments,
} from './media.js';
import { expandUser } from './paths.js';
const SKIP = new Set(
  '.git node_modules .venv venv __pycache__ .mypy_cache .pytest_cache .tox dist build .next .cache'.split(
    ' ',
  ),
);
/**
 * The paths a message mentions: `@path`, `@"a path with spaces"`, or `@a\ path` with its
 * spaces escaped as a dropped file is pasted. Punctuation after a bare path is not part of it.
 * No-break spaces belong to the path (macOS names screenshots `… 10.15.32\u202fAM.png`), and
 * so does `@` (`icon@2x.png`).
 */
export function mentions(text: string): string[] {
  return Array.from(
    text.matchAll(/(?<!\S)@(?:"([^"\n]+)"|((?:\\ |[\u00a0\u202f]|\S)+))/g),
    (match) =>
      match[1] ??
      match[2]!.replace(/[.,;:!?)\u00a0\u202f]+$/, '').replace(/\\ /g, ' '),
  );
}
/** `@path` for a path, quoted when it has a space in it. */
export function mention(path: string): string {
  return /[\s"]/.test(path) && !path.includes('"')
    ? `@"${path}"`
    : '@' + path.replace(/ /g, '\\ ');
}
/** What stands before the paths, in a message whose pictures were written to files for a model that reads none. */
export const WRITTEN_PICTURES =
  '[Images this model does not read, saved as files: ';
/** The folder itself, links resolved. One that is gone or closed keeps its name: the message still goes, and no name leads to a file there. */
function realRoot(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
}
/** The text files a message mentions in the workspace: the path of each from there, and its text as a block. */
function mentionedFiles(
  text: string,
  root: string,
  allowed: (path: string) => boolean,
  /** A file's text as the model may read it. */
  shown: (body: string) => string = (body) => body,
): { path: string; block: string }[] {
  const seen = new Set<string>();
  const files: { path: string; block: string }[] = [];
  for (const raw of mentions(text)) {
    const path = resolve(root, expandUser(raw));
    try {
      const full = realpathSync(path);
      const rel = relative(root, full);
      if (
        rel === '..' ||
        rel.startsWith('..' + sep) ||
        // another drive on Windows
        isAbsolute(rel) ||
        seen.has(full) ||
        !allowed(full) ||
        !statSync(full).isFile() ||
        statSync(full).size > 65536
      )
        continue;
      const data = readFileSync(full);
      const body = new TextDecoder('utf-8', { fatal: true }).decode(data);
      seen.add(full);
      const name = rel.split(sep).join('/');
      files.push({
        path: name,
        block: `<file path="${name}">\n${shown(body).trimEnd()}\n</file>`,
      });
    } catch {
      /* Missing, outside, binary, or oversized attachments are omitted. */
    }
  }
  return files;
}
/**
 * A prompt as the model gets it: the text files it mentions in the workspace added after it,
 * and the images and PDFs it mentions, in the workspace or anywhere else (`@~/Desktop/a.png`),
 * as attachments. With `images` false (a model that does not read them) images are left out
 * and counted in `leftOut`; their `@path` stays in the text. A file that cannot go (too large,
 * empty, one too many, pasted in a conversation that is deleted) is left out and named in
 * `problems`, so the message itself still goes.
 * A PNG scaled down to send is named with both sizes, as `read_file` names one. `given` are
 * files sent with the prompt rather than named in it (the desktop's), taken the same way.
 * `named` is the text whose mentions count, when it is not the whole prompt.
 */
export async function attachPrompt(
  text: string,
  root: string,
  signal: AbortSignal,
  allowed: (path: string) => boolean,
  images = true,
  given: MediaAttachment[] = [],
  save?: (item: MediaAttachment) => string,
  shown?: (body: string) => string,
  named = text,
): Promise<{
  message: Pick<Message, 'content' | 'attachments' | 'inlined'>;
  leftOut: number;
  /** How many of the pictures left out were written by `save`, their paths in the text. */
  saved: number;
  problems: string[];
}> {
  root = realRoot(root);
  const attachments: MediaAttachment[] = [];
  const problems: string[] = [];
  const scaled: string[] = [];
  const savedImages: string[] = [];
  const seen = new Set<string>();
  let leftOut = 0;
  for (const raw of mentions(named)) {
    let full: string;
    try {
      full = realpathSync(resolve(root, expandUser(raw)));
      if (
        seen.has(full) ||
        !allowed(full) ||
        !mediaType(full) ||
        !statSync(full).isFile()
      )
        continue;
    } catch (error) {
      const path = resolve(root, expandUser(raw));
      // Any other name can be just a word: `@2x.png`
      if (
        basename(dirname(path)) === 'pasted_images' &&
        !seen.has(path) &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      )
        problems.push(`${basename(path)} (no such file)`);
      seen.add(path);
      continue;
    }
    seen.add(full);
    if (!images && mediaType(full) !== 'application/pdf') leftOut++;
    else if (attachments.length >= MAX_ATTACHMENTS)
      problems.push(
        `${basename(full)} (only ${MAX_ATTACHMENTS} images or PDFs go with one message)`,
      );
    else
      try {
        const media = await readMedia(full, signal);
        attachments.push(media.attachment);
        if (media.scaled) scaled.push(`${basename(full)} ${media.size}`);
      } catch (error) {
        signal.throwIfAborted();
        problems.push(
          `${basename(full)} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
  }
  for (const item of given) {
    if (!images && item.kind === 'image') {
      leftOut++;
      // A file sent with the prompt has no path of its own: write one so the model can
      // still be told where it is. One that cannot be written stays only counted.
      if (save)
        try {
          savedImages.push(save(item));
        } catch {
          /* The notice below still says the picture was left out. */
        }
    } else if (attachments.length >= MAX_ATTACHMENTS)
      problems.push(
        `${item.filename} (only ${MAX_ATTACHMENTS} images or PDFs go with one message)`,
      );
    else
      try {
        const media = fitMedia(
          Buffer.from(item.data, 'base64'),
          item.mime_type,
          item.filename,
        );
        attachments.push(media.attachment);
        if (media.scaled) scaled.push(`${item.filename} ${media.size}`);
      } catch (error) {
        problems.push(
          `${item.filename} (${error instanceof Error ? error.message : String(error)})`,
        );
      }
  }
  signal.throwIfAborted();
  validateAttachments(attachments);
  const files = mentionedFiles(
    named,
    root,
    (path) => allowed(path) && !mediaType(path),
    shown,
  );
  const content = [text, ...files.map((file) => file.block)].join('\n\n');
  const notes = [
    ...(scaled.length ? [`[Scaled down to send: ${scaled.join('; ')}]`] : []),
    ...(savedImages.length
      ? [`${WRITTEN_PICTURES}${savedImages.join('; ')}]`]
      : []),
  ];
  return {
    message: {
      content: notes.length ? `${content}\n\n${notes.join('\n')}` : content,
      ...(attachments.length ? { attachments } : {}),
      ...(files.length
        ? {
            inlined: {
              start: text.length,
              end: content.length,
              paths: files.map((file) => file.path),
            },
          }
        : {}),
    },
    leftOut,
    saved: savedImages.length,
    problems,
  };
}
/**
 * The image and PDF files a paste names, when it names nothing else: what a terminal pastes
 * for files dragged onto it (absolute paths, quoted or with `\ ` before spaces, or
 * `file://` addresses). Undefined for any other text.
 */
export function pastedFiles(
  text: string,
  platform: NodeJS.Platform = process.platform,
): string[] | undefined {
  const words: string[] = [];
  let word: string | undefined;
  let quote = '';
  const chars = Array.from(text.trim());
  for (let at = 0; at < chars.length; at++) {
    const char = chars[at]!;
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || (char === "'" && platform !== 'win32')) {
      quote = char;
      word ??= '';
    } else if (char === '\\' && platform !== 'win32' && at + 1 < chars.length)
      word = (word ?? '') + chars[++at];
    else if (/[ \t\r\n]/.test(char)) {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else word = (word ?? '') + char;
  }
  if (quote) return undefined;
  if (word !== undefined) words.push(word);
  if (!words.length || words.length > 16) return undefined;
  const paths: string[] = [];
  for (const raw of words) {
    let path = raw;
    if (/^file:\/\//i.test(path))
      try {
        path = fileURLToPath(path);
      } catch {
        return undefined;
      }
    path = expandUser(path);
    try {
      if (!isAbsolute(path) || !mediaType(path) || !statSync(path).isFile())
        return undefined;
    } catch {
      return undefined;
    }
    paths.push(path);
  }
  return paths;
}
/** The folders a path typed after `/cd` can become, written as it was typed so far. */
export function completeFolder(
  partial: string,
  root: string,
  limit = 20,
): string[] {
  if (/^["']/.test(partial)) return [];
  if (partial === '~') return ['~/'];
  const cut =
    Math.max(
      partial.lastIndexOf('/'),
      process.platform === 'win32' ? partial.lastIndexOf('\\') : -1,
    ) + 1;
  const typed = partial.slice(0, cut);
  const prefix = partial.slice(cut);
  const same = (name: string): boolean =>
    process.platform === 'linux'
      ? name.startsWith(prefix)
      : name.toLowerCase().startsWith(prefix.toLowerCase());
  const folder = resolve(root, expandUser(typed || '.'));
  const isFolder = (entry: Dirent): boolean => {
    if (!entry.isSymbolicLink()) return entry.isDirectory();
    try {
      return statSync(join(folder, entry.name)).isDirectory();
    } catch {
      return false;
    }
  };
  try {
    return readdirSync(folder, { withFileTypes: true })
      .filter(
        (entry) =>
          same(entry.name) &&
          (!entry.name.startsWith('.') || prefix.startsWith('.')) &&
          isFolder(entry),
      )
      .map((entry) => `${typed}${entry.name}/`)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, limit);
  } catch {
    return [];
  }
}
/** How long the list of a walk stands for the project: a file made or removed since is not in it. */
const WALK_AGE_MS = 2000;
/**
 * The files of a project for one `@` word being typed: the first 5,000 a walk meets. Reading
 * every folder again for each character is what a large project is slow at.
 */
export class FileWalk {
  private last?: { root: string; at: number; files: [string, string][] };
  constructor(private readonly now = (): number => performance.now()) {}
  /** Each file's name in lower case and its path from `root`. */
  files(root: string): [string, string][] {
    if (this.last?.root !== root || this.now() - this.last.at >= WALK_AGE_MS) {
      const files = walkFiles(root);
      this.last = { root, at: this.now(), files };
    }
    return this.last.files;
  }
}
function walkFiles(root: string): [string, string][] {
  const files: [string, string][] = [];
  const walk = (directory: string, path: string): void => {
    if (files.length >= 5000) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      // Gone since, or not ours to read: the rest of the project is still offered.
      return;
    }
    for (const entry of entries) {
      if (
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !SKIP.has(entry.name)
      )
        walk(join(directory, entry.name), path + entry.name + sep);
      else if (entry.isFile() && files.length < 5000)
        files.push([entry.name.toLowerCase(), path + entry.name]);
    }
  };
  walk(root, '');
  return files;
}
/** What `@partial` can become. `walk` holds the project's files from one key of the word to the next. */
export function complete(
  partial: string,
  root: string,
  limit = 20,
  walk = new FileWalk(),
): string[] {
  const slash = partial.lastIndexOf('/');
  const folderPart = partial.slice(0, slash + 1);
  const prefix = partial.slice(slash + 1);
  const folder = resolve(root, folderPart || '.');
  const relFolder = relative(root, folder);
  if (relFolder === '..' || relFolder.startsWith('..' + sep)) return [];
  const found: string[] = [];
  try {
    for (const entry of readdirSync(folder, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name),
    ))
      if (
        !SKIP.has(entry.name) &&
        (!entry.name.startsWith('.') || prefix.startsWith('.')) &&
        entry.name.startsWith(prefix)
      )
        found.push(
          relative(root, join(folder, entry.name)).split(sep).join('/') +
            (entry.isDirectory() ? '/' : ''),
        );
  } catch {
    /* Search by basename below. */
  }
  if (found.length || partial.includes('/') || !partial)
    return found.slice(0, limit);
  const typed = partial.toLowerCase();
  return walk
    .files(root)
    .filter(([name]) => name.includes(typed))
    .map(([, path]) => path)
    .sort((a, b) => a.length - b.length || a.localeCompare(b))
    .slice(0, limit);
}

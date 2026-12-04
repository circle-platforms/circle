import {
  closeSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { localRealPath } from './instruction_access.js';
/** Instruction and memory files stop here, with a note when the rest was left out. */
export const CONTEXT_FILE_CAP = 24_000;
/**
 * A Markdown text without its block comments: an HTML comment that begins a line, up to the `-->`
 * that ends it. Such a comment is a note for the people who keep the file, and what it holds is
 * not for the model. A comment in the middle of a line stays, and so does everything in a fenced
 * code block. One that is never closed in a complete file stays. If the read stopped in the
 * comment, its ending may still be ahead.
 */
export function stripBlockComments(text: string, partial = false): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  let fence: { mark: string; length: number } | undefined;
  // A line as it is matched: without the byte order mark a file may begin with, and without the
  // carriage return a line ends with where Windows wrote the file
  const bare = (index: number): string =>
    (index ? lines[index]! : lines[0]!.replace(/^\uFEFF/, '')).replace(
      /\r$/,
      '',
    );
  // Once no line from some place on closes a comment, none that opens later is closed either:
  // each line is looked through once, however many comments a file opens and leaves open
  let closable = true;
  for (let index = 0; index < lines.length; index++) {
    const line = bare(index);
    const fenced = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      kept.push(lines[index]!);
      if (
        fenced &&
        fenced[1]![0] === fence.mark &&
        fenced[1]!.length >= fence.length &&
        !fenced[2]!.trim()
      )
        fence = undefined;
      continue;
    }
    if (fenced) {
      fence = { mark: fenced[1]![0]!, length: fenced[1]!.length };
      kept.push(lines[index]!);
      continue;
    }
    const opened = closable ? /^ {0,3}<!--/.exec(line) : null;
    if (!opened) {
      kept.push(lines[index]!);
      continue;
    }
    let last = index;
    let closed = line.indexOf('-->', opened[0].length);
    while (closed < 0 && last + 1 < lines.length)
      closed = bare(++last).indexOf('-->');
    if (closed < 0) {
      if (partial) break;
      closable = false;
      kept.push(lines[index]!);
      continue;
    }
    // What stands after the comment on its last line is not part of it
    const rest = bare(last).slice(closed + 3);
    if (rest.trim())
      kept.push(rest + (lines[last]!.endsWith('\r') ? '\r' : ''));
    index = last;
  }
  return kept.join('\n');
}
/** A file as the prompt has it: its text, how many bytes it would be whole, and whether it was cut at the cap. */
export interface CappedText {
  text: string;
  bytes: number;
  truncated: boolean;
}
/**
 * No more of a file than this is read. Its comments are taken out before the cap is counted, so
 * more than the cap has to be read; but a file is looked for in every folder above the workspace,
 * and what somebody left in one of them is not read into memory whole.
 */
const READ_LIMIT = 1_048_576;
export function readStart(
  path: string,
  limit: number,
): { text: string; size: number; truncated: boolean } {
  const file = openSync(path, 'r');
  try {
    const size = fstatSync(file).size;
    const buffer = Buffer.alloc(Math.min(size, limit));
    let read = 0;
    while (read < buffer.length) {
      const count = readSync(file, buffer, read, buffer.length - read, read);
      if (!count) break;
      read += count;
    }
    return {
      text: buffer.subarray(0, read).toString('utf8'),
      size,
      truncated: read < size,
    };
  } finally {
    closeSync(file);
  }
}
/** `readLimit` is for a test, which reads a small file as a large one is read. */
/** How a file's text is taken for the prompt, where that is not the whole of it as it is. */
export interface ReadShape {
  /** The part that goes in: a rule's text without the frontmatter that says where it holds. */
  body?: (text: string, partial: boolean) => string;
  /** The line a cut text ends with, in place of the usual one. */
  cut?: string;
}
export function readCapped(
  path: string,
  readLimit = READ_LIMIT,
  shape: ReadShape = {},
): CappedText {
  const start = readStart(path, readLimit);
  // The cap counts what goes in: a file whose comments alone take it over the cap is read whole
  const raw = Buffer.from(
    stripBlockComments(
      shape.body ? shape.body(start.text, start.truncated) : start.text,
      start.truncated,
    ),
  );
  const text = raw.subarray(0, CONTEXT_FILE_CAP).toString('utf8').trim();
  const truncated = start.truncated || raw.length > CONTEXT_FILE_CAP;
  return {
    text: truncated
      ? `${text}\n\n${shape.cut ?? `[truncated: instruction file exceeds ${CONTEXT_FILE_CAP} bytes]`}`
      : text,
    bytes: start.truncated ? start.size : raw.length,
    truncated,
  };
}
export function readCappedText(path: string): string {
  return readCapped(path).text;
}
// As bigints: a Windows file id is 64 bits, and as a number neighbouring files' ids can round
// to the same value, so one would be taken for a copy of the other
export function fileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    return stat.isFile() ? `${stat.dev}:${stat.ino}` : undefined;
  } catch {
    return undefined;
  }
}
const NAMES = ['AGENTS.md', 'CLAUDE.md', 'MEMORY.md', 'agents.md'];
/**
 * A memory or instruction file that was found: where it is, as the system names it, and the
 * name it was looked for under. What kind of file it is goes by that name: a link called
 * `AGENTS.md` is an instruction file whatever the file it leads to is called.
 */
export interface MemorySource {
  path: string;
  name: string;
}

/** What says whether a file may be read for a prompt, and where it is: instruction_access.ts. */
type Admit = (
  path: string,
) =>
  | { ok: true; real: string; identity: string }
  | { ok: false; why: string; identity?: string };

/**
 * Those of the candidates that are files, each once however many names reach it, as the system
 * names it. `excluded` is asked of a file by the name it was looked for under: a file left out
 * there is not taken under a later name either. `admit`, where it is given, decides instead:
 * it knows the places a file may be read from and the names no file is read under. Without it
 * a link is still not followed to another machine.
 */
function existing(
  candidates: string[],
  seen: Set<string>,
  excluded?: (path: string) => boolean,
  admit?: Admit,
): MemorySource[] {
  const result: MemorySource[] = [];
  for (const name of candidates) {
    if (admit) {
      const admitted = admit(name);
      if (!admitted.ok) {
        if (admitted.why === 'excluded' && admitted.identity)
          seen.add(admitted.identity);
        continue;
      }
      if (seen.has(admitted.identity)) continue;
      seen.add(admitted.identity);
      result.push({ path: admitted.real, name });
      continue;
    }
    // A place of the person's own or of the workspace: on a share, it is read on that share
    const where = localRealPath(name, { trusted: name });
    if (!('real' in where)) continue;
    const identity = fileIdentity(where.real);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    if (excluded?.(name)) continue;
    result.push({ path: realpathSync(where.real), name });
  }
  return result;
}
/**
 * Your own instruction and memory files, which hold whatever the folder: the data folder's, then
 * the ones under your home.
 */
export function personalSources(
  home?: string,
  userHome = homedir(),
  seen = new Set<string>(),
  excluded?: (path: string) => boolean,
  admit?: Admit,
): MemorySource[] {
  const candidates: string[] = [];
  if (home) {
    for (const name of NAMES) candidates.push(join(home, name));
    candidates.push(join(home, 'memory', 'AGENTS.md'));
  }
  for (const name of NAMES) candidates.push(join(userHome, '.agents', name));
  candidates.push(join(userHome, '.deepagents', 'AGENTS.md'));
  candidates.push(join(userHome, '.claude', 'CLAUDE.md'));
  return existing(candidates, seen, excluded, admit);
}
/** Those files by where they are, for a list of what is read. */
export function personalSourcePaths(
  home?: string,
  userHome = homedir(),
  seen = new Set<string>(),
  excluded?: (path: string) => boolean,
): string[] {
  return personalSources(home, userHome, seen, excluded).map(
    (source) => source.path,
  );
}
/**
 * The workspace's own memory file, and the instruction files it keeps under its own names or in
 * the folder of an agent. The instruction files every folder above it can hold as well are found
 * with those folders (instruction_files.ts).
 */
export function workspaceSources(
  workspace: string,
  seen = new Set<string>(),
  excluded?: (path: string) => boolean,
  admit?: Admit,
): MemorySource[] {
  const candidates = NAMES.map((name) => join(workspace, name));
  for (const path of [
    '.agent/AGENTS.md',
    '.circle/AGENTS.md',
    '.deepagents/AGENTS.md',
  ])
    candidates.push(join(workspace, path));
  return existing(candidates, seen, excluded, admit);
}
/** Those files by where they are, for a list of what is read. */
export function workspaceSourcePaths(
  workspace: string,
  seen = new Set<string>(),
  excluded?: (path: string) => boolean,
): string[] {
  return workspaceSources(workspace, seen, excluded).map(
    (source) => source.path,
  );
}
export function memorySourcePaths(
  workspace: string,
  home?: string,
  userHome = homedir(),
): string[] {
  const seen = new Set<string>();
  return [
    ...personalSourcePaths(home, userHome, seen),
    ...workspaceSourcePaths(workspace, seen),
  ];
}
/** The names `--no-context-files` leaves out wherever they are: instructions, where MEMORY.md is memory. */
const INSTRUCTION_NAMES = [
  'agents.md',
  'agents.override.md',
  'claude.md',
  'claude.local.md',
];
/** Whether a file is an instruction file by its name, where MEMORY.md is memory. */
export function instructionName(path: string): boolean {
  return INSTRUCTION_NAMES.includes(
    path.replaceAll('\\', '/').split('/').at(-1)!.toLowerCase(),
  );
}
/** A file read for a memory section, with the file that imports it when it is there for that. */
export interface MemoryBlock {
  path: string;
  file: CappedText;
  parent?: string;
}
export interface MemoryFormat {
  /** Told of each file that went in. */
  read?: (path: string, file: CappedText, parent?: string) => void;
  /** The files an instruction file brings in, which go in after it; a memory file brings in none. */
  imports?: (path: string, text: string) => MemoryBlock[];
  /** Files read by the caller, which close the section: asked for once the others are in. */
  more?: () => MemoryBlock[];
}
/**
 * One memory section of the prompt with these files. A file the prompt already has is left out:
 * `included` holds the files it has, and takes these.
 */
export function formatMemoryFiles(
  sources: readonly (string | MemorySource)[],
  included: Set<string>,
  noContextFiles = false,
  { read, imports, more }: MemoryFormat = {},
): string {
  const blocks: string[] = [];
  const add = (block: MemoryBlock): void => {
    blocks.push(
      `<memory_file path="${block.path}">\n${block.file.text}\n</memory_file>`,
    );
    read?.(block.path, block.file, block.parent);
  };
  for (const source of sources) {
    const path = typeof source === 'string' ? source : source.path;
    // An instruction file by the name it was found under, not by where a link took it
    const instruction = instructionName(
      typeof source === 'string' ? source : source.name,
    );
    const identity = fileIdentity(path);
    if (!identity || included.has(identity)) continue;
    if (noContextFiles && instruction) continue;
    included.add(identity);
    try {
      const file = readCapped(path);
      blocks.push(`<memory_file path="${path}">\n${file.text}\n</memory_file>`);
      read?.(path, file);
      if (imports && instruction)
        for (const imported of imports(path, file.text)) add(imported);
    } catch {
      /* A removed memory file must not break the request. */
    }
  }
  for (const block of more?.() ?? []) add(block);
  return blocks.length
    ? '<memory>\n' + blocks.join('\n\n') + '\n</memory>'
    : '';
}

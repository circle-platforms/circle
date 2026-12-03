import { statSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
/** Instruction and memory files stop here, with a note when the rest was left out. */
export const CONTEXT_FILE_CAP = 24_000;
/**
 * A Markdown text without its block comments: an HTML comment that begins a line, up to the `-->`
 * that ends it. Such a comment is a note for the people who keep the file, and what it holds is
 * not for the model. A comment in the middle of a line stays, and so does everything in a fenced
 * code block. One that is never closed stays too: it would take the rest of the file with it.
 */
export function stripBlockComments(text: string): string {
  const lines = text.split('\n');
  const kept: string[] = [];
  let fence: { mark: string; length: number } | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = index ? lines[index]! : lines[0]!.replace(/^\uFEFF/, '');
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
    const opened = /^ {0,3}<!--/.exec(line);
    if (!opened) {
      kept.push(lines[index]!);
      continue;
    }
    let last = index;
    let closed = line.indexOf('-->', opened[0].length);
    while (closed < 0 && last + 1 < lines.length)
      closed = lines[++last]!.indexOf('-->');
    if (closed < 0) {
      kept.push(lines[index]!);
      continue;
    }
    // What stands after the comment on its last line is not part of it
    const rest = (last === index ? line : lines[last]!).slice(closed + 3);
    if (rest.trim()) kept.push(rest);
    index = last;
  }
  return kept.join('\n');
}
export function readCappedText(path: string): string {
  // The cap counts what goes in: a file whose comments alone take it over the cap is read whole
  const raw = Buffer.from(stripBlockComments(readFileSync(path, 'utf8')));
  const text = raw.subarray(0, CONTEXT_FILE_CAP).toString('utf8').trim();
  if (raw.length <= CONTEXT_FILE_CAP) return text;
  return `${text}\n\n[truncated: instruction file exceeds ${CONTEXT_FILE_CAP} bytes]`;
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
/** Those of the candidates that are files, each once however many names reach it, as the system names it. */
function existing(candidates: string[], seen: Set<string>): string[] {
  const result: string[] = [];
  for (const path of candidates) {
    const identity = fileIdentity(path);
    if (!identity || seen.has(identity)) continue;
    seen.add(identity);
    result.push(realpathSync(path));
  }
  return result;
}
/**
 * Your own instruction and memory files, which hold whatever the folder: the data folder's, then
 * the ones under your home.
 */
export function personalSourcePaths(
  home?: string,
  userHome = homedir(),
  seen = new Set<string>(),
): string[] {
  const candidates: string[] = [];
  if (home) {
    for (const name of NAMES) candidates.push(join(home, name));
    candidates.push(join(home, 'memory', 'AGENTS.md'));
  }
  for (const name of NAMES) candidates.push(join(userHome, '.agents', name));
  candidates.push(join(userHome, '.deepagents', 'AGENTS.md'));
  candidates.push(join(userHome, '.claude', 'CLAUDE.md'));
  return existing(candidates, seen);
}
/**
 * The workspace's own memory file, and the instruction files it keeps under its own names or in
 * the folder of an agent. The instruction files every folder above it can hold as well are found
 * with those folders (instruction_files.ts).
 */
export function workspaceSourcePaths(
  workspace: string,
  seen = new Set<string>(),
): string[] {
  const candidates = NAMES.map((name) => join(workspace, name));
  for (const path of [
    '.agent/AGENTS.md',
    '.circle/AGENTS.md',
    '.deepagents/AGENTS.md',
  ])
    candidates.push(join(workspace, path));
  return existing(candidates, seen);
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
/**
 * One memory section of the prompt with these files. A file the prompt already has is left out:
 * `included` holds the files it has, and takes these.
 */
export function formatMemoryFiles(
  paths: string[],
  included: Set<string>,
  noContextFiles = false,
): string {
  const blocks: string[] = [];
  for (const path of paths) {
    const identity = fileIdentity(path);
    if (!identity || included.has(identity)) continue;
    const name = path.replaceAll('\\', '/').split('/').at(-1)!.toLowerCase();
    if (noContextFiles && INSTRUCTION_NAMES.includes(name)) continue;
    included.add(identity);
    try {
      blocks.push(
        `<memory_file path="${path}">\n${readCappedText(path)}\n</memory_file>`,
      );
    } catch {
      /* A removed memory file must not break the request. */
    }
  }
  return blocks.length
    ? '<memory>\n' + blocks.join('\n\n') + '\n</memory>'
    : '';
}

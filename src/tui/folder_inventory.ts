// What trusting a folder loads from the folder itself, found by the same loaders the session
// uses: its instruction files, skills, custom commands, extensions and project settings.
// The instruction files and rules of the folders above it are read with its own, so they are
// listed too, after its own; nothing else of a parent folder is this folder's. Your own instruction
// files, skills, commands and extensions are not the folder's and are left out.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { discoverCustomCommands } from '../commands.js';
import { ExtensionHost } from '../extensions.js';
import {
  folderInstructionPaths,
  instructionFolders,
  ownRuleFiles,
} from '../instruction_files.js';
import {
  personalSourcePaths,
  workspaceSourcePaths,
} from '../memory_sources.js';
import { discoverSkills } from '../skills.js';
import { displayPath } from './status_rows.js';

export interface FolderItem {
  kind:
    | 'instructions'
    | 'skills'
    | 'commands'
    | 'extensions'
    | 'settings'
    | 'hooks';
  count: number;
  where: string;
  names: string[];
}
// A folder that does not exist: the loaders look there for your own things and find none.
const NOWHERE = '/nonexistent-circle-user-home';

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** `leftOut` says which of the instruction files found are not to be listed. */
export function folderInventory(
  workspace: string,
  leftOut: (path: string) => boolean = () => false,
): FolderItem[] {
  const folder = real(workspace);
  const inside = (path: string): boolean => {
    const rel = relative(folder, real(path));
    return !rel.startsWith('..') && !isAbsolute(rel);
  };
  const shown = (path: string): string => {
    const rel = relative(folder, real(path));
    return !rel.startsWith('..') && !isAbsolute(rel)
      ? rel || '.'
      : displayPath(path);
  };
  const whereOf = (paths: string[]): string => {
    const roots = [...new Set(paths.map(shown))].sort();
    return roots.length === 1
      ? roots[0]!
      : roots.slice(0, 2).join(', ') + (roots.length > 2 ? ' …' : '');
  };
  const items: FolderItem[] = [];
  // One record of what was found, so that a file under two names is listed once. Your own
  // files under your home go in first and are not listed: a folder below your home reaches
  // them as a parent's, and they are yours whatever the folder.
  const found = new Set<string>();
  personalSourcePaths(undefined, homedir(), found);
  ownRuleFiles(homedir(), found);
  // The folder's own first, then the nearest folder above it and so on up: the row is cut at
  // its end where it does not fit
  const instructions = [
    ...folderInstructionPaths(folder, found),
    ...workspaceSourcePaths(folder, found),
    ...instructionFolders(folder)
      .slice(0, -1)
      .reverse()
      .flatMap((parent) => folderInstructionPaths(parent, found, folder)),
  ].filter((path) => !leftOut(path));
  if (instructions.length)
    items.push({
      kind: 'instructions',
      count: instructions.length,
      where: whereOf(instructions),
      names: instructions.map(shown),
    });
  const skills = discoverSkills(folder, NOWHERE, NOWHERE).filter(
    (skill) =>
      skill.source_label.startsWith('Project') ||
      skill.source_label.startsWith('Ancestor'),
  );
  if (skills.length)
    items.push({
      kind: 'skills',
      count: skills.length,
      where: whereOf(skills.map((skill) => dirname(dirname(skill.path)))),
      names: skills.map((skill) => skill.name),
    });
  const commands = discoverCustomCommands(folder, NOWHERE, NOWHERE).filter(
    (command) => inside(command.source),
  );
  if (commands.length)
    items.push({
      kind: 'commands',
      count: commands.length,
      where: whereOf(commands.map((command) => dirname(command.source))),
      names: commands.map((command) => command.name),
    });
  const extensions = new ExtensionHost({
    home: NOWHERE,
    workspace: folder,
    trusted: true,
  })
    .discover()
    .filter((found) => found.source === 'project');
  if (extensions.length)
    items.push({
      kind: 'extensions',
      count: extensions.length,
      where: whereOf(extensions.map((found) => dirname(dirname(found.path)))),
      names: extensions.map((found) => found.name),
    });
  const settings = join(folder, '.circle', 'settings.json');
  if (existsSync(settings) && statSync(settings).isFile())
    items.push({
      kind: 'settings',
      count: 1,
      where: shown(settings),
      names: [],
    });
  const hooks = join(folder, '.circle', 'hooks.json');
  if (existsSync(hooks) && statSync(hooks).isFile())
    items.push({
      kind: 'hooks',
      count: 1,
      where: shown(hooks),
      names: [],
    });
  return items;
}

// The row's words: the instruction files by name, settings by where they are, the rest as
// `3 in .circle/skills`.
export function folderItemText(item: FolderItem): string {
  if (item.kind === 'instructions') return item.names.join(', ');
  if (item.kind === 'settings' || item.kind === 'hooks') return item.where;
  return `${item.count} in ${item.where}`;
}

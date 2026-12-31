import { createHash } from 'node:crypto';
import {
  gitQueryStartsOnlyGit,
  readOnlyExecution,
  type ReadOnlyExecution,
} from './read_only_command.js';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { canonicalPath, circleHome, normalizeWorkspace } from './paths.js';
import { isRecord, readJson, writePrivateJson } from './settings.js';
import {
  DEFAULT_CREDENTIAL_FILES,
  matchPattern,
  protectedWorkspaceName,
  sessionFolderName,
} from './file_patterns.js';
import {
  decideRule,
  ruleFileFor,
  ruleSources,
  ruleWhere,
  sessionSource,
  type McpToolOwner,
  type RuleDecision,
  type RuleEffect,
  type RuleSource,
} from './approval_rules.js';
import type { KeyFolder } from './key_folder.js';

export type Verdict = 'DENY' | 'ASK' | 'ASK_FORCED';
export interface Review {
  verdict: Verdict;
  reason: string;
  message: string;
  pattern: string;
  scope: string;
  warn_delete: boolean;
  prefix: string[];
  covered_by: string[];
  /**
   * Asks in every mode, auto included, and nothing answers for the person: no rule, setting or hook's allow. A run
   * that cannot show a card does not run it. An ask rule, a tool its MCP server marks so, a delete of a critical path.
   */
  always: boolean;
}
const review = (
  verdict: Verdict,
  reason: string,
  extra: Partial<Review> = {},
): Review => ({
  verdict,
  reason,
  message: '',
  pattern: '',
  scope: '',
  warn_delete: false,
  prefix: [],
  covered_by: [],
  always: false,
  ...extra,
});
// The names live in src/file_patterns.ts, where a module with no Node.js import
// can read them: the desktop settings page lists and checks them the same way.
export { DEFAULT_CREDENTIAL_FILES };
const READERS = new Set(
  'ls cat head tail wc pwd which whoami date uname file stat du df tree basename dirname realpath readlink true diff cmp nl cut grep egrep fgrep rg find cd test jq git'.split(
    ' ',
  ),
);
const PRIVILEGED = new Set('sudo su doas pkexec runas gsudo'.split(' '));
const DELETES = new Set(
  'rm rmdir unlink shred srm trash trash-put del erase rd remove-item ri'.split(
    ' ',
  ),
);
const DISK = new Set(
  'dd truncate wipefs fdisk parted format diskpart cipher sdelete clear-disk format-volume'.split(
    ' ',
  ),
);
const SEPARATORS = new Set([
  ';',
  '&&',
  '||',
  '|',
  '&',
  '|&',
  '(',
  ')',
  '{',
  '}',
]);
const READ_GIT = new Set(
  'status diff log show rev-parse ls-files blame describe shortlog grep ls-tree cat-file branch'.split(
    ' ',
  ),
);
export function wildcard(
  pattern: string,
  value: string,
  insensitive = process.platform === 'win32',
): boolean {
  return matchPattern(pattern, value, insensitive);
}
export function commandTokens(
  command: string,
  platform: string = process.platform,
): string[] | null {
  const out: string[] = [];
  let word = '';
  let quote = '';
  let started = false;
  // A POSIX shell escapes whatever follows a backslash. cmd.exe has no such rule: there
  // a backslash separates folders, and only a quote is escaped (the rule PowerShell and
  // the C runtime use). So `C:\proj\.env` names the file `.env` here, and is not read as
  // the single word `C:proj.env`.
  const escapes = (next: string | undefined): boolean =>
    next === undefined
      ? false
      : platform === 'win32'
        ? next === '"' || next === "'"
        : true;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (char === '\\' && quote !== "'" && escapes(command[i + 1])) {
      if (++i >= command.length) return null;
      word += command[i];
      started = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
      started = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      started = true;
      continue;
    }
    if (/\s/.test(char) || /[;&|<>(){}]/.test(char) || char === '`') {
      if (started) {
        out.push(word);
        word = '';
        started = false;
      }
      if (char === '\n' || char === '`') out.push(';');
      else if (!/\s/.test(char)) {
        const next = command[i + 1];
        if (next === char && ['&', '|', '<', '>'].includes(char)) {
          out.push(char + next);
          i++;
        } else out.push(char);
      }
    } else {
      word += char;
      started = true;
    }
  }
  if (quote) return null;
  if (started) out.push(word);
  return out;
}
function program(token: string, platform: string = process.platform): string {
  const name = basename(token.replace(/\\/g, '/'));
  return platform === 'win32'
    ? name.toLowerCase().replace(/\.(exe|com|cmd|bat)$/, '')
    : name;
}
function unwrap(words: string[], platform: string): string[] {
  let i = 0;
  while (i < words.length) {
    const head = program(words[i]!, platform);
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
    else if (head === 'env') {
      i++;
      while (
        i < words.length &&
        (/^-/.test(words[i]!) || /^[A-Za-z_]\w*=/.test(words[i]!))
      )
        i++;
    } else if (
      [
        'nohup',
        'time',
        'command',
        'builtin',
        'exec',
        'stdbuf',
        'caffeinate',
      ].includes(head)
    )
      i++;
    else if (['nice', 'timeout', 'ionice', 'xargs'].includes(head)) {
      i++;
      while (words[i]?.startsWith('-')) {
        const flag = words[i++]!;
        if (
          ['-n', '-I', '-L', '-P', '-d', '-s', '-a', '-E', '-c'].includes(flag)
        )
          i++;
      }
      if (head === 'timeout') i++;
    } else break;
  }
  return words.slice(i);
}
function segments(tokens: string[]): string[][] {
  const out: string[][] = [[]];
  for (const token of tokens) {
    if (SEPARATORS.has(token)) out.push([]);
    else out.at(-1)!.push(token);
  }
  return out.filter((words) => words.length);
}
/** Shell words that start a segment without being its command. */
const SHELL_KEYWORDS = new Set([
  'then',
  'do',
  'else',
  'elif',
  'if',
  'while',
  'until',
  '!',
  '{',
  '(',
]);
/** Programs that run a command handed to them, which a line's words do not show. */
const RUNS_OTHERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
  'pwsh',
  'powershell',
  'cmd',
  'eval',
  'sudo',
  'doas',
  'su',
  'parallel',
  'watch',
  'ssh',
]);
/**
 * The commands a command line runs, one per segment between `&&`, `;`, `|` and the like: each without the shell
 * words, variable assignments and wrappers (`time`, `env`, `xargs`, …) it starts with, and its program by name
 * (`/usr/bin/git push` is `git push`). `uncertain` says some segment hands a command to another program, so what
 * the line runs cannot be told from its words. Null when the line cannot be split into words.
 */
export function commandSegments(
  command: string,
  platform: string = process.platform,
): { segments: string[]; uncertain: boolean } | null {
  const tokens = commandTokens(command, platform);
  if (!tokens) return null;
  let uncertain = false;
  const found = segments(tokens)
    .map((words) => {
      let i = 0;
      while (i < words.length && SHELL_KEYWORDS.has(words[i]!)) i++;
      const rest = unwrap(words.slice(i), platform);
      if (!rest.length) return '';
      const head = program(rest[0]!, platform);
      if (
        RUNS_OTHERS.has(head) ||
        (head === 'find' &&
          rest.some((word) => /^-(exec|execdir|ok|okdir)$/.test(word)))
      )
        uncertain = true;
      return [head, ...rest.slice(1)].join(' ');
    })
    .filter(Boolean);
  return { segments: found, uncertain };
}
function flag(args: string[], short: string, long: string): boolean {
  return args
    .slice(0, args.includes('--') ? args.indexOf('--') : undefined)
    .some(
      (word) =>
        Boolean(long && (word === long || word.startsWith(long + '='))) ||
        Boolean(
          short &&
          word.startsWith('-') &&
          !word.startsWith('--') &&
          word.slice(1).includes(short),
        ),
    );
}
function destructiveGit(args: string[]): boolean {
  let i = 0;
  const valueFlags = new Set([
    '-C',
    '-c',
    '--config-env',
    '--git-dir',
    '--namespace',
    '--super-prefix',
    '--work-tree',
  ]);
  while (args[i]?.startsWith('-')) i += valueFlags.has(args[i]!) ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (sub === 'reset')
    return flag(rest, '', '--hard') || flag(rest, '', '--merge');
  if (sub === 'clean') return flag(rest, 'f', '--force');
  if (sub === 'push')
    return (
      flag(rest, 'f', '--force') ||
      flag(rest, '', '--force-with-lease') ||
      flag(rest, '', '--mirror') ||
      flag(rest, 'd', '--delete') ||
      rest.some((word) => /^[+:].+/.test(word))
    );
  if (sub === 'branch')
    return (
      flag(rest, 'D', '') ||
      (flag(rest, 'd', '--delete') && flag(rest, 'f', '--force'))
    );
  if (sub === 'stash') return ['drop', 'clear'].includes(rest[0] ?? '');
  if (sub === 'checkout')
    return flag(rest, 'f', '--force') || rest.includes('--') || rest[0] === '.';
  if (sub === 'restore')
    return !flag(rest, 'S', '--staged') || flag(rest, 'W', '--worktree');
  return ['rm', 'filter-branch', 'filter-repo'].includes(sub ?? '');
}
const SYSTEM_STATE: Record<string, string[]> = {
  reg: ['delete'],
  sc: ['delete'],
  vssadmin: ['delete', 'delete-shadows'],
  wevtutil: ['cl', 'clear-log'],
};

/** Deleting registry keys, services, scheduled tasks, shadow copies or the event log. */
function destroysSystemState(head: string, args: string[]): boolean {
  // An own lookup: a program named `toString` must not reach Object.prototype here.
  const verbs = Object.hasOwn(SYSTEM_STATE, head)
    ? SYSTEM_STATE[head]
    : undefined;
  if (verbs) return verbs.includes((args[0] ?? '').toLowerCase());
  return head === 'schtasks' && args.some((word) => /^\/delete$/i.test(word));
}

export function classifyCommand(
  command: string,
  patterns = DEFAULT_CREDENTIAL_FILES,
  depth = 0,
  platform: string = process.platform,
  /** Where this run's commands may name a certificate or key. Unset, nowhere. */
  keys?: KeyFolder,
  seen: Set<string> = new Set(),
): Review {
  if (seen.has(command)) return review('ASK', 'runs a shell command');
  seen.add(command);
  const tokens = commandTokens(command, platform);
  if (!tokens) return review('ASK_FORCED', 'command could not be parsed');
  let forced: Review | undefined;
  let readOnly = tokens.length > 0 && !/\$\(|`|[<>]/.test(command);
  for (const raw of segments(tokens)) {
    const words = unwrap(raw, platform);
    const head = program(words[0] ?? '', platform);
    const args = words.slice(1);
    const codeAt = args.findIndex((word) => /^-[^-]*c/.test(word));
    const shellCode =
      ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'].includes(head) && codeAt >= 0
        ? args[codeAt + 1]
        : undefined;
    for (const [index, token] of raw.entries()) {
      // A command of its own, whose names are read below
      if (
        shellCode !== undefined &&
        token === shellCode &&
        keys?.covers(basename(token)) &&
        commandTokens(token, platform)
      )
        continue;
      // A word that leaves files out of what git or ripgrep goes through names none it
      // reads: git's `:(exclude)` pathspec, and a `!` glob given to ripgrep.
      if (
        (raw[0] === 'git' && token.startsWith(':(exclude')) ||
        (raw[0] === 'rg' &&
          token.startsWith('!') &&
          ['--iglob', '--glob', '-g'].includes(raw[index - 1] ?? ''))
      )
        continue;
      for (const candidate of [
        token,
        token.includes('=') ? token.split('=').slice(1).join('=') : '',
      ]) {
        const name = basename(candidate.replace(/\\/g, '/'));
        if (
          patterns.some((pattern) =>
            wildcard(pattern, name, platform === 'win32'),
          ) &&
          !keys?.allows(token, command)
        )
          return review('DENY', `credential file ${name}`, {
            message: `Denied by approval policy: '${name}' is a credential file; commands may not read, copy or change it.${keys?.advice(name) ?? ''}`,
          });
      }
    }
    if (PRIVILEGED.has(head))
      return review('DENY', 'privilege escalation', {
        message: `Denied by approval policy: '${head}' is not allowed.`,
      });
    if (shellCode) {
      const nested = classifyCommand(
        shellCode,
        patterns,
        depth + 1,
        platform,
        keys,
        seen,
      );
      if (nested.verdict === 'DENY') return nested;
      if (nested.verdict === 'ASK_FORCED') forced = nested;
    }
    if (/^python\d*(?:\.\d+)*$/.test(head) && codeAt >= 0) {
      const code = args[codeAt + 1] ?? '';
      for (const match of code.matchAll(/['"]([^'"\n]+)['"]/g))
        if (
          patterns.some((pattern) =>
            wildcard(pattern, basename(match[1]!), platform === 'win32'),
          ) &&
          !keys?.allows(match[1]!, code)
        ) {
          const advice = keys?.advice(basename(match[1]!));
          return review('DENY', 'credential file in Python code', {
            message: advice
              ? `Denied by approval policy: credential file in Python code.${advice}`
              : '',
          });
        }
      if (
        /\b(?:shutil\.rmtree|os\.(?:remove|unlink|rmdir|removedirs))\s*\(|\.(?:unlink|rmdir)\s*\(/.test(
          code,
        )
      )
        forced = review('ASK_FORCED', 'python code deletes files', {
          warn_delete: true,
        });
    }
    if (
      DELETES.has(head) ||
      DISK.has(head) ||
      head.startsWith('mkfs') ||
      (head === 'git' && destructiveGit(args)) ||
      (head === 'find' && args.includes('-delete')) ||
      destroysSystemState(head, args)
    )
      forced = review('ASK_FORCED', 'destructive operation', {
        warn_delete: true,
      });
    if (head === 'find')
      for (const action of ['-exec', '-execdir', '-ok', '-okdir']) {
        const index = args.indexOf(action);
        if (index >= 0) {
          const nested = classifyCommand(
            args
              .slice(index + 1)
              .filter((word) => word !== '{}')
              .join(' '),
            patterns,
            depth + 1,
            platform,
            keys,
            seen,
          );
          if (nested.verdict === 'DENY') return nested;
          if (nested.verdict === 'ASK_FORCED') forced = nested;
        }
      }
    if (head === 'cmd') {
      const index = args.findIndex((word) => /^\/[ckr]/i.test(word));
      if (index >= 0) {
        const nested = classifyCommand(
          [args[index]!.slice(2), ...args.slice(index + 1)].join(' '),
          patterns,
          depth + 1,
          platform,
          keys,
          seen,
        );
        if (nested.verdict === 'DENY') return nested;
        if (nested.verdict === 'ASK_FORCED') forced = nested;
      }
    }
    if (head === 'pwsh' || head === 'powershell') {
      const index = args.findIndex((word) =>
        /^-(?:c|comm|command)$/i.test(word),
      );
      if (args.some((word) => /^-(?:ec|encodedcommand)$/i.test(word)))
        forced = review('ASK_FORCED', 'encoded command');
      else if (index >= 0) {
        const nested = classifyCommand(
          args.slice(index + 1).join(' '),
          patterns,
          depth + 1,
          platform,
          keys,
          seen,
        );
        if (nested.verdict === 'DENY') return nested;
        if (nested.verdict === 'ASK_FORCED') forced = nested;
      }
    }
    if (
      !READERS.has(head) ||
      words[0] !== head ||
      raw.length !== words.length ||
      raw.some((word) => /^[A-Za-z_]\w*=/.test(word))
    )
      readOnly = false;
    if (
      head === 'git' &&
      (!READ_GIT.has(args[0] ?? '') ||
        args.some((word) =>
          /^--(?:output|ext-diff|open-files-in-pager)/.test(word),
        ) ||
        (args[0] === 'branch' &&
          args
            .slice(1)
            .some(
              (word) =>
                ![
                  '-a',
                  '-r',
                  '-v',
                  '-vv',
                  '--list',
                  '--all',
                  '--remotes',
                  '--show-current',
                  '--no-color',
                ].includes(word),
            )))
    )
      readOnly = false;
    if (
      (head === 'find' &&
        args.some((word) =>
          /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/.test(
            word,
          ),
        )) ||
      (head === 'rg' && args.some((word) => word.startsWith('--pre'))) ||
      (head === 'tree' && args.some((word) => word.startsWith('-o'))) ||
      (head === 'file' && args.includes('-C')) ||
      (head === 'date' &&
        args.some((word) => word.startsWith('-s') || word.startsWith('--set')))
    )
      readOnly = false;
  }
  for (const match of command.matchAll(/\$\(([^()]*)\)/g)) {
    const nested = classifyCommand(
      match[1]!,
      patterns,
      depth + 1,
      platform,
      keys,
      seen,
    );
    if (nested.verdict === 'DENY') return nested;
    if (nested.verdict === 'ASK_FORCED') forced = nested;
  }
  if (forced) return forced;
  return readOnly && depth === 0
    ? review('ASK', 'only reads', {
        pattern: 'read-only',
        scope: 'read-only commands (ls, cat, rg, git status, git diff …)',
      })
    : review('ASK', 'runs a shell command');
}
/** Names under the root a variable left empty would most likely leave a delete with. */
const TOP_LEVEL = new Set(
  'bin boot dev etc home lib lib64 media mnt opt proc root run sbin srv sys tmp usr var Users Applications Library System Volumes private'.split(
    ' ',
  ),
);
/**
 * Whether deleting a path is deleting what no mode deletes without asking: the root of a file system, a folder right
 * under it, your home folder, or the workspace or a folder that holds it.
 */
export function criticalPath(
  target: string,
  workspace: string,
  home: string = homedir(),
): boolean {
  const resolved = resolve(workspace, target);
  const { root } = parse(resolved);
  if (resolved === root || dirname(resolved) === root) return true;
  const real = (path: string): string => {
    try {
      return canonicalPath(path);
    } catch {
      return resolve(path);
    }
  };
  const path = real(resolved);
  if (path === real(home)) return true;
  const rel = relative(path, real(workspace));
  return rel === '' || (!isAbsolute(rel) && rel.split(sep)[0] !== '..');
}
/**
 * The first word a removal (`rm`, `rmdir`, and the Windows ones) in a command deletes that is a critical path, or a
 * target that cannot be checked before the command runs: one made by a command substitution, a variable that left
 * empty names the root or a folder under it, or a glob right under a critical path such as `~/*` or `*`. Commands in
 * `sh -c` and in `$(…)` are looked into.
 */
export function criticalRemoval(
  command: string,
  workspace: string,
  home: string = homedir(),
  platform: string = process.platform,
  seen: Set<string> = new Set(),
): string | undefined {
  if (seen.has(command)) return undefined;
  seen.add(command);
  // A substitution in backquotes is read as the one in $(…) is
  const tokens = commandTokens(
    command.replace(/`([^`]*)`/g, '$($1)'),
    platform,
  );
  if (!tokens) return undefined;
  const critical = (word: string): boolean => {
    // A command substitution follows (the words split there): what comes before it is what is left when it prints
    // nothing, and a target that is only one cannot be checked
    if (word.endsWith('$')) {
      const before = word.slice(0, -1);
      return before === '' || critical(before);
    }
    if (/\$\(|`/.test(word)) return true;
    const path = word
      .replace(/^~(?=$|[\\/])/, home)
      .replace(/^\$\{?HOME\}?(?=$|[\\/])/, home);
    if (path.includes('$')) {
      // What is left when the variables are empty
      const rest = path.replace(
        /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|\$[0-9@*#?]/g,
        '',
      );
      const names = rest.split(/[\\/]+/).filter(Boolean);
      return (
        names.length === 0 ||
        (names.length === 1 && (names[0] === '*' || TOP_LEVEL.has(names[0]!)))
      );
    }
    // A glob right under a folder reaches everything in it
    const folder =
      path === '*' ? '.' : path.replace(/[\\/]\*[\\/]?$/, '') || '/';
    return criticalPath(folder, workspace, home);
  };
  for (const raw of segments(tokens)) {
    const words = unwrap(raw, platform);
    const head = program(words[0] ?? '', platform);
    const args = words.slice(1);
    const codeAt = args.findIndex((word) => /^-[^-]*c/.test(word));
    if (
      ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'].includes(head) &&
      codeAt >= 0 &&
      args[codeAt + 1]
    ) {
      const nested = criticalRemoval(
        args[codeAt + 1]!,
        workspace,
        home,
        platform,
        seen,
      );
      if (nested) return nested;
    }
    if (
      !['rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri'].includes(head)
    )
      continue;
    let options = true;
    for (const word of args) {
      if (options && word === '--') {
        options = false;
        continue;
      }
      if (
        options &&
        (/^-/.test(word) || (platform === 'win32' && /^\/[a-z]+$/i.test(word)))
      )
        continue;
      if (critical(word)) return word;
    }
  }
  for (const match of command.matchAll(/\$\(([^()]*)\)/g)) {
    const nested = criticalRemoval(match[1]!, workspace, home, platform, seen);
    if (nested) return nested;
  }
  return undefined;
}
export function commandPrefix(
  command: string,
  platform: string = process.platform,
): string[] {
  const words = commandTokens(command, platform);
  if (
    !words?.length ||
    /\$|`|[;&|<>\n(){}]/.test(command) ||
    unwrap(words, platform).length !== words.length
  )
    return [];
  const head = program(words[0]!, platform);
  const rest = words.slice(1);
  if (/^python\d*(?:\.\d+)*$/.test(head))
    return rest[0] === '-m' && rest[1]
      ? words.slice(0, 3)
      : rest[0] && !rest[0].startsWith('-')
        ? words.slice(0, 2)
        : [];
  if (
    [
      'node',
      'ruby',
      'perl',
      'php',
      'bash',
      'sh',
      'zsh',
      'pwsh',
      'powershell',
    ].includes(head)
  )
    return rest[0] && !rest[0].startsWith('-') ? words.slice(0, 2) : [];
  if (
    [
      'git',
      'npm',
      'pnpm',
      'yarn',
      'bun',
      'deno',
      'npx',
      'uv',
      'pip',
      'cargo',
      'go',
      'make',
      'docker',
      'gh',
    ].includes(head)
  )
    return /^[A-Za-z][\w:-]*$/.test(rest[0] ?? '')
      ? words.slice(
          0,
          [
            'run',
            'exec',
            'compose',
            'x',
            'dlx',
            'tool',
            'mod',
            'workspace',
          ].includes(rest[0]!) && rest[1]
            ? 3
            : 2,
        )
      : [];
  if (
    READERS.has(head) ||
    [
      'curl',
      'wget',
      'ssh',
      'scp',
      'rsync',
      'chmod',
      'chown',
      'kill',
      'mv',
      'cp',
      'ln',
      'open',
      'eval',
      'source',
      '.',
      'sed',
      'awk',
      'tee',
    ].includes(head) ||
    PRIVILEGED.has(head)
  )
    return [];
  return words.slice(0, 1);
}
// The leading `cd <folder> &&` (or `;`) of a command, when the folder is the
// workspace itself; what remains is the command that rules and hashes see.
function stripLeadingCd(command: string, workspace: string): string {
  const leading = command.match(
    /^\s*cd\s+(?:--\s+)?("[^"$`]*"|'[^']*'|[^\s;&|<>()$`'"]+)\s*(?:&&|;)\s*/,
  );
  if (
    leading &&
    normalizeWorkspace(
      resolve(workspace, leading[1]!.replace(/^['"]|['"]$/g, '')),
    ) === normalizeWorkspace(workspace)
  )
    return command.slice(leading[0].length);
  return command;
}
/**
 * Whether `allowed_commands` patterns from the settings cover a command:
 * every segment of it, after a leading workspace `cd` is stripped, matches
 * one of the patterns as a wildcard. A command that does not parse, or parses
 * to nothing, is never covered.
 */
export function commandAllowed(
  command: string,
  patterns: readonly string[],
  workspace: string,
): boolean {
  if (!patterns.length) return false;
  const tokens = commandTokens(stripLeadingCd(command, workspace));
  if (!tokens) return false;
  const parts = segments(tokens);
  if (!parts.length) return false;
  return parts.every((words) =>
    patterns.some((pattern) => wildcard(pattern, words.join(' '))),
  );
}
interface Rule {
  tool: string;
  pattern: string;
  label: string;
  at: number;
}
interface StoreData {
  rules: Rule[];
  log: (Rule & { kind: string })[];
}
export class ApprovalStore {
  constructor(readonly root: string) {}
  /** The file this conversation's rules live in. */
  path(thread: string): string {
    return join(
      this.root,
      createHash('sha256').update(thread).digest('hex').slice(0, 32) + '.json',
    );
  }
  private load(thread: string): StoreData {
    try {
      const raw = readJson(this.path(thread));
      if (isRecord(raw))
        return {
          // The Python releases revoked a rule by marking it instead of removing
          // it. A conversation of theirs may still have such a file: a marked rule
          // stays revoked, and the next save drops it.
          rules: (Array.isArray(raw.rules) ? (raw.rules as Rule[]) : []).filter(
            (rule) =>
              isRecord(rule) && !(rule as { revoked?: unknown }).revoked,
          ),
          log: Array.isArray(raw.log) ? (raw.log as StoreData['log']) : [],
        };
    } catch {
      /* No rules yet. */
    }
    return { rules: [], log: [] };
  }
  private save(thread: string, data: StoreData): void {
    mkdirSync(this.root, { recursive: true });
    writePrivateJson(this.path(thread), data);
  }
  rules(thread: string): Rule[] {
    return this.load(thread).rules;
  }
  // Decisions in this session, oldest first: once, always, reject or revoke.
  log(thread: string): StoreData['log'] {
    return this.load(thread).log;
  }
  remove(thread: string): void {
    rmSync(this.path(thread), { force: true });
  }
  record(
    thread: string,
    kind: string,
    tool: string,
    pattern: string,
    label: string,
  ): void {
    const data = this.load(thread);
    const entry = { tool, pattern, label, at: Date.now() / 1000 };
    if (
      kind === 'always' &&
      !data.rules.some((rule) => rule.tool === tool && rule.pattern === pattern)
    )
      data.rules.push(entry);
    data.log.push({ ...entry, kind });
    this.save(thread, data);
  }
  revoke(thread: string, index: number): Rule | undefined {
    const data = this.load(thread);
    const [entry] = data.rules.splice(index, 1);
    if (entry) {
      data.log.push({ ...entry, kind: 'revoke', at: Date.now() / 1000 });
      this.save(thread, data);
    }
    return entry;
  }
}
// How a session answers approvals. Plan mode is not one of these: it lives
// on the harness, because it removes tools rather than answering for them.
export type ApprovalMode = 'manual' | 'accept-edits' | 'auto';
export const APPROVAL_MODES: readonly ApprovalMode[] = [
  'manual',
  'accept-edits',
  'auto',
];
// What a person picks: the approval modes plus plan, in cycling order.
export type SessionMode = ApprovalMode | 'plan';
export const SESSION_MODES: readonly SessionMode[] = [
  'manual',
  'accept-edits',
  'plan',
  'auto',
];
export const isSessionMode = (value: unknown): value is SessionMode =>
  SESSION_MODES.includes(value as SessionMode);
// browser_record writes a script file as write_file writes any file
const EDIT_TOOLS = ['write_file', 'edit_file', 'apply_patch', 'browser_record'];
/**
 * The names from the top folder of the checkout that holds `target` down to it. Another
 * checkout of the repository lies outside the workspace, often under a folder such as
 * `~/.circle`, so its own top is found: the nearest folder above with a `.git` entry.
 */
function checkoutNames(target: string): string[] {
  for (let top = dirname(target); ; top = dirname(top)) {
    if (existsSync(join(top, '.git'))) return relative(top, target).split(sep);
    // No checkout above it: only the file's own name says anything.
    if (dirname(top) === top) return [basename(target)];
  }
}
// The browser tools that act on a page. "Allow for this session" covers them on one site,
// the one the action acts on (`site`, which the tools add): another site asks again. A rule
// for every site, from before sites were told apart, still covers them all.
const BROWSER_ACTIONS: Record<string, string> = {
  browser_navigate: 'opens a page in the browser',
  browser_click: 'clicks in the browser',
  browser_click_at: 'clicks in the browser',
  browser_type: 'types in the browser',
  browser_select: 'chooses an option in the browser',
  browser_press: 'presses a key in the browser',
  browser_dialog: 'answers a dialog in the browser',
  browser_tabs: "manages the browser's tabs",
  // Every step of the script, on the site it starts on: it acts on no other
  browser_replay: 'runs a recorded browser script',
};
// The terminal tools that act on a device. "Allow for this session" covers them on one
// device, the `host` the action acts on (the `host:port` the tools add): another device
// asks again. A rule for every terminal covers them all.
const TERMINAL_ACTIONS: Record<string, string> = {
  terminal_connect: 'opens a terminal session on a device',
  terminal_send: 'types to the device',
  terminal_press: 'sends a key to the device',
  terminal_disconnect: 'closes a device session',
};
/** The tool name an approval rule is kept under: `browser` for every browser action. */
export const ruleTool = (tool: string): string =>
  Object.hasOwn(BROWSER_ACTIONS, tool)
    ? 'browser'
    : Object.hasOwn(TERMINAL_ACTIONS, tool)
      ? 'terminal'
      : tool;
/**
 * A write to one of the person's own terminal tabs in the desktop application, as the
 * terminal tools describe it (they add `terminal`, `first_use` and, when the write runs
 * a line, `command`, read from the values the line runs with): the shell runs that line
 * as `execute` would run it, so it is judged by the same rules, and the same rules cover
 * it. A write that runs nothing, such as text without Enter or an arrow key, does not
 * ask once the tab is in use. `uncertain` marks a line read off the screen where Circle
 * could not tell where the prompt ends: it may carry the prompt, so no rule judges or
 * keeps it, and it asks every time, as a first use does.
 */
interface TerminalTabWrite {
  firstUse: boolean;
  command?: string;
  uncertain: boolean;
  exited: boolean;
}
const TERMINAL_TAB_WRITES = new Set(['terminal_send', 'terminal_press']);
function terminalTabWrite(
  tool: string,
  args: Record<string, unknown>,
): TerminalTabWrite | undefined {
  if (
    !TERMINAL_TAB_WRITES.has(tool) ||
    typeof args.terminal !== 'string' ||
    !args.terminal.startsWith('local:')
  )
    return undefined;
  return {
    firstUse: args.first_use === true,
    ...(typeof args.command === 'string' ? { command: args.command } : {}),
    uncertain: args.uncertain === true,
    exited: args.exited === true,
  };
}
/** Where a call's "allow for this session" rule is kept: a tab's lines with commands. */
const ruleToolFor = (tool: string, args: Record<string, unknown>): string =>
  terminalTabWrite(tool, args)?.command !== undefined
    ? 'execute'
    : ruleTool(tool);
/** The tools whose rules can judge a tool's calls: a line typed into a terminal tab is judged by `execute` rules. */
export const judgingRuleTools = (tool: string): string[] =>
  TERMINAL_TAB_WRITES.has(tool)
    ? [ruleTool(tool), 'execute']
    : [ruleTool(tool)];
export class ApprovalPolicy {
  private modes = new Map<string, ApprovalMode>();
  // Tools whose every call a person approves, as an MCP tool its server marks so: no rule covers one, and every mode
  // asks
  private alwaysAsks: (tool: string, args: Record<string, unknown>) => boolean =
    () => false;
  // The server and tool an MCP tool's calls go to, which rules for a server are matched by
  private mcpTools: (tool: string) => McpToolOwner | undefined = () =>
    undefined;
  /**
   * Set by a runtime whose file tools treat another checkout of the workspace's repository
   * as the workspace (the desktop's): a change there is a change in the workspace.
   */
  worktree?: (path: string) => boolean;
  /** Set by a runtime: where its commands may name a certificate or key, as its sandbox has it. */
  keys?: KeyFolder;
  constructor(
    readonly store: ApprovalStore,
    readonly workspace: string,
    readonly credentialFiles = DEFAULT_CREDENTIAL_FILES,
    private readonly resolvePath?: (path: string) => string,
    private allowed: readonly string[] = [],
    // The data folder the person's own rules live in. The store lives under it,
    // so a policy built from a scratch folder reads scratch rules.
    readonly home = dirname(store.root),
  ) {}
  /** The rule files and this conversation's rules, read now, not cached. */
  ruleLayers(thread: string): RuleSource[] {
    return [
      ...ruleSources(this.home, this.workspace),
      sessionSource(this.store.path(thread), this.store.rules(thread)),
    ];
  }
  /**
   * What a rule is matched against for one call: the command's segments, each
   * with its own words, and the patterns the card would offer to keep.
   */
  private ruleMatch(
    tool: string,
    args: Record<string, unknown>,
    found: Review,
  ): { name: string; words: string[]; patterns: string[] } {
    // A rule is kept under the name the card uses: `browser` for every browser
    // action, and `execute` for a line typed into a terminal tab.
    const name = ruleToolFor(tool, args);
    const patterns = [found.pattern, ...found.covered_by].filter(Boolean);
    if (name !== 'execute') return { name, words: [], patterns };
    const tokens = commandTokens(
      stripLeadingCd(String(args.command || ''), this.workspace),
    );
    return {
      name,
      words: tokens ? segments(tokens).map((w) => w.join(' ')) : [],
      patterns,
    };
  }
  /** The rule of this effect that covers the call, and the layer it came from. */
  decide(
    effect: RuleEffect,
    tool: string,
    args: Record<string, unknown>,
    thread: string,
  ): RuleDecision | undefined {
    const found = this.reviewBase(tool, args);
    if (effect === 'allow' && found.verdict === 'DENY') return undefined;
    // A deny is written in a file. The rules a card kept only ever allow, so
    // this conversation is read for an allow alone.
    const sources =
      effect === 'deny'
        ? ruleSources(this.home, this.workspace)
        : this.ruleLayers(thread);
    const match = this.ruleMatch(tool, args, found);
    return decideRule(
      effect,
      match.name,
      match.words,
      match.patterns,
      sources,
      this.mcpTools(match.name),
    );
  }

  // The allow read of needsApproval(): the person's file and this conversation.
  private allowDecision(
    tool: string,
    args: Record<string, unknown>,
    found: Review,
    thread: string,
  ): RuleDecision | undefined {
    const match = this.ruleMatch(tool, args, found);
    return decideRule(
      'allow',
      match.name,
      match.words,
      match.patterns,
      this.ruleLayers(thread),
      this.mcpTools(match.name),
    );
  }

  // The deny read of review(): the files only, no thread, no recursion.
  private denyDecision(
    tool: string,
    args: Record<string, unknown>,
    found: Review,
  ): RuleDecision | undefined {
    const match = this.ruleMatch(tool, args, found);
    return decideRule(
      'deny',
      match.name,
      match.words,
      match.patterns,
      ruleSources(this.home, this.workspace),
      this.mcpTools(match.name),
    );
  }
  // The ask read of review(): the files only, as a deny is. A card never keeps an ask.
  private askDecision(
    tool: string,
    args: Record<string, unknown>,
    found: Review,
  ): RuleDecision | undefined {
    const match = this.ruleMatch(tool, args, found);
    return decideRule(
      'ask',
      match.name,
      match.words,
      match.patterns,
      ruleSources(this.home, this.workspace),
      this.mcpTools(match.name),
    );
  }
  /** Why a rule refuses, in the words the model and the card see. */
  static deniedBy(decision: RuleDecision): string {
    return (
      'refused by ' +
      ruleWhere(decision.layer) +
      ': ' +
      decision.rule.tool +
      ' ' +
      JSON.stringify(decision.rule.pattern) +
      ' is denied'
    );
  }
  get allowedCommands(): readonly string[] {
    return this.allowed;
  }
  /** Which tools always ask a person, as their MCP server or confirmation arguments require; read for every call. */
  declareAlwaysAsk(
    asks: (tool: string, args: Record<string, unknown>) => boolean,
  ): void {
    this.alwaysAsks = asks;
  }
  /** Which server and tool an MCP tool's calls go to, as the MCP manager knows them; read for every call. */
  declareMcpTools(lookup: (tool: string) => McpToolOwner | undefined): void {
    this.mcpTools = lookup;
  }
  setAllowedCommands(patterns: readonly string[]): void {
    this.allowed = patterns;
  }
  // A command the settings' patterns cover runs without asking, in every mode
  // and even when it always asks; a DENY still wins, decided before this.
  // A line for a terminal tab is such a command too, once the tab is in use.
  allowedBySettings(tool: string, args: Record<string, unknown>): boolean {
    const tab = terminalTabWrite(tool, args);
    if (tab)
      return (
        !tab.firstUse &&
        !tab.uncertain &&
        tab.command !== undefined &&
        commandAllowed(tab.command, this.allowed, this.workspace)
      );
    return (
      tool === 'execute' &&
      commandAllowed(String(args.command || ''), this.allowed, this.workspace)
    );
  }
  /**
   * A write to one of the person's terminal tabs that the person always sees: the first in
   * a conversation, and a line Circle could not read for sure. The person allows it in
   * every mode, auto included, and no rule, setting or hook's allow skips it.
   */
  tabAlwaysAsks(tool: string, args: Record<string, unknown>): boolean {
    const tab = terminalTabWrite(tool, args);
    return tab?.firstUse === true || tab?.uncertain === true;
  }
  setMode(thread: string, mode: ApprovalMode): void {
    if (mode === 'manual') this.modes.delete(thread);
    else this.modes.set(thread, mode);
  }
  mode(thread: string): ApprovalMode {
    return this.modes.get(thread) ?? 'manual';
  }
  setYolo(thread: string, enabled: boolean): void {
    this.setMode(thread, enabled ? 'auto' : 'manual');
  }
  yoloEnabled(thread: string): boolean {
    return this.mode(thread) === 'auto';
  }
  review(tool: string, args: Record<string, unknown>): Review {
    const found = this.reviewBase(tool, args);
    // A rule of any layer that denies this call refuses it, before the approval
    // mode, the settings' patterns and any rule that allows it: a deny always
    // wins, and a project can only ever add one.
    if (found.verdict !== 'DENY') {
      const denied = this.denyDecision(tool, args, found);
      if (denied) return review('DENY', ApprovalPolicy.deniedBy(denied));
      // A rule that asks makes the card show every time, in every mode: no allow, setting or hook answers for it
      const asked = this.askDecision(tool, args, found);
      if (asked)
        return {
          ...found,
          verdict: 'ASK_FORCED',
          always: true,
          reason:
            'asked by ' +
            ruleWhere(asked.layer) +
            ': ' +
            asked.rule.tool +
            ' ' +
            JSON.stringify(asked.rule.pattern) +
            ' always asks',
        };
    }
    return found;
  }
  reviewBase(tool: string, args: Record<string, unknown>): Review {
    // Always asks, as Circle's own deletes do: no rule is kept or covers it, a hook's allow
    // does not skip the card, and a run that cannot show one does not run it. The card is
    // headed with the tool's name, so the reason is the same words for every tool.
    if (['knowledge_write', 'memory_write', 'knowledge_share'].includes(tool))
      return review(
        'ASK_FORCED',
        'changes personal knowledge or memory and always needs your confirmation',
      );
    // The person's own /knowledge actions on the sync server, never a model tool.
    if (
      ['knowledge_connect', 'knowledge_mode', 'knowledge_login'].includes(tool)
    )
      return review(
        'ASK_FORCED',
        'changes the knowledge sync connection and always needs your confirmation',
      );
    // A run of many subagents. A rule in a file can allow every workflow (`*`) or a saved one by its name, and a
    // deny refuses as it does for any tool. A yes kept from the card covers a workflow run by its name, for the
    // rest of the conversation; a script written in the call is new each time, so none covers it.
    if (tool === 'workflow') {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      return review(
        'ASK',
        'starts a workflow: a script that runs subagents in the background',
        name
          ? {
              pattern: name,
              scope: `the workflow ${name}`,
              covered_by: ['*'],
            }
          : { covered_by: ['*'] },
      );
    }
    // Its server marks it so, or confirmation arguments claim user approval: every call asks a person, in every mode
    if (this.alwaysAsks(tool, args))
      return review(
        'ASK_FORCED',
        'its MCP server asks that a person approve every call',
        // Rules are matched as for any tool's call, so a deny or an ask still names it
        { always: true, pattern: '*', scope: `every ${tool} call` },
      );
    const tab = terminalTabWrite(tool, args);
    if (tab) {
      if (tab.exited && tab.command === undefined)
        return review('ASK', 'restarts this terminal and types into it');
      if (tab.command === undefined)
        return review('ASK', 'types in your terminal');
      const judged = this.review('execute', { command: tab.command });
      // A line that may carry its prompt: refused if it reads as refused, otherwise shown
      // to the person as it is, with no rule to keep from it
      if (tab.uncertain) {
        if (judged.verdict === 'DENY') return judged;
        return review('ASK_FORCED', 'runs the line on the screen', {
          warn_delete: judged.warn_delete,
        });
      }
      // The first write types into the person's own tab. Listing the tab asks nothing;
      // a read-only line is still that typing, so the card says so instead of "only reads".
      // The execute pattern and prefix stay, and a forced warning (a delete) stays too.
      // An exited shell is started again and then the line is typed; a delete still warns.
      if (tab.exited && judged.verdict === 'ASK')
        return {
          ...judged,
          reason: 'restarts this terminal and types this command into it',
        };
      if (tab.firstUse && judged.verdict === 'ASK')
        return { ...judged, reason: 'types this command into your terminal' };
      return judged;
    }
    if (tool === 'execute') {
      let command = String(args.command || '');
      const found = classifyCommand(
        command,
        this.credentialFiles,
        0,
        process.platform,
        this.keys,
      );
      if (found.verdict === 'DENY') return found;
      // A delete of the root, your home or the workspace asks in every mode, auto included
      const target = criticalRemoval(command, this.workspace);
      if (target !== undefined)
        return review(
          'ASK_FORCED',
          `deletes a critical path: ${JSON.stringify(target)}`,
          { warn_delete: true, always: true },
        );
      if (found.verdict !== 'ASK' || found.pattern === 'read-only')
        return found;
      command = stripLeadingCd(command, this.workspace);
      const prefix = commandPrefix(command);
      const words = prefix.length ? (commandTokens(command) ?? []) : [];
      return {
        ...found,
        pattern: 'sha256:' + createHash('sha256').update(command).digest('hex'),
        scope: 'this exact command',
        prefix,
        covered_by: words.map(
          (_, index) => 'prefix:' + JSON.stringify(words.slice(0, index + 1)),
        ),
      };
    }
    if (tool === 'delete') {
      const path = String(args.file_path || args.path || '');
      if (
        path &&
        criticalPath(
          this.resolvePath ? this.resolvePath(path) : path,
          this.workspace,
        )
      )
        return review(
          'ASK_FORCED',
          `deletes a critical path: ${JSON.stringify(path)}`,
          { warn_delete: true, always: true },
        );
    }
    if (
      tool === 'delete' ||
      (tool === 'apply_patch' &&
        /^\*\*\* Delete File:/m.test(String(args.patchText || '')))
    )
      return review('ASK_FORCED', 'deletes files', { warn_delete: true });
    if (EDIT_TOOLS.includes(tool)) {
      const paths =
        tool === 'apply_patch'
          ? [
              ...String(args.patchText || '').matchAll(
                /^\*\*\* (?:Add File|Update File|Move to):\s*(.+)$/gm,
              ),
            ].map((match) => match[1]!)
          : [String(args.file_path || args.path || '')];
      const root = canonicalPath(this.workspace);
      // What git or Circle will later run or obey: a hook, a filter in the repository's
      // configuration, the project's own settings, rules, hooks and extensions.
      let own = false;
      // What later sessions read from the `.claude` folder: instructions, rules, skills, subagents
      let read = false;
      const inside =
        paths.length > 0 &&
        paths.every((path) => {
          const target = canonicalPath(
            this.resolvePath
              ? this.resolvePath(path)
              : resolve(this.workspace, path),
          );
          const rel = relative(root, target);
          const within =
            !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
          if (within || this.worktree?.(target) === true) {
            const names = within ? rel.split(sep) : checkoutNames(target);
            own ||= names.some((name) =>
              protectedWorkspaceName(name, [], process.platform),
            );
            read ||= sessionFolderName(names, process.platform);
          }
          return Boolean(path) && (within || this.worktree?.(target) === true);
        });
      // Not a change like any other in the workspace: `accept edits` and an answer kept
      // for workspace changes do not cover it, so it asks each time.
      if (inside && own)
        return review('ASK', "changes git's or Circle's own files");
      if (inside && read)
        return review('ASK', 'changes what sessions read from .claude');
      return review(
        'ASK',
        inside
          ? 'changes files in the workspace'
          : 'changes files outside the workspace',
        inside
          ? { pattern: 'workspace', scope: 'file changes inside the workspace' }
          : {},
      );
    }
    if (tool === 'screenshot') {
      // The tool says when the side vision model sees the picture in the model's place
      const viewer =
        args.seen_by === 'side vision model'
          ? 'the side vision model'
          : 'the model';
      return review(
        'ASK',
        typeof args.app === 'string' && args.app.trim()
          ? `shows ${viewer} the window of ${args.app.trim()}`
          : `shows ${viewer} the whole screen`,
        { pattern: '*', scope: 'every screenshot' },
      );
    }
    if (Object.hasOwn(BROWSER_ACTIONS, tool)) {
      const site = typeof args.site === 'string' ? args.site : '';
      // A click on a control that deletes, clears or resets something, or accepting a dialog
      // that says so, asks every time, as a deleting command does: a rule for the site does
      // not cover it, and only auto mode stops asking (the tools add `deletes`)
      if (typeof args.deletes === 'string' && args.deletes)
        return review(
          'ASK_FORCED',
          `${BROWSER_ACTIONS[tool]}, which can delete: ${JSON.stringify(args.deletes)}`,
          { warn_delete: true },
        );
      return review('ASK', BROWSER_ACTIONS[tool]!, {
        pattern: site ? 'site:' + site : '*',
        scope: site ? `browser control on ${site}` : 'browser control',
        covered_by: site ? ['*'] : [],
      });
    }
    if (Object.hasOwn(TERMINAL_ACTIONS, tool)) {
      const host = typeof args.host === 'string' ? args.host : '';
      // A sent line carrying a word that can wipe what a device holds asks every time,
      // as a deleting command does: a rule for the device does not cover it, and only
      // auto mode stops asking (the tools add `deletes`, one word, never the line)
      if (typeof args.deletes === 'string' && args.deletes)
        return review(
          'ASK_FORCED',
          `${TERMINAL_ACTIONS[tool]}, which can destroy what the device holds: ${JSON.stringify(args.deletes)}`,
          { warn_delete: true },
        );
      return review('ASK', TERMINAL_ACTIONS[tool]!, {
        pattern: host ? 'host:' + host : '*',
        scope: host ? `terminal control on ${host}` : 'terminal control',
        covered_by: host ? ['*'] : [],
      });
    }
    // The environment check asks only where it types lines to the terminals it is told to read through, as a line sent to a
    // device does, and the card shows them: it types a view line and nothing else, by the rules the other lines go by
    if (tool === 'env_precheck')
      return review(
        'ASK',
        'types read-only lines to the jump host and device terminals it reads through',
        {
          pattern: '*',
          scope: 'every environment check that reads through a terminal',
        },
      );
    return review('ASK', 'can change state', {
      pattern: '*',
      scope: `every ${tool} call`,
    });
  }
  /**
   * The command a shell call may run without a card in `accept edits`, or nothing when the
   * call asks as before: a command not proved to only read, a word of it that is a path
   * outside the workspace and its other checkouts, a credential file or `.git` reached
   * under another name, a git query in a repository whose own configuration would start
   * another program. A terminal tab's folder is not known, so there only a command that
   * names no file passes.
   */
  readOnlyCommand(
    tool: string,
    args: Record<string, unknown>,
  ): ReadOnlyExecution | undefined {
    const tab = terminalTabWrite(tool, args);
    const command = tool === 'execute' ? args.command : tab?.command;
    if (typeof command !== 'string' || tab?.uncertain || tab?.firstUse) return;
    const execution = readOnlyExecution(
      command,
      process.platform,
      this.credentialFiles,
    );
    if (!execution) return;
    if (tab) return execution.pathFree ? execution : undefined;
    try {
      const root = canonicalPath(this.workspace);
      for (const word of commandTokens(command) ?? []) {
        const target = canonicalPath(resolve(this.workspace, word));
        const rel = relative(root, target);
        const outside =
          isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
        if (outside && !this.worktree?.(target)) return;
        // The words name what the shell opens; a link may name something else.
        if (
          (outside ? [basename(target)] : rel.split(sep)).some((name) =>
            protectedWorkspaceName(
              name,
              this.credentialFiles,
              process.platform,
            ),
          )
        )
          return;
      }
    } catch {
      // A word that cannot be resolved, such as a link to nothing, is not proved.
      return;
    }
    if (execution.git && !gitQueryStartsOnlyGit(this.workspace)) return;
    return execution;
  }
  /** `mode` decides in place of the thread's own: a subagent's permission mode. */
  needsApproval(
    tool: string,
    args: Record<string, unknown>,
    thread: string,
    allowYolo = true,
    mode: ApprovalMode = this.mode(thread),
  ): boolean {
    const found = this.review(tool, args);
    if (found.verdict === 'DENY') return false;
    // An ask rule, a tool that asks a person every time, a critical delete: every mode asks
    if (found.always) return true;
    const tab = terminalTabWrite(tool, args);
    if (tab?.firstUse || tab?.uncertain) return true;
    if (tab && tab.command === undefined) return false;
    if (this.allowedBySettings(tool, args)) return false;
    if (
      [
        'knowledge_write',
        'memory_write',
        'knowledge_share',
        'knowledge_connect',
        'knowledge_mode',
        'knowledge_login',
      ].includes(tool)
    )
      return true;
    if (allowYolo && mode === 'auto') return false;
    if (found.verdict === 'ASK_FORCED') return true;
    // A rule that allows this call answers for it: the person's own file, or what
    // this conversation kept from a card. A project's rule never grants one.
    if (this.allowDecision(tool, args, found, thread)) return false;
    if (
      allowYolo &&
      mode === 'accept-edits' &&
      ((EDIT_TOOLS.includes(tool) && found.pattern === 'workspace') ||
        this.readOnlyCommand(tool, args) !== undefined)
    )
      return false;
    // No rule of any layer covers it: the card asks.
    return true;
  }
  remember(
    thread: string,
    tool: string,
    args: Record<string, unknown>,
    decision: string,
  ): boolean {
    const found = this.review(tool, args);
    const pattern =
      decision === 'prefix' && found.prefix.length
        ? 'prefix:' + JSON.stringify(found.prefix)
        : found.pattern;
    if (['always', 'prefix'].includes(decision)) {
      if (found.verdict !== 'ASK' || !pattern) return false;
      this.store.record(
        thread,
        'always',
        ruleToolFor(tool, args),
        pattern,
        found.scope,
      );
      return true;
    }
    this.store.record(
      thread,
      decision === 'approve' ? 'once' : 'reject',
      tool,
      pattern,
      found.scope,
    );
    return decision === 'approve';
  }
}
export function defaultPolicy(
  workspace: string,
  home = circleHome(),
  credentials = DEFAULT_CREDENTIAL_FILES,
  resolvePath?: (path: string) => string,
  allowedCommands: readonly string[] = [],
): ApprovalPolicy {
  return new ApprovalPolicy(
    new ApprovalStore(join(home, 'approvals')),
    workspace,
    credentials,
    resolvePath,
    allowedCommands,
  );
}

import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * What the operating system holds a member's bot to on the bot host (circle remote-bot).
 *
 * The host runs the bots of every member in one process, as one user of the operating system. Its file tools are held
 * to the member's workspace by Sandbox.confined, a check on the path a tool names. Everything a bot STARTS (a shell
 * command, a script of a skill or a pack, a hook, a language server, the program of an MCP server) names any path it
 * likes in ways no check on words can follow, so the operating system holds it instead: it may read and write the
 * member's own workspace and a scratch folder of his own, read and run what a program needs (the system's programs
 * and libraries, the Node and Circle installation, the skills and pack tools he uses) and nothing else. What is not
 * listed here is refused; no place is named to be forbidden.
 *
 * This is the one place that decides how such a process is started: a process of a member's bot is started only
 * through ProcessConfinement.wrap. Where the system offers no confinement, wrap refuses with ConfinementUnavailable
 * and nothing is started, in any approval mode. The member's own Circle on his own computer has no confinement: its
 * Sandbox has none, and it starts processes as it always did.
 *
 * macOS: sandbox-exec with a profile that starts from "deny default". Linux: bubblewrap, in new mount, process, IPC
 * and host-name namespaces. The network is not confined: a confined process reaches what the host reaches, except
 * that on macOS it cannot connect to a Unix socket of the host's, the host's own control socket among them. What the
 * system's sandbox cannot hold on macOS is the reading of the arguments and the environment that other processes of
 * the same account were started with (sysctl KERN_PROCARGS2); on Linux a confined process sees no other process.
 */

export type ConfinementMechanism = 'sandbox-exec' | 'bubblewrap';

/** What one member's processes may touch. */
export interface ConfinementScope {
  /** The member's workspace: where a process starts, read and written. */
  workspace: string;
  /** A folder of his own for what programs keep besides the workspace (HOME and TMPDIR): read and written. */
  scratch: string;
  /** More folders to read and run programs from: the skills and pack tools he uses. */
  readable?: readonly string[];
  /** More folders to read and write: the data a pack keeps. */
  writable?: readonly string[];
}

/** A process to start, as spawn takes it. */
export interface ProcessSpec {
  file: string;
  args: readonly string[];
  /**
   * The variables to set. The host's own environment is not given to a confined process beyond a few names a program
   * needs; a variable that is only the host's own, passed on unchanged, is dropped.
   */
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /**
   * Files the process is handed as its standard streams, by path. The system's sandbox on macOS decides by path, also
   * for a file that is already open, so the process may write exactly these, and nothing else of their folders.
   */
  streams?: readonly string[];
}

/** What to start in place of a ProcessSpec: the same program, held by the operating system. */
export interface ConfinedProcess {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  streams: string[];
}

/** The system offers no confinement for this process, so it is not started. */
export class ConfinementUnavailable extends Error {
  readonly code = 'confinement_unavailable';
  constructor(readonly reason: string) {
    super(
      'nothing was started: ' +
        reason +
        '. The bot of a member starts nothing that the operating system does not hold to his own folders, in any approval mode.',
    );
    this.name = 'ConfinementUnavailable';
  }
}

export interface ProcessConfinement {
  readonly scope: Readonly<Required<ConfinementScope>>;
  /** Told why each time a process is refused, so that the member can be told too. */
  onRefused?: (reason: string) => void;
  /** Why the system cannot confine here, or undefined when it can. */
  unavailable(): string | undefined;
  /** Throws ConfinementUnavailable, and tells onRefused, when the system cannot confine here: for what is to be prepared before a process is started. */
  assertAvailable(): void;
  /** The process to start in its place: the same program, held by the operating system. Throws ConfinementUnavailable. */
  wrap(spec: ProcessSpec): ConfinedProcess;
  /**
   * The environment of a confined process: what a program needs of the host's own (its language, its time zone, the
   * proxies it reaches the network through), a PATH cut down to the folders it may read, HOME and TMPDIR in the scratch
   * folder, and what the caller sets. A name the caller sets to undefined is removed.
   */
  environment(
    explicit?: Record<string, string | undefined>,
    ambient?: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv;
}

// ---- what the system provides --------------------------------------------------------------------------------------

const MACOS_FOLDERS = [
  // the system's programs, libraries and frameworks
  '/bin',
  '/sbin',
  '/usr/bin',
  '/usr/sbin',
  '/usr/lib',
  '/usr/libexec',
  '/usr/share',
  '/System',
  // what /bin/sh and the shims of /usr/bin (git, python3, make) look for
  '/private/var/select',
  '/Library/Developer/CommandLineTools',
  '/Applications/Xcode.app/Contents/Developer',
  // certificates, and the folder that adds to PATH
  '/private/etc/ssl',
  '/private/etc/paths.d',
  // Homebrew and the like
  ...['/opt/homebrew', '/usr/local'].flatMap((prefix) =>
    [
      'bin',
      'sbin',
      'lib',
      'libexec',
      'opt',
      'Cellar',
      'share',
      'include',
      'Frameworks',
    ].map((name) => prefix + '/' + name),
  ),
];
const MACOS_FILES = [
  '/private/var/db/xcode_select_link',
  '/private/etc/hosts',
  '/private/etc/resolv.conf',
  '/private/var/run/resolv.conf',
  '/private/etc/localtime',
  '/private/etc/shells',
  '/private/etc/paths',
];

const LINUX_FOLDERS = [
  '/usr',
  '/etc/alternatives',
  '/etc/ssl',
  '/etc/ca-certificates',
  '/etc/pki',
  '/etc/terminfo',
  '/etc/ld.so.conf.d',
];
/** On a system that merged /usr these are links into it, on another they are folders of their own. */
const LINUX_TOP = ['/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32'];
const LINUX_FILES = [
  '/etc/hosts',
  '/etc/resolv.conf',
  '/etc/nsswitch.conf',
  '/etc/passwd',
  '/etc/group',
  '/etc/localtime',
  '/etc/ld.so.cache',
  '/etc/ld.so.conf',
  '/etc/os-release',
  '/etc/services',
  '/etc/protocols',
  '/etc/shells',
];

const real = (path: string): string | undefined => {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
};

const within = (root: string, path: string): boolean => {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  );
};

/** Folders that many programs share: what is installed into one of them is not Node's alone. */
const SHARED_PREFIXES = new Set([
  '/',
  '/usr',
  '/usr/local',
  '/opt',
  '/opt/homebrew',
  '/opt/local',
  '/home',
  '/Users',
]);

/**
 * The Node installation: the folder that holds bin/node, or the folder of the program when it stands alone. Where that
 * is a prefix many programs share (/usr/local, /opt/homebrew), only the folder of the program itself.
 */
export function nodeInstallation(execPath = process.execPath): string {
  const folder = dirname(real(execPath) ?? execPath);
  const prefix = basename(folder) === 'bin' ? dirname(folder) : folder;
  return SHARED_PREFIXES.has(prefix) ? folder : prefix;
}

/** The Circle installation: the folder that holds src/ or dist/, and node_modules. */
export function circleInstallation(
  module = fileURLToPath(import.meta.url),
): string {
  const folder = dirname(dirname(module));
  return real(folder) ?? folder;
}

/** What the confinement of one member comes to on this system: real paths of what exists. */
export interface ConfinementPolicy {
  platform: 'darwin' | 'linux';
  workspace: string;
  scratch: string;
  /** TMPDIR: a folder of the scratch folder. */
  tmp: string;
  /** Folders read, and programs run from. */
  read: string[];
  /** Single files read. */
  files: string[];
  /** Folders read and written. */
  write: string[];
  /** The names a link gives a path above, by which a program opens it too: where the system does not decide by the real path. */
  names: Record<string, string[]>;
  /** On Linux: top-level folders that are links into /usr on this system, as [link, target]. */
  links: [string, string][];
}

/** What the system is asked: a test replaces it. */
export interface PolicyInputs {
  platform?: NodeJS.Platform;
  node?: string;
  circle?: string;
  exists?: (path: string) => boolean;
  resolve?: (path: string) => string | undefined;
  link?: (path: string) => string | undefined;
}

/** Works out what a member's processes may touch on this system. */
export function confinementPolicy(
  scope: ConfinementScope,
  inputs: PolicyInputs = {},
): ConfinementPolicy {
  const platform = inputs.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux')
    throw new ConfinementUnavailable(
      'this system (' +
        platform +
        ') offers no confinement for the processes of a bot',
    );
  const exists = inputs.exists ?? existsSync;
  const resolveReal = inputs.resolve ?? real;
  const linkOf =
    inputs.link ??
    ((path: string) => {
      try {
        return lstatSync(path).isSymbolicLink()
          ? readlinkSync(path)
          : undefined;
      } catch {
        return undefined;
      }
    });
  const absolute = (path: string, label: string): string => {
    if (!isAbsolute(path) || path.includes('\0'))
      throw new Error(
        'the ' + label + ' of a confinement must be an absolute path',
      );
    return path;
  };
  const names: Record<string, string[]> = {};
  const found = (paths: readonly string[]): string[] => {
    const reals: string[] = [];
    for (const path of paths) {
      const target = exists(path) ? resolveReal(path) : undefined;
      if (target === undefined) continue;
      reals.push(target);
      const known = (names[target] ??= []);
      if (target !== path && !known.includes(path)) known.push(path);
    }
    return [...new Set(reals)];
  };
  const workspace = absolute(scope.workspace, 'workspace');
  const scratch = absolute(scope.scratch, 'scratch folder');
  const write = found([
    workspace,
    scratch,
    ...(scope.writable ?? []).map((path) => absolute(path, 'writable folder')),
  ]);
  const read = found([
    ...(platform === 'darwin' ? MACOS_FOLDERS : LINUX_FOLDERS),
    inputs.node ?? nodeInstallation(),
    inputs.circle ?? circleInstallation(),
    ...(scope.readable ?? []).map((path) => absolute(path, 'readable folder')),
  ]);
  const links: [string, string][] = [];
  if (platform === 'linux')
    for (const top of LINUX_TOP) {
      const target = linkOf(top);
      if (target !== undefined) links.push([top, target]);
      else read.push(...found([top]));
    }
  return {
    platform,
    workspace: resolveReal(workspace) ?? workspace,
    scratch: resolveReal(scratch) ?? scratch,
    tmp: join(resolveReal(scratch) ?? scratch, 'tmp'),
    read: [...new Set(read)],
    files: found(platform === 'darwin' ? MACOS_FILES : LINUX_FILES),
    write,
    names: Object.fromEntries(
      Object.entries(names).filter(([, aliases]) => aliases.length),
    ),
    links,
  };
}

const readableBy = (policy: ConfinementPolicy, path: string): boolean =>
  [...policy.read, ...policy.write].some((root) => within(root, path));

// ---- macOS: sandbox-exec -------------------------------------------------------------------------------------------

/**
 * The profile of a member's processes, and the -D parameters that carry every path in it: a path is never written into
 * the text of the profile.
 */
export function seatbeltProfile(
  policy: ConfinementPolicy,
  streams: readonly string[] = [],
): { profile: string; parameters: string[] } {
  const parameters: string[] = [];
  const param = (prefix: string, value: string): string => {
    const name = prefix + parameters.length / 2;
    parameters.push('-D', name + '=' + value);
    return '(param "' + name + '")';
  };
  const subpaths = (paths: readonly string[]): string =>
    paths.map((path) => '(subpath ' + param('D', path) + ')').join(' ');
  const folders = [...policy.read, ...policy.write];
  const literals = (prefix: string, paths: readonly string[]): string =>
    paths.map((path) => '(literal ' + param(prefix, path) + ')').join(' ');
  const ancestors = [...folders, ...policy.files, ...streams]
    .map((path) => '(path-ancestors ' + param('A', path) + ')')
    .join(' ');
  const lines = [
    '(version 1)',
    '(deny default)',
    // Apple's own baseline for any process: dyld, libsystem, logging, the system's files
    '(import "system.sb")',
    // ... which lets any process create a file under /cores for its core dump: not a place of a member's
    '(deny file-write-create (subpath "/cores"))',
    '(allow process-fork)',
    '(allow process-exec ' + subpaths(folders) + ')',
    '(allow file-map-executable ' + subpaths(folders) + ')',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target self))',
    '(allow file-read* ' + subpaths(folders) + ')',
    policy.files.length
      ? '(allow file-read* ' + literals('F', policy.files) + ')'
      : '',
    '(allow file-write* ' + subpaths(policy.write) + ')',
    // Path resolution: the folders above the ones it may read are seen through, not listed
    '(allow file-read-metadata ' + ancestors + ')',
    streams.length
      ? '(allow file-read-metadata file-write-data ' +
        literals('S', streams) +
        ')'
      : '',
    // The network is not confined: what the host reaches, a confined process reaches
    '(system-network)',
    '(allow network-outbound (remote ip))',
    '(allow network-inbound (local ip))',
    '(allow network-bind (local ip))',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
  ];
  return { profile: lines.filter(Boolean).join('\n'), parameters };
}

export function seatbeltInvocation(
  policy: ConfinementPolicy,
  spec: ProcessSpec,
  sandboxExec = '/usr/bin/sandbox-exec',
): { file: string; args: string[] } {
  const { profile, parameters } = seatbeltProfile(policy, spec.streams);
  return {
    file: sandboxExec,
    args: [...parameters, '-p', profile, spec.file, ...spec.args],
  };
}

// ---- Linux: bubblewrap ---------------------------------------------------------------------------------------------

export function bubblewrapInvocation(
  policy: ConfinementPolicy,
  spec: ProcessSpec,
  bwrap = '/usr/bin/bwrap',
): { file: string; args: string[] } {
  const args = [
    '--die-with-parent',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
  ];
  for (const [link, target] of policy.links)
    args.push('--symlink', target, link);
  // Each at its real path and at every name a link gives it: a program opens it by the name it was given
  const bind = (flag: string, path: string): void => {
    for (const name of new Set([path, ...(policy.names[path] ?? [])]))
      args.push(flag, path, name);
  };
  for (const path of [...policy.read, ...policy.files]) bind('--ro-bind', path);
  for (const path of policy.write) bind('--bind', path);
  args.push(
    '--chdir',
    spec.cwd ?? policy.workspace,
    '--',
    spec.file,
    ...spec.args,
  );
  return { file: bwrap, args };
}

// ---- whether there is confinement on this system -------------------------------------------------------------------

export type ConfinementStatus =
  | { ok: true; mechanism: ConfinementMechanism; program: string }
  | { ok: false; reason: string };

function findProgram(
  name: string,
  folders: readonly string[],
): string | undefined {
  return [...folders, ...(process.env.PATH ?? '').split(delimiter)]
    .filter((folder) => isAbsolute(folder))
    .map((folder) => join(folder, name))
    .find((path) => {
      try {
        return existsSync(path) && !lstatSync(path).isDirectory();
      } catch {
        return false;
      }
    });
}

function invocation(
  status: Extract<ConfinementStatus, { ok: true }>,
  policy: ConfinementPolicy,
  spec: ProcessSpec,
): { file: string; args: string[] } {
  return status.mechanism === 'sandbox-exec'
    ? seatbeltInvocation(policy, spec, status.program)
    : bubblewrapInvocation(policy, spec, status.program);
}

const firstLine = (text: unknown, error?: Error): string => {
  const said =
    String(text ?? '')
      .split('\n')
      .find((line) => line.trim())
      ?.trim() ?? error?.message;
  return said ? ' (' + said.slice(0, 200) + ')' : '';
};

/**
 * Whether the system confines, shown rather than assumed: a program is run confined, and has to read a file of the
 * workspace and be refused a file beside it. A mechanism that is installed and does not confine is not one.
 */
function probe(): ConfinementStatus {
  let status: Extract<ConfinementStatus, { ok: true }>;
  if (process.platform === 'darwin') {
    const program = findProgram('sandbox-exec', ['/usr/bin']);
    if (!program)
      return { ok: false, reason: 'sandbox-exec is not installed on this Mac' };
    status = { ok: true, mechanism: 'sandbox-exec', program };
  } else if (process.platform === 'linux') {
    const program = findProgram('bwrap', ['/usr/bin', '/usr/local/bin']);
    if (!program)
      return {
        ok: false,
        reason:
          'bubblewrap (bwrap) is not installed on this machine, and it is what confines the processes of a bot on Linux',
      };
    status = { ok: true, mechanism: 'bubblewrap', program };
  } else
    return {
      ok: false,
      reason:
        'this system (' +
        process.platform +
        ') offers no confinement for the processes of a bot',
    };
  let root: string | undefined;
  try {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'circle-confine-')));
    const inside = join(root, 'inside');
    const scratch = join(root, 'scratch');
    mkdirSync(inside);
    mkdirSync(scratch);
    mkdirSync(join(root, 'outside'));
    writeFileSync(join(inside, 'seen'), 'inside');
    writeFileSync(join(root, 'outside', 'refused'), 'outside');
    const policy = confinementPolicy({ workspace: inside, scratch });
    const run = (path: string) => {
      const wrapped = invocation(status, policy, {
        file: '/bin/cat',
        args: [path],
        env: {},
        cwd: inside,
      });
      return spawnSync(wrapped.file, wrapped.args, {
        cwd: inside,
        env: { PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        timeout: 30_000,
      });
    };
    const seen = run(join(inside, 'seen'));
    if (seen.status !== 0 || seen.stdout !== 'inside')
      return {
        ok: false,
        reason:
          status.mechanism === 'sandbox-exec'
            ? 'sandbox-exec cannot start a confined program here' +
              firstLine(seen.stderr, seen.error)
            : 'bubblewrap cannot make a sandbox here; the kernel may not allow unprivileged user namespaces' +
              firstLine(seen.stderr, seen.error),
      };
    const refused = run(join(root, 'outside', 'refused'));
    if (refused.status === 0 || String(refused.stdout).includes('outside'))
      return {
        ok: false,
        reason:
          'the confinement of this system did not refuse a file outside the folders it was given',
      };
    return status;
  } catch (error) {
    return {
      ok: false,
      reason:
        'the confinement of this system could not be tried: ' +
        (error instanceof Error ? error.message : String(error)),
    };
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

let known: ConfinementStatus | undefined;

/** Whether this system confines, found out once for the process and kept. */
export function confinementStatus(): ConfinementStatus {
  return (known ??= probe());
}

/** Forgets what confinementStatus found: for a test that changes what the system offers. */
export function forgetConfinementStatus(): void {
  known = undefined;
}

// ---- the confinement of one member -----------------------------------------------------------------------------------

/** What a program may take of the host's own environment. Everything else, the host's secrets included, stays out. */
const AMBIENT = new Set([
  'LANG',
  'LANGUAGE',
  'TZ',
  'TERM',
  'COLORTERM',
  'NO_COLOR',
  'USER',
  'LOGNAME',
  'SHELL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
]);
/** A proxy with a user name or a password in its address is a credential, not a setting. */
const LOGIN_IN_ADDRESS = /^[a-z][a-z0-9+.-]*:\/\/[^/@]*@/i;

/** The folder of the developer tools xcode-select names (the Command Line Tools unless it names others), on a Mac. */
function developerTools(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const folder =
    real('/var/db/xcode_select_link') ?? '/Library/Developer/CommandLineTools';
  const bin = join(folder, 'usr', 'bin');
  return existsSync(bin) ? bin : undefined;
}

export class MemberConfinement implements ProcessConfinement {
  readonly scope: Readonly<Required<ConfinementScope>>;
  onRefused?: (reason: string) => void;

  constructor(
    scope: ConfinementScope,
    private readonly status: () => ConfinementStatus = confinementStatus,
  ) {
    this.scope = {
      workspace: scope.workspace,
      scratch: scope.scratch,
      readable: scope.readable ?? [],
      writable: scope.writable ?? [],
    };
  }

  unavailable(): string | undefined {
    const status = this.status();
    return status.ok ? undefined : status.reason;
  }

  assertAvailable(): void {
    const status = this.status();
    if (status.ok) return;
    try {
      this.onRefused?.(status.reason);
    } catch {
      // Telling the member is not what stops the process: nothing is started either way
    }
    throw new ConfinementUnavailable(status.reason);
  }

  /** What the system has now: a folder a pack is installed into during the turn is there for the next process. */
  private policy(): ConfinementPolicy {
    mkdirSync(join(this.scope.scratch, 'tmp'), {
      recursive: true,
      mode: 0o700,
    });
    return confinementPolicy(this.scope);
  }

  environment(
    explicit: Record<string, string | undefined> = {},
    ambient: NodeJS.ProcessEnv = process.env,
  ): NodeJS.ProcessEnv {
    const policy = this.policy();
    const taken = (name: string): boolean =>
      AMBIENT.has(name) || name.startsWith('LC_');
    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(ambient))
      if (value !== undefined && taken(name)) env[name] = value;
    for (const [name, value] of Object.entries(explicit)) {
      if (value === undefined) delete env[name];
      // A variable passed on exactly as the host has it is the host's, not the caller's
      else if (!taken(name) && ambient[name] === value) continue;
      else env[name] = value;
    }
    for (const [name, value] of Object.entries(env))
      if (/_proxy$/i.test(name) && LOGIN_IN_ADDRESS.test(value ?? ''))
        delete env[name];
    // Where programs may keep what they write: never the home folder of the host's user
    env.HOME = policy.scratch;
    env.TMPDIR = policy.tmp;
    // What the PATH asks for that it may read, after the Node it was given and, on a Mac, the developer tools that
    // /usr/bin only has shims for (a shim writes a cache the system's sandbox would refuse)
    const wanted = (explicit.PATH ?? ambient.PATH ?? '')
      .split(delimiter)
      .filter((folder) => isAbsolute(folder));
    const folders = [
      ...new Set(
        [
          developerTools(),
          dirname(real(process.execPath) ?? process.execPath),
          ...wanted,
        ]
          .map((folder) => (folder === undefined ? undefined : real(folder)))
          .filter(
            (folder): folder is string =>
              folder !== undefined && readableBy(policy, folder),
          ),
      ),
    ];
    env.PATH = folders.length ? folders.join(delimiter) : '/usr/bin:/bin';
    return env;
  }

  wrap(spec: ProcessSpec): ConfinedProcess {
    this.assertAvailable();
    const status = this.status() as Extract<ConfinementStatus, { ok: true }>;
    const policy = this.policy();
    // A process starts in the member's own folders, wherever the caller meant it to
    const cwd =
      spec.cwd !== undefined && readableBy(policy, real(spec.cwd) ?? spec.cwd)
        ? spec.cwd
        : policy.workspace;
    const streams = (spec.streams ?? []).map((path) => {
      const folder = real(dirname(path));
      return folder ? join(folder, basename(path)) : path;
    });
    const wrapped = invocation(status, policy, {
      ...spec,
      cwd: real(cwd) ?? cwd,
      streams,
    });
    return {
      file: wrapped.file,
      args: wrapped.args,
      env: this.environment(spec.env),
      cwd,
      streams,
    };
  }
}

/** The program and arguments Node's spawn runs for a command line with shell: true, on a system that is not Windows. */
export function shellProgram(command: string): {
  file: string;
  args: string[];
} {
  return { file: '/bin/sh', args: ['-c', command] };
}

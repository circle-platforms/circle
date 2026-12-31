import { constants as bufferConstants } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import {
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path';
import {
  AUTO_MEMORY_FOLDER,
  canonicalPath,
  expandUser,
  normalizeWorkspace,
} from './paths.js';
import {
  classifyCommand,
  DEFAULT_CREDENTIAL_FILES,
  wildcard,
} from './approvals.js';
import type { KeyFolder } from './key_folder.js';
import { decodeOutput } from './output_encoding.js';
import { PLAN_FOLDER } from './plan_file.js';
import { protectedWorkspaceName } from './file_patterns.js';
import { shellProgram, type ProcessConfinement } from './confinement.js';
import { givePrivately, privateCommand } from './private_arguments.js';
import { taskkillTree } from './process_group.js';
import {
  COMMAND_NOT_RUN,
  folderProblem,
  requireFolder,
  WorkspaceFolderError,
} from './workspace_folder.js';
/** The folder of a project's workflow runs in its data folder, which the model names `/workflow_runs/…`. */
export const WORKFLOW_RUNS_FOLDER = 'workflow_runs';
/** The folders of Circle's own data that a file tool finds by their name alone, as `/large_tool_results/…`. */
const NAMED_FOLDERS = [
  'conversation_history',
  'large_tool_results',
  'background_jobs',
  PLAN_FOLDER,
  WORKFLOW_RUNS_FOLDER,
];
export const isNamedFolder = (name: string | undefined): boolean =>
  NAMED_FOLDERS.includes(name ?? '');
/**
 * A path the operating system already anchors. On POSIX every leading `/` is absolute,
 * including `/workspace`, `/srv`, `/data` and `/code`. On Windows a drive (`C:\`, `C:/`),
 * a UNC share (`\\server\share`) and a root (`\foo`) are absolute. `~` is the home folder.
 */
export function isHostAbsolutePath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (path.startsWith('~')) return true;
  return (platform === 'win32' ? win32 : posix).isAbsolute(path);
}
/**
 * Whether a name looks like it holds a secret: one of its words is KEY, TOKEN, SECRET, PASS,
 * PASSWORD, PASSPHRASE, CREDENTIAL, COOKIE, PRIVATE or the like, or ends in PASS, TOKEN,
 * SECRET or APIKEY. `OPENAI_API_KEY`, `X-Auth-Token` and `DBPASSWORD` do; `REGION` does not.
 */
export function secretLookingName(name: string): boolean {
  return name
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .some(
      (part) =>
        /^(KEYS?|TOKENS?|SECRETS?|PASS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|COOKIES?|PRIVATE)$/.test(
          part,
        ) || /(PASS|PASSWORD|PASSWD|TOKEN|SECRET|APIKEY)$/.test(part),
    );
}
function nonZeroHex(bytes: number): string {
  for (;;) {
    const value = randomBytes(bytes).toString('hex');
    if (/[^0]/.test(value)) return value;
  }
}
/** A fresh 32-hex W3C trace id (never all zeros). */
export function newTraceId(): string {
  return nonZeroHex(16);
}
/** A W3C `traceparent` header sharing `traceId` (or a new trace id) with a fresh 16-hex span id. */
export function formatTraceparent(traceId = newTraceId()): string {
  return `00-${traceId}-${nonZeroHex(8)}-01`;
}
/** Printable ASCII attribution id accepted by Hub trace headers (1..200 chars). */
const ATTRIBUTION_ID = /^[\x21-\x7e]{1,200}$/;
export function validAttributionId(value?: string): string | undefined {
  return typeof value === 'string' && ATTRIBUTION_ID.test(value)
    ? value
    : undefined;
}
/** Who a call runs for: the conversation's session, in a subagent its own session (#551), and any workflow trace/step. */
export interface CallIdentity {
  sessionId: string;
  agentId?: string;
  traceId?: string;
  workflowExecutionId?: string;
  stepId?: string;
}
/**
 * What a process started for a call is told of it: `CIRCLE_SESSION_ID`, `CIRCLE_AGENT_ID` in a subagent,
 * `CIRCLE_WORKFLOW_EXECUTION_ID` / `CIRCLE_STEP_ID` during a workflow step, and `TRACEPARENT` during a traced
 * workflow run. Unset values remove any inherited ones.
 */
export function identityEnvironment(
  identity?: CallIdentity,
): Record<string, string | undefined> {
  return {
    CIRCLE_SESSION_ID: identity?.sessionId,
    CIRCLE_AGENT_ID: identity?.agentId,
    CIRCLE_WORKFLOW_EXECUTION_ID: validAttributionId(
      identity?.workflowExecutionId,
    ),
    CIRCLE_STEP_ID: validAttributionId(identity?.stepId),
    ...(identity?.traceId
      ? { TRACEPARENT: formatTraceparent(identity.traceId) }
      : {}),
  };
}
export function shellEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(
      ([name, value]) => value !== undefined && !secretLookingName(name),
    ),
  );
}
function resolvedTarget(path: string): string {
  return canonicalPath(path);
}
/** Whether `path` is `root` or inside it, both already resolved. */
function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
  );
}
export class Sandbox {
  readonly workspace: string;
  /**
   * Set by a host that runs the bots of several members side by side (circle remote-bot): a path that is neither in the
   * workspace nor in Circle's own output folders is refused where every path is resolved, whatever tool names it and
   * whatever the approval mode says. It covers the file tools; what a bot starts is held by `confinement`.
   */
  confined = false;
  /**
   * Set by the same host: every process started for a call (a shell command, a script, a hook, a language server)
   * goes through it, so that the operating system holds it to this member's own folders. Where the system offers none,
   * no process is started. Unset, as in a member's own Circle, a process starts as it always did.
   */
  confinement?: ProcessConfinement;
  constructor(
    workspace: string,
    readonly offloadRoot?: string,
    readonly credentialFiles = DEFAULT_CREDENTIAL_FILES,
  ) {
    try {
      this.workspace = canonicalPath(workspace);
    } catch {
      // The folder lies under what is a file now, or is closed: a conversation there still
      // opens, under the folder's own name, and every path in it is refused as it is used
      this.workspace = normalizeWorkspace(workspace);
    }
  }
  resolvePath(raw: string): string {
    if (raw.replace(/\\/g, '/').split('/').includes('..')) {
      // The same place, named without `..`: what the model can give instead. Whether that
      // place may be read is decided where every absolute path is.
      const absolute = isHostAbsolutePath(raw)
        ? resolve(expandUser(raw))
        : resolve(this.workspace, raw);
      throw new Error(
        `Path traversal not allowed: give the absolute path ${absolute} instead of one with '..'`,
      );
    }
    let full: string;
    const virtual = raw.replace(/^\/+/, '').replace(/\\/g, '/');
    const top = virtual.split('/')[0];
    if (this.memoryRoot && top === AUTO_MEMORY_FOLDER)
      full = resolve(
        this.memoryRoot,
        virtual.slice(top.length).replace(/^\/+/, ''),
      );
    else if (this.offloadRoot && isNamedFolder(top))
      full = resolve(this.offloadRoot, virtual);
    else
      full = isHostAbsolutePath(raw)
        ? resolve(expandUser(raw))
        : resolve(this.workspace, virtual);
    let target: string;
    try {
      target = resolvedTarget(full);
    } catch (error) {
      // A file cannot be looked for under a workspace that is a file now, or closed
      if (within(this.workspace, full)) requireFolder(this.workspace);
      throw error;
    }
    if (
      this.confined &&
      !within(this.workspace, target) &&
      !(this.offloadRoot && within(resolvedTarget(this.offloadRoot), target)) &&
      !this.isMemoryFolder(target)
    )
      throw new Error(
        `Denied: ${raw} is outside the workspace, and this bot works only in its own member's workspace`,
      );
    return target;
  }
  /**
   * Refuses to read or search a path of a workspace that is gone. Without this a search there
   * finds nothing, and the model concludes that the code does not exist.
   */
  checkFolder(path: string): void {
    if (within(this.workspace, path)) requireFolder(this.workspace);
  }
  /**
   * Whether a path to write lies in a workspace folder that has to be made again for it. Throws
   * when that cannot be done: a file has the folder's name, or the folder is closed. Windows says
   * of a path under a file only that it is missing, so resolving the path does not tell.
   */
  makesFolder(path: string): boolean {
    if (!within(this.workspace, path)) return false;
    const problem = folderProblem(this.workspace);
    if (problem && problem !== 'missing')
      throw new WorkspaceFolderError(this.workspace, problem);
    return problem === 'missing';
  }
  /**
   * Set by a runtime that keeps a memory for the model between sessions (auto_memory.ts): the
   * folder the model names `/auto_memory/…`. Unset, that name is a folder of the workspace like
   * any other.
   */
  memoryRoot?: string;
  /**
   * The memory folders of the subagents running with one (agent_memory.ts), by the subagent's
   * own session: the folder as named, and where it led when the subagent started. A folder is a
   * memory for its own subagent alone, and only while it leads where it led then: a folder
   * that became a link since is not one.
   */
  private agentMemories = new Map<string, { dir: string; real: string }>();
  /** Records a subagent's memory folder, and where it leads now, for the time the subagent runs. */
  setAgentMemory(sessionId: string, dir: string, real: string): void {
    this.agentMemories.set(sessionId, { dir, real });
  }
  /** The subagent has ended: its folder is a folder like any other again. */
  dropAgentMemory(sessionId: string): void {
    this.agentMemories.delete(sessionId);
  }
  /**
   * Whether a resolved path is a folder, itself as written, or in it. A folder or a path that
   * cannot be resolved (a link to a volume that is not there, a name under a file) holds
   * nothing: no tool call fails for it.
   */
  private inFolder(root: string, path: string): boolean {
    try {
      return within(resolvedTarget(resolve(root)), resolvedTarget(path));
    } catch {
      return false;
    }
  }
  /** Whether a resolved path is the folder of the model's own memory or in it. */
  isMemoryFolder(path: string): boolean {
    return (
      this.memoryRoot !== undefined && this.inFolder(this.memoryRoot, path)
    );
  }
  /**
   * Whether a resolved path is in the memory folder of the subagent with this session, while the
   * folder leads where it led when the subagent started.
   */
  private inAgentMemory(sessionId: string | undefined, path: string): boolean {
    const kept =
      sessionId === undefined ? undefined : this.agentMemories.get(sessionId);
    if (!kept) return false;
    try {
      return (
        resolvedTarget(resolve(kept.dir)) === kept.real &&
        within(kept.real, resolvedTarget(path))
      );
    } catch {
      return false;
    }
  }
  /**
   * Whether a resolved path is a memory folder for the caller with this session, or in one: the
   * model's own, or the caller's own as a subagent.
   */
  isMemoryFolderFor(sessionId: string | undefined, path: string): boolean {
    return this.isMemoryFolder(path) || this.inAgentMemory(sessionId, path);
  }
  /**
   * Whether a resolved path names a markdown file. On Windows a name with a colon is a stream
   * of another file (`run.ps1:x.md`), not a markdown file.
   */
  private markdownName(path: string): boolean {
    return (
      /\.md$/i.test(path) &&
      !(process.platform === 'win32' && win32.basename(path).includes(':'))
    );
  }
  /**
   * Whether a resolved path is a memory the model writes as its own: a markdown file in that
   * folder. A link there that leads elsewhere is not in the folder, and is written like any
   * other file.
   */
  isOwnMemory(path: string): boolean {
    return this.markdownName(path) && this.isMemoryFolder(path);
  }
  /** Whether a resolved path is a markdown file in the memory folder of the subagent with this session. */
  isAgentMemoryFor(sessionId: string | undefined, path: string): boolean {
    return this.markdownName(path) && this.inAgentMemory(sessionId, path);
  }
  /**
   * Whether a resolved path is a memory as the file tools write one for the caller with this
   * session: the model's own, or the caller's own as a subagent. Another subagent's memory is a
   * file like any other to it.
   */
  isMemoryFileFor(sessionId: string | undefined, path: string): boolean {
    return this.isOwnMemory(path) || this.isAgentMemoryFor(sessionId, path);
  }
  /** Whether a resolved path is `MEMORY.md` at the top of a folder, by case where the system's files have one. */
  private indexOf(root: string, path: string): boolean {
    let rel: string;
    try {
      rel = relative(resolvedTarget(resolve(root)), resolvedTarget(path));
    } catch {
      return false;
    }
    return process.platform === 'win32' || process.platform === 'darwin'
      ? rel.toLowerCase() === 'memory.md'
      : rel === 'MEMORY.md';
  }
  /** Whether a resolved path is the index of the model's own memory. */
  isMemoryIndex(path: string): boolean {
    return this.memoryRoot !== undefined && this.indexOf(this.memoryRoot, path);
  }
  /** Whether a resolved path is the index of a memory for the caller with this session. */
  isMemoryIndexFor(sessionId: string | undefined, path: string): boolean {
    if (this.isMemoryIndex(path)) return true;
    const kept =
      sessionId === undefined ? undefined : this.agentMemories.get(sessionId);
    return (
      kept !== undefined &&
      this.inAgentMemory(sessionId, path) &&
      this.indexOf(kept.real, path)
    );
  }
  /**
   * Set by a runtime whose file tools keep to the workspace (the desktop's): the other
   * checkouts of the workspace's repository (src/worktrees.ts), which its file tools treat
   * as the workspace itself. Unset, there are none.
   */
  worktrees?: () => string[];
  /**
   * Set by a runtime: this conversation's plan, the one file of the plan folder it may
   * write, as the model names it and where it is kept. Unset, any file there may be.
   */
  ownPlan?: () => { file: string; path: string };
  /**
   * Set by a runtime: the folders of the skills it has. The model is told the folder of each
   * skill it loads, and the files beside a SKILL.md are part of the skill. Unset, there are none.
   */
  skillFolders?: () => string[];
  /** Set by a runtime: the folder of this run for what commands and file tools put down for a while. */
  scratchFolder?: string;
  /** Set by a runtime: where its commands may name a certificate or key. Unset, nowhere. */
  keys?: KeyFolder;
  private worktreeCache?: { roots: string[]; at: number };
  /**
   * The checkout of this repository, other than the workspace, that a resolved path is in.
   * The list is read again when it is two seconds old, or a quarter second old on a miss,
   * so a worktree a command just made is found on the next call.
   */
  worktreeRoot(path: string): string | undefined {
    if (!this.worktrees) return undefined;
    const find = (roots: string[]) =>
      roots.find((root) => {
        const rel = relative(root, path);
        return (
          rel === '' ||
          (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
        );
      });
    const age = this.worktreeCache
      ? Date.now() - this.worktreeCache.at
      : Infinity;
    if (age > 2000) this.worktreeCache = undefined;
    let found = this.worktreeCache && find(this.worktreeCache.roots);
    if (!found && age > 250) {
      this.worktreeCache = { roots: this.worktrees(), at: Date.now() };
      found = find(this.worktreeCache.roots);
    }
    return found;
  }
  isInside(raw: string): boolean {
    const rel = relative(this.workspace, this.resolvePath(raw));
    return (
      rel !== '..' && !rel.startsWith('..' + sep) && !/^[A-Za-z]:/.test(rel)
    );
  }
  /** Whether a path is refused by name alone, without throwing: a search needs to count
   * the files it leaves out, not stop on the first one. */
  isCredentialPath(path: string): boolean {
    const name = path.replace(/\\/g, '/').split('/').at(-1)!;
    return this.credentialFiles.some((pattern) => wildcard(pattern, name));
  }
  checkCredentialPath(path: string): void {
    const name = path.replace(/\\/g, '/').split('/').at(-1)!;
    if (this.isCredentialPath(path))
      throw new Error(
        `Denied by approval policy: '${name}' is a credential file`,
      );
  }
  /** Whether a resolved path is in Circle's own output folder: offloaded history,
   * large tool results and job output. */
  isOffloadOutput(path: string): boolean {
    if (!this.offloadRoot) return false;
    const rel = relative(
      resolvedTarget(resolve(this.offloadRoot)),
      resolvedTarget(path),
    );
    return (
      rel === '' ||
      (rel !== '..' && !rel.startsWith('..' + sep) && !/^[A-Za-z]:/.test(rel))
    );
  }
  /**
   * Whether a resolved path is in the folder of a skill this runtime has, outside the workspace:
   * a skill of the workspace is read as its other files are. A link is followed first, so one
   * that leads out of the folder is not in it, and a name that a workspace refuses (`.git`, a
   * credential file) is refused here too. For reading alone.
   */
  isSkillFile(path: string): boolean {
    if (!this.skillFolders || this.confined || this.isInside(path))
      return false;
    const target = resolvedTarget(path);
    return this.skillFolders().some((folder) => {
      let root: string;
      try {
        root = resolvedTarget(folder);
      } catch {
        return false;
      }
      return (
        within(root, target) &&
        !relative(root, target)
          .split(sep)
          .some((name) =>
            protectedWorkspaceName(
              name,
              this.credentialFiles,
              process.platform,
            ),
          )
      );
    });
  }
  /** Whether a resolved path is in this run's scratch folder: Circle's own, and no other run's. */
  isScratchFile(path: string): boolean {
    if (!this.scratchFolder) return false;
    const root = resolvedTarget(this.scratchFolder);
    const target = resolvedTarget(path);
    return target !== root && within(root, target);
  }
  /** Whether a resolved path is in the folder of plan mode's plans, one per conversation. */
  isPlanFile(path: string): boolean {
    if (!this.offloadRoot) return false;
    const rel = relative(
      resolvedTarget(resolve(this.offloadRoot, PLAN_FOLDER)),
      resolvedTarget(path),
    );
    return (
      rel !== '' &&
      rel !== '..' &&
      !rel.startsWith('..' + sep) &&
      !/^[A-Za-z]:/.test(rel)
    );
  }
  /** Whether a resolved path is in the folder of command and job output. */
  isJobOutput(path: string): boolean {
    if (!this.offloadRoot) return false;
    const rel = relative(
      resolvedTarget(resolve(this.offloadRoot, 'background_jobs')),
      resolvedTarget(path),
    );
    return (
      rel === '' ||
      (rel !== '..' && !rel.startsWith('..' + sep) && !/^[A-Za-z]:/.test(rel))
    );
  }
  checkMutablePath(path: string): void {
    this.checkCredentialPath(path);
    if (this.isJobOutput(path))
      throw new Error('Background job output is read-only');
    // The plan folder keeps one plan for each conversation, out of the person's sight: a
    // document written there could not be opened, reviewed or committed
    const own = this.ownPlan?.();
    if (
      own &&
      this.isPlanFile(path) &&
      resolvedTarget(path) !== resolvedTarget(own.path)
    )
      throw new Error(
        `/${PLAN_FOLDER}/ holds only this conversation's plan, ${own.file}. Write other documents into the workspace, where the person can open, review and commit them.`,
      );
  }
  /** Refuses a command that no approval lets run, such as one that names a credential file. */
  checkCommand(command: string): void {
    const found = classifyCommand(
      command,
      this.credentialFiles,
      0,
      process.platform,
      this.keys,
    );
    if (found.verdict === 'DENY')
      throw new Error(found.message || found.reason);
  }
  async execute(
    command: string,
    signal: AbortSignal,
    timeout = 120000,
    identity?: CallIdentity,
    /** A secret's value went into the command: no other process gets to read it. */
    secret = false,
  ): Promise<{ output: string; exit_code: number; timed_out: boolean }> {
    this.checkCommand(command);
    signal.throwIfAborted();
    requireFolder(this.workspace, COMMAND_NOT_RUN);
    const hidden =
      secret && process.platform !== 'win32'
        ? privateCommand(command)
        : undefined;
    const confined = this.confinement?.wrap({
      ...shellProgram(command),
      ...(hidden ? { args: hidden.args } : {}),
      env: identityEnvironment(identity),
      cwd: this.workspace,
    });
    return new Promise((resolveResult, reject) => {
      const stdio: ('ignore' | 'pipe')[] = [
        'ignore',
        'pipe',
        'pipe',
        ...(hidden ? (['pipe'] as const) : []),
      ];
      const own = {
        cwd: this.workspace,
        env: { ...shellEnvironment(), ...identityEnvironment(identity) },
        detached: process.platform !== 'win32',
        stdio,
      };
      const child = confined
        ? spawn(confined.file, confined.args, {
            cwd: confined.cwd,
            env: confined.env,
            detached: true,
            stdio,
          })
        : hidden
          ? spawn(shellProgram(command).file, hidden.args, own)
          : spawn(command, { ...own, shell: true });
      givePrivately(child, hidden?.input);
      // Bytes, decoded once at the end, so no character is split between two reads.
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let stopping = false;
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      let escalation: NodeJS.Timeout | undefined;
      let windowsKill: Promise<void> | undefined;
      const collect = (chunk: Buffer): void => {
        chunks.push(chunk);
        totalBytes += chunk.length;
      };
      child.stdout!.on('data', collect);
      child.stderr!.on('data', collect);
      const kill = (force: boolean): void => {
        if (!child.pid) return;
        // Nothing once the command has ended: its PID may be another program's by then
        if (process.platform === 'win32') windowsKill ??= taskkillTree(child);
        else
          try {
            process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
          } catch {
            /* Group already gone. */
          }
      };
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        kill(false);
        escalation = setTimeout(() => kill(true), 500);
      };
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        if (escalation) clearTimeout(escalation);
        signal.removeEventListener('abort', stop);
      };
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeout);
      child.once('error', (error) => {
        cleanup();
        reject(error);
      });
      child.once('close', async (code) => {
        try {
          if (stopping) kill(true);
          await windowsKill;
          cleanup();
          const writeAllSync = (fd: number, buf: Buffer): void => {
            let offset = 0;
            while (offset < buf.length) {
              const written = writeSync(fd, buf, offset, buf.length - offset);
              if (written <= 0)
                throw new Error('short write while spilling command output');
              offset += written;
            }
          };
          const spillToDisk = (): string => {
            const folder = join(this.offloadRoot!, 'large_tool_results');
            mkdirSync(folder, { recursive: true, mode: 0o700 });
            const hash = createHash('sha256')
              .update(randomBytes(16))
              .digest('hex')
              .slice(0, 24);
            const name = `${hash}.txt`;
            const target = join(folder, name);
            const fd = openSync(target, 'w', 0o600);
            try {
              for (const chunk of chunks) writeAllSync(fd, chunk);
            } finally {
              closeSync(fd);
            }
            return `[command output (${totalBytes} bytes) exceeded the V8 string/buffer limit; full raw output saved to /large_tool_results/${name}. Use read_file with offset/limit or grep to inspect it.]`;
          };
          let output: string;
          if (totalBytes > bufferConstants.MAX_STRING_LENGTH) {
            // V8 imposes an external maximum string length (~512 MiB ASCII).
            // Spill raw chunks directly without doubling memory via Buffer.concat.
            if (!this.offloadRoot)
              throw new RangeError(
                `command output (${totalBytes} bytes) exceeds V8 MAX_STRING_LENGTH (${bufferConstants.MAX_STRING_LENGTH})`,
              );
            output = spillToDisk();
          } else {
            try {
              output = decodeOutput(Buffer.concat(chunks), { cutStart: false });
            } catch (decodeError) {
              const isV8Limit =
                decodeError instanceof RangeError ||
                (decodeError as NodeJS.ErrnoException)?.code ===
                  'ERR_STRING_TOO_LONG';
              if (!isV8Limit || !this.offloadRoot) throw decodeError;
              output = spillToDisk();
            }
          }
          resolveResult({
            output: signal.aborted
              ? output +
                '\nStopped: the user pressed esc, so the command was ended before it finished.'
              : timedOut
                ? output + '\nCommand timed out.'
                : output,
            exit_code: code ?? 130,
            timed_out: timedOut,
          });
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
    });
  }
}

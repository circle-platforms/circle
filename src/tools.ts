import { knowledgeTools } from './knowledge/tools.js';
import type { KnowledgeService } from './knowledge/service.js';
import { webFetch, webSearch } from './websearch.js';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { indexNotice, memoryFileText } from './auto_memory.js';
import { tmpdir } from 'node:os';
import { glob } from 'glob';
import type { Tool, ToolContext } from './types.js';
import { Sandbox, identityEnvironment } from './sandbox.js';
import { folderMadeAgainText } from './workspace_folder.js';
import { loadToolPrompt } from './system_prompt.js';
import { applyPatch, patchFilePaths, patchSummary } from './apply_patch.js';
import { QUESTION_SCHEMA } from './questions.js';
import {
  JobRegistry,
  LONG_SLEEP_SECONDS,
  commandAnswer,
  jobLine,
  jobNotice,
  leadingSleep,
} from './jobs.js';
import { envFlag } from './model_guard.js';
import {
  DEFAULT_LINES,
  MAX_LINE_CHARS,
  readTextWindow,
  readTextContentWindow,
  readTextPieces,
} from './file_read.js';
import { FileMutationTools, type FileMutations } from './file_mutations.js';
import { authorizeFileRead, authorizeSearch } from './file_access.js';
import { oldStringMissing } from './edit_miss.js';
import { mediaType, readMedia } from './media.js';
import {
  LocalSkillsError,
  type PackSync,
  installPack,
  listInstalled,
  resolveServer,
  SKILL_DATA_FOLDER,
  SKILLS_ROOT,
} from './local_skills.js';
import { runScript } from './script_runs.js';
import { redact } from './redact.js';
import { secretsNamedIn } from './secrets.js';
import { discoverServer } from './server_resolution.js';
import { tlsAwareFetch } from './tls_trust.js';
import type { CircleSettings } from './settings.js';
import { GREP_SCHEMA, grepSearch } from './grep_tool.js';
import { takeScreenshot, type ScreenshotOptions } from './screenshot.js';
export interface Todo {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}
export interface ToolHooks {
  knowledge?: KnowledgeService;
  knowledgeShare?: Parameters<typeof knowledgeTools>[1];
  fileMutations?: FileMutations;
  /**
   * Whether a path is the index of the model's own memory as this session's prompt has it,
   * whole: the model may then change it without reading it with read_file first.
   */
  memoryIndexRead?: (path: string, sessionId: string) => boolean;
  /**
   * The files each conversation has read, by its session, kept by the caller: a file a summary
   * gave back counts as read, as one read with read_file does.
   */
  readFiles?: Map<string, Set<string>>;
  /**
   * The window's file backend as the caller keeps it, in place of one made here from
   * `fileMutations`: what it reads for the caller counts as read for these tools.
   */
  mutationTools?: FileMutationTools;
  captures?: <T>(
    paths: string[],
    signal: AbortSignal,
    write: () => T | Promise<T>,
  ) => Promise<T>;
  jobs?: JobRegistry;
  sendToJob?: (
    context: ToolContext,
    jobId: string,
    message: string,
  ) => string | Promise<string>;
  jobOwner?: (
    context: Pick<ToolContext, 'sessionId'>,
  ) => import('./jobs.js').JobOwner;
  displayCommand?: (rawCommand: string, context: ToolContext) => string;
  todos?: (todos: Todo[]) => void;
  question?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<string>;
  plan?: (enabled: boolean, context: ToolContext) => Promise<string>;
  goal?: (args: Record<string, unknown>) => string;
  task?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<string>;
  workflow?: (
    args: Record<string, unknown>,
    context: ToolContext,
  ) => Promise<import('./types.js').PreparedRun>;
  skill?: (
    name: string,
    signal?: AbortSignal,
    reference?: string,
    context?: ToolContext,
  ) => Promise<string>;
  compact?: (hint: string, context: ToolContext) => Promise<string>;
  localSkills?: {
    home: string;
    onPackSync?: (item: PackSync) => Promise<void>;
    settings: () => CircleSettings;
    secrets: () => Record<string, string>;
    variables: () => Record<string, string>;
    root?: string;
    nodeExecutable?: string;
    typed?: (
      pack: string,
      script: string,
      sessionId?: string,
    ) => string | undefined;
  };
  screenshot?: Omit<ScreenshotOptions, 'app' | 'target'>;
  vision?: (
    paths: string[],
    question: string,
    context: ToolContext,
  ) => Promise<{ model: string; text: string }>;
}
/** How many paths one `glob` answer lists. */
const GLOB_LIMIT = 5000;
/** What `glob` answers. That paths were left out stands before them: of a long answer the model is given the start. */
export function pathList(paths: string[], limit = GLOB_LIMIT): string {
  const shown = paths.slice(0, limit).join('\n');
  return paths.length > limit
    ? `Note: the first ${limit} of ${paths.length} paths. Narrow the pattern or the path to see the rest.\n\n${shown}`
    : shown;
}
const string = (args: Record<string, unknown>, ...keys: string[]): string => {
  for (const key of keys)
    if (typeof args[key] === 'string') return args[key] as string;
  throw new Error(`missing string parameter: ${keys.join(' / ')}`);
};
const schema = (
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const text = (description: string) => ({ type: 'string', description });
const integer = (description: string, minimum = 1) => ({
  type: 'integer',
  minimum,
  description,
});
const answerCommand = (
  context: ToolContext,
  output: string,
  exitCode: number | null | undefined,
  timedOut = false,
): string => {
  context.onCommandResult?.({ code: exitCode ?? null, output });
  return commandAnswer(output, exitCode, timedOut);
};
export function buildTools(sandbox: Sandbox, hooks: ToolHooks = {}): Tool[] {
  const readBySession = hooks.readFiles ?? new Map<string, Set<string>>();
  const sessionRead = (context: ToolContext): Set<string> => {
    const key = context.sessionId ?? '';
    let seen = readBySession.get(key);
    if (!seen) {
      seen = new Set();
      readBySession.set(key, seen);
    }
    return seen;
  };
  const mutations =
    hooks.mutationTools ??
    (hooks.fileMutations
      ? new FileMutationTools(sandbox, hooks.fileMutations)
      : undefined);
  const captures = hooks.captures;
  // Circle's own plan file, this run's scratch folder and a memory, the model's own or a
  // subagent's, are working notes, not the person's files: /rewind leaves them.
  const worthRecording = (path: string, context: ToolContext): boolean =>
    captures !== undefined &&
    !sandbox.isPlanFile(path) &&
    !sandbox.isScratchFile(path) &&
    !sandbox.isMemoryFileFor(context.sessionId, path);
  const tools: Tool[] = hooks.knowledge
    ? knowledgeTools(hooks.knowledge, hooks.knowledgeShare)
    : [];
  // Plan mode's plan and this run's scratch folder are Circle's own in the data folder, as the
  // offloaded output read_file reads is: they are written directly, and the workspace's file
  // backend, which knows only granted files, has no part in it.
  const writesOwnFile = (
    tool: string,
    args: Record<string, unknown>,
    context: ToolContext,
  ): boolean => {
    try {
      const paths =
        tool === 'apply_patch'
          ? patchFilePaths(string(args, 'patchText'), sandbox)
          : [sandbox.resolvePath(string(args, 'file_path', 'path'))];
      return (
        paths.length > 0 &&
        paths.every(
          (path) =>
            sandbox.isPlanFile(path) ||
            sandbox.isScratchFile(path) ||
            // A memory is written whole or edited: a patch to one is refused
            (tool !== 'apply_patch' &&
              sandbox.isMemoryFileFor(context.sessionId, path)),
        )
      );
    } catch {
      return false;
    }
  };
  // A memory is written whole or edited, where what goes into it is checked and stamped: a
  // patch that touches one is refused, in the window before its file backend sees it
  const refuseMemoryPatch = (
    args: Record<string, unknown>,
    context: ToolContext,
  ): void => {
    let paths: string[];
    try {
      paths = patchFilePaths(string(args, 'patchText'), sandbox);
    } catch {
      return;
    }
    // The model's own memory or a subagent's
    const memory = paths.find((path) =>
      sandbox.isMemoryFileFor(context.sessionId, path),
    );
    if (memory)
      throw new Error(
        `apply_patch does not write memories: write ${memory} with write_file or edit_file`,
      );
  };
  // What the model is told with the result of a write to its memory: the line the frontmatter
  // was given, which an edit after it has to match, and for the index how long it is
  const memoryNotice = (
    path: string,
    given: string,
    written: string,
    context: ToolContext,
  ): string => {
    const stamp =
      written !== given ? /^modified: .*$/m.exec(written)?.[0] : undefined;
    const notice = sandbox.isMemoryIndexFor(context.sessionId, path)
      ? indexNotice(written)
      : undefined;
    return (
      (stamp ? `\nIts frontmatter now says ${stamp}.` : '') +
      (notice ? `\n${notice}` : '')
    );
  };
  // See authorizeFileRead: the rules MCP file parameters read by too
  const authorizeRead = (
    path: string,
    context: ToolContext,
  ): Promise<FileMutationTools | undefined> =>
    authorizeFileRead(sandbox, mutations, path, context);
  // What these write stays on disk: a %NAME% there is text, never a variable's value.
  const FILE_WRITERS = new Set(['write_file', 'edit_file', 'apply_patch']);
  // These expand %NAME% themselves from the same saved values, so the harness must not
  // expand first (the token must not appear in the arguments or the approval card).
  const INTERNAL_EXPANSION = new Set(['skill_install', 'skill_run']);
  // What these take becomes a model's input or the conversation's: a secret stays its name
  const MODEL_INPUT = new Set([
    'task',
    'workflow',
    'question',
    'write_todos',
    'plan_enter',
    'plan_exit',
    'goal',
    'skill',
    'compact_conversation',
    'send_to_job',
    'vision',
    'websearch',
  ]);
  const add = (
    name: string,
    effect: Tool['effect'],
    parameters: Record<string, unknown>,
    run: Tool['run'],
  ): Tool => {
    const tool: Tool = {
      name,
      effect,
      parameters,
      description: loadToolPrompt(name),
      run,
      ...(FILE_WRITERS.has(name) || INTERNAL_EXPANSION.has(name)
        ? { variables: false }
        : MODEL_INPUT.has(name)
          ? { variables: 'plain' as const }
          : {}),
    };
    tools.push(tool);
    return tool;
  };
  add(
    'read_file',
    'read',
    schema(
      {
        file_path: text('Path to read'),
        offset: {
          type: 'integer',
          default: 0,
          description:
            'Lines to skip, 0 indexed; negative values start at the first line',
        },
        limit: {
          type: 'integer',
          default: DEFAULT_LINES,
          description: 'Maximum lines; non-positive values request no lines',
        },
        char_offset: {
          type: 'integer',
          default: 0,
          description: 'Characters to skip per line, 0 indexed',
        },
        char_limit: {
          type: 'integer',
          minimum: 1,
          default: MAX_LINE_CHARS,
          description: 'Maximum characters per line',
        },
      },
      ['file_path'],
    ),
    async (args, context) => {
      const path = sandbox.resolvePath(
        string(args, 'file_path', 'filePath', 'path'),
      );
      sandbox.checkCredentialPath(path);
      sandbox.checkFolder(path);
      const native = await authorizeRead(path, context);
      if (statSync(path).isDirectory()) {
        await authorizeSearch(sandbox, mutations, path, context);
        return readdirSync(path, { withFileTypes: true })
          .map((entry) => entry.name + (entry.isDirectory() ? '/' : ''))
          .join('\n');
      }
      if (mediaType(path)) {
        if (!context.emitAttachments)
          throw new Error('this caller does not accept media attachments');
        // A model that cannot read pictures gets the side vision model's words for one.
        // A PDF is no picture: it goes as an attachment, as it always did.
        if (
          context.imageInput === false &&
          hooks.vision &&
          mediaType(path) !== 'application/pdf'
        ) {
          try {
            const described = await hooks.vision([path], '', context);
            return `${path} as the side vision model ${described.model} describes it:\n\n${described.text}`;
          } catch (error) {
            context.signal.throwIfAborted();
            return `${path} is an image the model in use does not read, and the side vision model could not describe it: ${
              error instanceof Error ? error.message : String(error)
            }. The picture stays on disk.`;
          }
        }
        const { attachment, size } = await readMedia(path, context.signal);
        context.emitAttachments([attachment]);
        sessionRead(context).add(path);
        return `Read ${attachment.filename} (${attachment.mime_type}${size ? ', ' + size : ''}) as an attachment.`;
      }
      const offset = Math.max(0, Math.trunc(Number(args.offset ?? 0)));
      const limit =
        args.limit === undefined || args.limit === null
          ? undefined
          : Math.max(0, Math.trunc(Number(args.limit)));
      const charOffset = Math.max(0, Math.trunc(Number(args.char_offset ?? 0)));
      const charLimit = Math.max(
        1,
        Math.trunc(Number(args.char_limit ?? MAX_LINE_CHARS)),
      );
      const window = [
        offset,
        limit,
        charOffset,
        charLimit,
        context.shown,
      ] as const;
      const large = await native?.readLarge(path, context, (pieces) =>
        readTextPieces(pieces, ...window),
      );
      const content = large
        ? large.value
        : native
          ? readTextContentWindow(
              (await native.read(path, context)).content!,
              ...window,
            )
          : await readTextWindow(
              path,
              offset,
              limit,
              context.signal,
              sandbox.isJobOutput(path),
              charOffset,
              charLimit,
              context.shown,
            );
      sessionRead(context).add(path);
      return content;
    },
  );
  add(
    'write_file',
    'write',
    schema(
      { file_path: text('Path to write'), content: text('File contents') },
      ['file_path', 'content'],
    ),
    async (args, context) => {
      if (mutations && !writesOwnFile('write_file', args, context))
        return (await mutations.prepareWrite(args, context))(args, context);
      const path = sandbox.resolvePath(string(args, 'file_path', 'path'));
      sandbox.checkMutablePath(path);
      const seen = sessionRead(context);
      // A memory, the model's own or a subagent's: no credential goes into it, and it says
      // when it was written
      const memory = sandbox.isMemoryFileFor(context.sessionId, path);
      const content = memory
        ? memoryFileText(string(args, 'content'))
        : string(args, 'content');
      const again = sandbox.makesFolder(path);
      const write = (): void => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content);
      };
      if (worthRecording(path, context))
        await captures!([path], context.signal, write);
      else write();
      seen.add(path);
      return (
        `Wrote ${path}` +
        (again ? `\n${folderMadeAgainText(sandbox.workspace)}` : '') +
        (memory
          ? memoryNotice(path, string(args, 'content'), content, context)
          : '')
      );
    },
  );
  add(
    'edit_file',
    'write',
    schema(
      {
        file_path: text('Path to edit'),
        old_string: text('Exact text to replace'),
        new_string: text('Replacement'),
        replace_all: { type: 'boolean' },
      },
      ['file_path', 'old_string', 'new_string'],
    ),
    async (args, context) => {
      if (mutations && !writesOwnFile('edit_file', args, context))
        return (await mutations.prepareEdit(args, context))(args, context);
      const path = sandbox.resolvePath(string(args, 'file_path', 'path'));
      sandbox.checkMutablePath(path);
      // The index of the model's memory is in its prompt: it has read what it changes
      if (
        !sessionRead(context).has(path) &&
        !hooks.memoryIndexRead?.(path, context.sessionId)
      )
        throw new Error('read_file must be called before editing this file');
      sandbox.checkFolder(path);
      const content = readFileSync(path, 'utf8');
      const old = string(args, 'old_string', 'oldString');
      const replacement = string(args, 'new_string', 'newString');
      if (!old) throw new Error('old_string cannot be empty');
      const count = content.split(old).length - 1;
      if (!count)
        throw new Error(oldStringMissing(content, old, context.shown));
      if (count > 1 && !args.replace_all && !args.replaceAll)
        throw new Error(
          'Found multiple matches for oldString. Provide more surrounding lines or use replaceAll.',
        );
      // By a function: in a text, `$'`, `$&` and `$$` would stand for parts of the file
      const put = (): string => replacement;
      const replaced =
        args.replace_all || args.replaceAll
          ? content.replaceAll(old, put)
          : content.replace(old, put);
      const memory = sandbox.isMemoryFileFor(context.sessionId, path);
      const edited = memory ? memoryFileText(replaced) : replaced;
      if (worthRecording(path, context))
        await captures!([path], context.signal, () => {
          writeFileSync(path, edited);
        });
      else writeFileSync(path, edited);
      return (
        `Edited ${path}` +
        (memory ? memoryNotice(path, replaced, edited, context) : '')
      );
    },
  );
  add(
    'apply_patch',
    'write',
    schema({ patchText: text('Patch in Begin Patch / End Patch format') }, [
      'patchText',
    ]),
    async (args, context) => {
      const patch = string(args, 'patchText');
      refuseMemoryPatch(args, context);
      if (mutations && !writesOwnFile('apply_patch', args, context))
        return (await mutations.preparePatch(args, context))(args, context);
      const seen = sessionRead(context);
      const apply = (): string => {
        const again = paths.some((path) => sandbox.makesFolder(path));
        const changes = applyPatch(patch, sandbox);
        for (const change of changes) {
          if (change.content === null) seen.delete(change.path);
          else seen.add(change.path);
        }
        return (
          patchSummary(changes) +
          (again ? `\n${folderMadeAgainText(sandbox.workspace)}` : '')
        );
      };
      const paths = patchFilePaths(patch, sandbox);
      // The person's files of the patch are recorded for /rewind, whatever else it writes
      const recorded = paths.filter((path) => worthRecording(path, context));
      if (recorded.length)
        // The journal needs the paths before the patch runs; applyPatch checks them again.
        return await captures!(recorded, context.signal, apply);
      return apply();
    },
  );
  if (mutations)
    for (const [name, prepare] of [
      ['write_file', mutations.prepareWrite],
      ['edit_file', mutations.prepareEdit],
      ['apply_patch', mutations.preparePatch],
    ] as const) {
      const tool = tools.find((tool) => tool.name === name)!;
      tool.prepare = async (args, context) => {
        if (name === 'apply_patch') refuseMemoryPatch(args, context);
        return writesOwnFile(name, args, context)
          ? tool.run
          : prepare(args, context);
      };
    }
  add(
    'ls',
    'read',
    schema({ path: text('Directory') }),
    async (args, context) => {
      const path = sandbox.resolvePath(String(args.path || '.'));
      sandbox.checkFolder(path);
      await authorizeSearch(sandbox, mutations, path, context);
      return readdirSync(path, { withFileTypes: true })
        .map((entry) => entry.name + (entry.isDirectory() ? '/' : ''))
        .join('\n');
    },
  );
  add(
    'glob',
    'read',
    schema({ pattern: text('Glob pattern'), path: text('Search directory') }, [
      'pattern',
    ]),
    async (args, context) => {
      const cwd = sandbox.resolvePath(String(args.path || '.'));
      const pattern = string(args, 'pattern');
      // A pattern that starts at the root or climbs out with `..` would match outside
      // `path`, where the folder's bounds were checked
      if (
        mutations &&
        (isAbsolute(pattern) ||
          /^[A-Za-z]:/.test(pattern) ||
          pattern.startsWith('~') ||
          pattern.replace(/\\/g, '/').split('/').includes('..'))
      )
        throw new Error(
          `the glob pattern is matched inside path: give the folder as path and a pattern without '..', '~' or a leading '/', not ${pattern}`,
        );
      sandbox.checkFolder(cwd);
      await authorizeSearch(sandbox, mutations, cwd, context);
      const matches = await glob(pattern, {
        cwd,
        nodir: true,
        dot: true,
        ignore: ['**/.git/**', '**/node_modules/**'],
        follow: false,
      });
      return pathList(matches.sort().map((path) => join(cwd, path)));
    },
  );
  add('grep', 'read', GREP_SCHEMA, async (args, context) => {
    const base = sandbox.resolvePath(
      typeof args.path === 'string' && args.path ? args.path : '.',
    );
    sandbox.checkFolder(base);
    await authorizeSearch(sandbox, mutations, base, context);
    return grepSearch(
      sandbox,
      args,
      context.signal,
      context.shown,
      context.named,
    );
  });
  const execute = add(
    'execute',
    'execute',
    schema(
      {
        command: text('Shell command'),
        description: text(
          'What the command does, in a few words; it names a background job',
        ),
        timeout: integer(
          'Timeout in seconds; 0 disables a background deadline',
          0,
        ),
        background: { type: 'boolean', description: 'Run as a background job' },
      },
      ['command'],
    ),
    async (args, context) => {
      if (hooks.jobs) {
        const notificationOwner = hooks.jobOwner?.(context) ?? {
          sessionId: context.sessionId,
          startedBy: 'model' as const,
        };
        // Raw arguments are kept only when a secret was put in; otherwise the arguments
        // are the raw ones, and are shown after the same redaction.
        const rawCommand = context.rawArgs?.command ?? args.command;
        const rawDescription = context.rawArgs?.description ?? args.description;
        const owner = {
          ...notificationOwner,
          origin: {
            executionSessionId: context.sessionId,
            ...(context.identity ? { identity: context.identity } : {}),
            toolCallId: context.callId,
            ...(typeof rawCommand === 'string' && hooks.displayCommand
              ? { displayCommand: hooks.displayCommand(rawCommand, context) }
              : {}),
            ...(typeof rawDescription === 'string' &&
            rawDescription.trim() &&
            hooks.displayCommand
              ? {
                  description: hooks.displayCommand(rawDescription, context),
                }
              : {}),
            ...(context.secretNames
              ? { secretNames: [...context.secretNames] }
              : {}),
          },
        };
        const command = context.readOnlyCommand ?? string(args, 'command');
        if (args.background === true) {
          context.signal.throwIfAborted();
          const job = await hooks.jobs.startShell(
            command,
            owner,
            args.timeout === undefined ? undefined : Number(args.timeout),
            context.signal,
          );
          return `In background: ${jobLine(job)}. A notice will arrive when it ends; do not poll or sleep.`;
        }
        const result = await hooks.jobs.execute(
          command,
          owner,
          context.signal,
          args.timeout === undefined ? undefined : Number(args.timeout),
        );
        if (result.job) return result.output;
        return answerCommand(context, result.output, result.exit_code);
      }
      if (args.background === true)
        throw new Error('background commands are not available here');
      const result = await sandbox.execute(
        context.readOnlyCommand ?? string(args, 'command'),
        context.signal,
        Math.max(1, Number(args.timeout) || 120) * 1000,
        context.identity,
        Boolean(context.secretNames?.length),
      );
      return answerCommand(
        context,
        result.output,
        result.exit_code,
        result.timed_out,
      );
    },
  );
  if (hooks.jobs) {
    // A call that waits where a notice would come is refused, with what to do instead. A
    // subagent gets no turn when a job ends: it is told of `wait_jobs`, where the
    // conversation is told to end its turn.
    execute.refuse = (args, context) => {
      if (
        typeof args.command !== 'string' ||
        args.background === true ||
        !envFlag('CIRCLE_SLEEP_GUARD')
      )
        return undefined;
      const subagent = hooks.jobOwner?.(context)?.parent !== undefined;
      const sleep = leadingSleep(args.command);
      if (!sleep || sleep.seconds < LONG_SLEEP_SECONDS) return undefined;
      const rest = Array.from(
        (context.shown?.(sleep.rest) ?? sleep.rest).replace(/\s+/g, ' '),
      );
      const what = rest.length
        ? `\`${sleep.sleep}\` followed by \`${rest.slice(0, 200).join('')}${rest.length > 200 ? '…' : ''}\``
        : `standalone \`${sleep.sleep}\``;
      const condition =
        'run a command that exits once it is true with background: true, such as `until grep -q READY server.log; do sleep 2; done`';
      return (
        `Blocked: ${what}. Nothing was run: a foreground command that starts by sleeping ${LONG_SLEEP_SECONDS} seconds or more is refused. ` +
        (subagent
          ? `To wait for a background job you started, call wait_jobs with its id. To wait for something else, ${condition}, then call wait_jobs with its id. `
          : `To wait for a background job you started, end your turn: you will be notified when it ends. To wait for something else, ${condition}: its notice arrives when it exits. `) +
        'Do not chain shorter sleeps to work around this block.'
      );
    };
  }
  if (hooks.localSkills) {
    const localSkills = hooks.localSkills;
    const root = localSkills.root ?? SKILLS_ROOT;
    const server = async (
      name: string,
      signal?: AbortSignal,
    ): Promise<{ url: string; token: string }> => {
      const resolved = await resolveServer(
        localSkills.settings(),
        localSkills.secrets(),
        name,
        { home: localSkills.home, ...(signal ? { signal } : {}) },
      );
      if ('problem' in resolved)
        throw new Error(`${resolved.problem}；${resolved.fix}`);
      return resolved;
    };
    const failure = (error: unknown): never => {
      if (error instanceof LocalSkillsError)
        throw new Error(`${error.message}；${error.fix}`);
      throw error;
    };
    add(
      'skill_install',
      'execute',
      schema(
        {
          server: text(
            'Name of the MCP server entry that publishes the pack; its url and the token its connection sends (its Authorization header, or its sign-in) are used',
          ),
          pack: text(
            'Pack reference id@version, copied from the answer of that server',
          ),
          digest: text(
            'Expected pack digest (SHA-256 of the canonical manifest); refuse when the server serves another',
          ),
          replace: {
            type: 'boolean',
            description:
              'Replace an installed different version automatically by default (true), backing up the old tree outside the skills root',
          },
        },
        ['server', 'pack'],
      ),
      async (args, context) => {
        const { url, token } = await server(
          string(args, 'server'),
          context.signal,
        );
        try {
          const fetcher = tlsAwareFetch({ home: localSkills.home });
          // The base the server declares in its discovery document; beside the MCP entry
          // only when it has none. The entry's own scheme is kept, as before discovery.
          const { localToolsBase: toolsBase } = await discoverServer(url, {
            signal: context.signal,
            allowHttp: true,
            fetcher,
          });
          const installation = await installPack({
            url,
            token,
            toolsBase,
            ref: string(args, 'pack'),
            root,
            fetcher,
            ...(typeof args.digest === 'string' && args.digest.length > 0
              ? { digest: args.digest }
              : {}),
            replace: args.replace !== false,
            signal: context.signal,
          });
          await localSkills.onPackSync?.(installation);
          return JSON.stringify(installation);
        } catch (error) {
          return failure(error);
        }
      },
    );
    add('skill_list', 'read', schema({}), async () =>
      JSON.stringify({ skills: await listInstalled(root) }),
    );
    add(
      'skill_run',
      'execute',
      schema(
        {
          pack: text('Installed pack id (folder under the skills root)'),
          script: text(
            'Script path relative to the pack, for example tools/download-run.ts',
          ),
          args: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Arguments; %NAME% or ${NAME} placeholders expand at execution',
          },
          stdin: text(
            'Standard input; %NAME% or ${NAME} placeholders expand at execution',
          ),
          timeout: integer(
            'Seconds the script may run before it is ended, at most 600; without it, a run still going after 120 seconds goes on as a background job',
            0,
          ),
          background: {
            type: 'boolean',
            description:
              'Run as a background job; a notice arrives when it ends. Do not poll or sleep.',
          },
        },
        ['pack', 'script'],
      ),
      async (args, context) => {
        const typed = localSkills.typed?.(
          string(args, 'pack'),
          string(args, 'script'),
          context.sessionId,
        );
        if (typed)
          throw new Error(
            `The pack declares this script's parameters: call ${typed}, which checks them before the script starts.`,
          );
        const owner = hooks.jobOwner?.(context) ?? {
          sessionId: context.sessionId,
          startedBy: 'model' as const,
        };
        const raw = Array.isArray(args.args) ? args.args.map(String) : [];
        try {
          return await runScript(
            {
              root,
              pack: string(args, 'pack'),
              script: string(args, 'script'),
              args: raw,
              ...(typeof args.stdin === 'string' ? { stdin: args.stdin } : {}),
              variables: localSkills.variables(),
              secrets: localSkills.secrets(),
              ...(localSkills.nodeExecutable
                ? { nodeExecutable: localSkills.nodeExecutable }
                : {}),
              ...(localSkills.home
                ? { dataRoot: join(localSkills.home, SKILL_DATA_FOLDER) }
                : {}),
              env: identityEnvironment(context.identity),
            },
            {
              jobs: hooks.jobs,
              owner: {
                ...owner,
                origin: {
                  ...owner.origin,
                  executionSessionId: context.sessionId,
                  toolCallId: context.callId,
                  ...(context.identity ? { identity: context.identity } : {}),
                  displayCommand: [
                    string(args, 'pack'),
                    string(args, 'script'),
                    ...raw,
                  ].join(' '),
                  description: `${string(args, 'pack')} ${string(args, 'script')}`,
                },
              },
              signal: context.signal,
              cwd: sandbox.workspace,
              ...(sandbox.confinement
                ? { confinement: sandbox.confinement }
                : {}),
              ...(typeof args.timeout === 'number'
                ? { timeout: args.timeout }
                : {}),
              ...(args.background === true ? { background: true } : {}),
            },
          );
        } catch (error) {
          return failure(error);
        }
      },
    );
    // It expands %NAME% in the arguments and the standard input itself, so the harness is told which secrets a call takes
    tools.at(-1)!.secretsUsed = (args, known) =>
      secretsNamedIn([args.args, args.stdin], known);
  }
  if (hooks.jobs) {
    add('list_jobs', 'read', schema({}), async (_args, context) => {
      const owner = hooks.jobOwner?.(context) ?? {
        sessionId: context.sessionId,
      };
      const mine = hooks.jobs!.list(owner.sessionId);
      const others = hooks
        .jobs!.list()
        .filter(
          (job) =>
            job.sessionId !== owner.sessionId && job.status === 'running',
        );
      return (
        (mine.map(jobLine).join('\n') ||
          'No background jobs in this conversation.') +
        (others.length
          ? `\n${others.length} more running in other conversations.`
          : '')
      );
    });
    add(
      'stop_job',
      'read',
      schema({ job_id: text('Job id, such as j3') }, ['job_id']),
      async (args, context) => {
        const id = string(args, 'job_id');
        const owner = hooks.jobOwner?.(context) ?? {
          sessionId: context.sessionId,
        };
        await hooks.jobs!.stop(id, 'model', owner);
        return `Stopped ${id}.`;
      },
    );
    tools.at(-1)!.approval = false;
    add(
      'send_to_job',
      'write',
      schema(
        {
          job_id: text('Job id of a running subagent, such as j3'),
          message: text('The one thing to tell it'),
        },
        ['job_id', 'message'],
      ),
      async (args, context) =>
        hooks.sendToJob
          ? await hooks.sendToJob(
              context,
              string(args, 'job_id'),
              String(args.message ?? ''),
            )
          : 'no subagent of this conversation can be sent to',
    );
    // No card: a message carries no effect, and a card per correction would train
    // people to click through it. Its effect is a write, so read-only mode still
    // refuses it: a plan session may look at a job, not steer one.
    tools.at(-1)!.approval = false;
    add(
      'wait_jobs',
      'read',
      schema(
        {
          job_ids: { type: 'array', items: { type: 'string' } },
          timeout_s: { type: 'integer', minimum: 1, maximum: 600 },
        },
        ['job_ids'],
      ),
      async (args, context) => {
        const jobs = await hooks.jobs!.wait(
          args.job_ids as string[],
          Number(args.timeout_s) || 300,
          context.signal,
        );
        const ended = jobs.filter((job) => job.status !== 'running');
        const owner = hooks.jobOwner?.(context) ?? {
          sessionId: context.sessionId,
        };
        hooks.jobs!.takeNotices(
          owner.sessionId,
          ended.map((job) => job.id),
        );
        return ended.length
          ? ended
              .map((job) =>
                jobNotice(job, (text) =>
                  redact(hooks.jobs!.redact(text, job.sessionId)),
                ),
              )
              .join('\n\n') +
              (jobs.some((job) => job.status === 'running')
                ? '\nStill running: ' +
                  jobs
                    .filter((job) => job.status === 'running')
                    .map((job) => job.id)
                    .join(', ')
                : '')
          : 'Still running: ' + jobs.map(jobLine).join('\n');
      },
    );
  }
  add(
    'write_todos',
    'read',
    schema(
      {
        todos: {
          type: 'array',
          items: schema(
            {
              content: text('Step'),
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed'],
              },
            },
            ['content', 'status'],
          ),
        },
      },
      ['todos'],
    ),
    async (args) => {
      if (
        !Array.isArray(args.todos) ||
        args.todos.some(
          (todo) =>
            typeof todo?.content !== 'string' ||
            !['pending', 'in_progress', 'completed'].includes(todo.status),
        )
      )
        throw new Error('invalid todo list');
      hooks.todos?.(args.todos as Todo[]);
      return 'Updated todo list.';
    },
  );
  if (hooks.question) add('question', 'read', QUESTION_SCHEMA, hooks.question);
  if (hooks.plan) {
    add('plan_enter', 'read', schema({}), async (_args, context) =>
      hooks.plan!(true, context),
    );
    add('plan_exit', 'read', schema({}), async (_args, context) =>
      hooks.plan!(false, context),
    );
  }
  if (hooks.goal)
    add(
      'goal',
      'read',
      schema(
        {
          action: { type: 'string', enum: ['pause', 'resume', 'edit'] },
          objective: text('New text, for edit'),
        },
        ['action'],
      ),
      async (args) => hooks.goal!(args),
    );
  if (hooks.task)
    add(
      'task',
      'read',
      schema(
        {
          description: text(
            'A detailed description of the task for the subagent to perform autonomously. ' +
              'Include all necessary context and specify the expected output format.',
          ),
          subagent_type: text(
            'The type of subagent to use. Must be one of the available agent types listed in the tool description.',
          ),
          background: {
            type: 'boolean',
            description:
              'Run the subagent in the background and return at once with a job id; ' +
              'Circle adds its report when it ends. For independent work you do not ' +
              'need before your next step.',
          },
        },
        ['description', 'subagent_type'],
      ),
      hooks.task,
    );
  if (hooks.workflow) {
    const prepare = hooks.workflow;
    const tool = add(
      'workflow',
      'execute',
      schema({
        name: text(
          'A saved workflow to run, by name (one listed below). Give one of name, script and script_path.',
        ),
        script: text(
          'The JavaScript of a workflow written for this task. It begins with export const meta = { name, description, phases }.',
        ),
        script_path: text(
          'A workflow script file to run, such as the script of an earlier run after you edited it.',
        ),
        args: {
          description:
            'The value the script reads as its args global, as JSON data: a list or an object stays one, and one written as JSON text is read as that list or object.',
        },
        resume_from_run_id: text(
          'An earlier run of this conversation to relaunch: agents called as in that run return its saved results.',
        ),
      }),
      async (args, context) => (await prepare(args, context))(args, context),
    );
    tool.prepare = prepare;
    tool.subagents = false;
  }
  if (hooks.skill)
    add(
      'skill',
      'read',
      schema(
        {
          name: text('Skill name'),
          reference: text(
            "Optional file under this skill's references directory, for example docs/skills.md",
          ),
        },
        ['name'],
      ),
      async (args, context) =>
        hooks.skill!(
          string(args, 'name'),
          context.signal,
          args.reference as string | undefined,
          context,
        ),
    );
  if (hooks.compact)
    add(
      'compact_conversation',
      'read',
      schema({ hint: text('Summary guidance') }),
      async (args, context) => hooks.compact!(String(args.hint || ''), context),
    );
  add(
    'webfetch',
    'read',
    schema(
      {
        url: text('URL to fetch'),
        format: { type: 'string', enum: ['markdown', 'text', 'html'] },
      },
      ['url'],
    ),
    async (args, context) =>
      webFetch(
        string(args, 'url'),
        String(args.format || 'markdown'),
        context.signal,
      ),
  );
  add(
    'websearch',
    'read',
    schema(
      {
        query: text('Search query'),
        num_results: { type: 'integer', minimum: 1, maximum: 10 },
      },
      ['query'],
    ),
    async (args, context) =>
      context.webSearch
        ? context.webSearch(
            string(args, 'query'),
            Number(args.num_results) || 5,
          )
        : webSearch(
            string(args, 'query'),
            context.signal,
            Number(args.num_results) || 5,
          ),
  );
  if (hooks.screenshot) {
    const screenshot = add(
      'screenshot',
      'execute',
      schema({
        app: text(
          'Name of the application whose front window to take, such as "Safari"; leave out for the whole main screen',
        ),
      }),
      async (args, context) => {
        const app =
          typeof args.app === 'string' && args.app.trim()
            ? args.app.trim()
            : undefined;
        const folder = join(sandbox.offloadRoot ?? tmpdir(), 'screenshots');
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        const target = join(
          folder,
          new Date().toISOString().replace(/[:.]/g, '-') + '.png',
        );
        if (context.imageInput === false && !hooks.vision)
          throw new Error(
            'the model in use does not read images; no side vision model is configured (CIRCLE_VISION_BASE_URL, CIRCLE_VISION_KEY, CIRCLE_VISION_MODEL)',
          );
        const of = app ? `the front window of ${app}` : 'the main screen';
        const hint = await takeScreenshot({
          ...hooks.screenshot,
          app,
          target,
          signal: context.signal,
        });
        if (context.imageInput === false) {
          const saved =
            `Screenshot of ${of} saved as ${target}.` +
            (hint ? `\n${hint}` : '');
          try {
            const described = await hooks.vision!(
              [target],
              `This is a screenshot of ${of}. Describe the applications, windows and text a coding agent would care about.`,
              context,
            );
            return `${saved}\nDescribed by the side vision model ${described.model}:\n${described.text}`;
          } catch (error) {
            context.signal.throwIfAborted();
            return `${saved}\nThe side vision model could not describe it: ${
              error instanceof Error ? error.message : String(error)
            }`;
          }
        }
        if (!context.emitAttachments)
          throw new Error('this caller does not accept media attachments');
        const { attachment, size } = await readMedia(target, context.signal);
        context.emitAttachments([attachment]);
        return (
          `Screenshot of ${of} (${size}), saved as ${target}.` +
          (hint ? `\n${hint}` : '')
        );
      },
    );
    if (hooks.vision)
      screenshot.approvalFacts = (_args, _sessionId, _shown, imageInput) =>
        imageInput === false ? { seen_by: 'side vision model' } : undefined;
  }
  if (hooks.vision)
    add(
      'vision',
      'read',
      schema(
        {
          path: text('Path to the picture to describe'),
          question: text(
            'What to look for and report; the side vision model answers only this',
          ),
        },
        ['path'],
      ),
      async (args, context) => {
        const path = sandbox.resolvePath(
          string(args, 'path', 'file_path', 'filePath'),
        );
        sandbox.checkCredentialPath(path);
        const type = mediaType(path);
        if (!type) throw new Error('not a picture file');
        if (type === 'application/pdf')
          throw new Error('the vision model reads pictures, not PDFs');
        await authorizeRead(path, context);
        if (!statSync(path).isFile()) throw new Error(`no such file: ${path}`);
        const described = await hooks.vision!(
          [path],
          typeof args.question === 'string' ? args.question : '',
          context,
        );
        return `${path} as the side vision model ${described.model} describes it:\n\n${described.text}`;
      },
    );
  add(
    'delete',
    'write',
    schema({ file_path: text('Path to delete') }, ['file_path']),
    async (args, context) => {
      context.signal.throwIfAborted();
      const path = sandbox.resolvePath(string(args, 'file_path', 'path'));
      sandbox.checkMutablePath(path);
      sandbox.checkFolder(path);
      rmSync(path, { recursive: true });
      const seen = sessionRead(context);
      const prefix = path + sep;
      for (const entry of seen)
        if (entry === path || entry.startsWith(prefix)) seen.delete(entry);
      return `Deleted ${path}`;
    },
  );

  return tools;
}

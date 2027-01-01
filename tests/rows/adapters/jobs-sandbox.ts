import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import childProcess, {
  execFile,
  spawn,
  type ChildProcess,
  type StdioOptions,
} from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { mock } from 'node:test';
import { PNG } from 'pngjs';
import {
  classifyCommand,
  DEFAULT_CREDENTIAL_FILES,
} from '../../../src/approvals.js';
import { ChromeBrowser } from '../../../src/browser/chrome.js';
import { browserTools, type BrowserPort } from '../../../src/browser/tools.js';
import type {
  CommandExit,
  CommandLauncher,
} from '../../../src/command_process.js';
import type { FileMutations } from '../../../src/file_mutations.js';
import * as folderWalk from '../../../src/folder_walk.js';
import {
  answerJobsBeforeLeaving,
  JobWake,
  type JobHold,
} from '../../../src/job_wake.js';
import {
  JobRegistry,
  jobNotice,
  outputTail,
  type Job,
} from '../../../src/jobs.js';
import { KeyFolder } from '../../../src/key_folder.js';
import { fileIdentity } from '../../../src/memory_sources.js';
import {
  attachPrompt,
  complete,
  FileWalk,
  mention,
} from '../../../src/mentions.js';
import { decodeOutput } from '../../../src/output_encoding.js';
import {
  givePrivately,
  privateCommand,
} from '../../../src/private_arguments.js';
import { processExists } from '../../../src/process_alive.js';
import {
  killProcessTree,
  signalProcessGroup,
  stopProcessTree,
  taskkillTree,
} from '../../../src/process_group.js';
import { AgentRuntime, type RuntimeOptions } from '../../../src/runtime.js';
import { Sandbox } from '../../../src/sandbox.js';
import { QuietJsonSchemaValidator } from '../../../src/schema_formats.js';
import { takeScreenshot } from '../../../src/screenshot.js';
import { saveSecret } from '../../../src/secrets.js';
import { defaultSettings, trustFolder } from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import { prepareToolCall } from '../../../src/tool_call_compat.js';
import { buildTools } from '../../../src/tools.js';
import type {
  Message,
  ModelRequest,
  Tool,
  ToolContext,
} from '../../../src/types.js';
import { abortable, Watch } from '../../../src/watch.js';
import {
  strandedTree,
  type WindowsChildrenApi,
} from '../../../src/windows_stranded.js';
import { prepareWorkflowScript } from '../../../src/workflow_script.js';
import {
  readJournal,
  readRunRecord,
  WorkflowRun,
  type AgentRunner,
} from '../../../src/workflows.js';
import { folderProblem } from '../../../src/workspace_folder.js';
import type { Row } from '../../rows.test.js';

const execAsync = promisify(execFile);
const permissionsHold =
  process.platform !== 'win32' && process.getuid?.() !== 0;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function settle(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
}

async function until(
  predicate: () => boolean | Promise<boolean>,
  timeout = 5000,
  label = 'expected state',
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() >= deadline)
      throw new Error(`timed out after ${timeout} ms waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function ceilingFor(workspace: string): string {
  const tempRoot = realpathSync.native(tmpdir());
  const target = realpathSync.native(workspace);
  const rel = relative(tempRoot, target);
  if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    const first = rel.split(sep)[0];
    if (first && first !== '..') return join(tempRoot, first);
  }
  return target;
}

function isolated(
  dir: string,
  options: Omit<RuntimeOptions, 'userHome' | 'instructionCeiling'> & {
    userHome?: string;
    instructionCeiling?: string;
  },
): RuntimeOptions {
  const userHome = options.userHome ?? join(dir, 'user-home');
  mkdirSync(userHome, { recursive: true });
  return {
    ...options,
    userHome,
    instructionCeiling:
      options.instructionCeiling ?? ceilingFor(options.workspace),
  };
}

async function withScratch<T>(
  fn: (
    dir: string,
    defer: (cleanup: () => void | Promise<void>) => void,
  ) => T | Promise<T>,
): Promise<T> {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'circle-row-')));
  const cleanups: (() => void | Promise<void>)[] = [];
  const defer = (cleanup: () => void | Promise<void>) => {
    cleanups.push(cleanup);
  };
  try {
    return await fn(dir, defer);
  } finally {
    const errors: unknown[] = [];
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
    try {
      rmSync(dir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      });
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors, 'row cleanup failed');
  }
}

function writeGrepProject(root: string): void {
  mkdirSync(join(root, 'src', 'app'), { recursive: true });
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  mkdirSync(join(root, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(root, 'top.py'), 'needle at the top\nnothing\n');
  writeFileSync(
    join(root, 'src', 'app', 'main.py'),
    'import os\nneedle = 1\r\nprint(needle)\n',
  );
  writeFileSync(join(root, 'src', 'app', 'view.ts'), 'const needle = 2;\n');
  writeFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'needle: yes\n');
  writeFileSync(join(root, 'node_modules', 'dep', 'index.js'), 'needle\n');
  writeFileSync(join(root, '.env'), 'needle=secret\n');
  writeFileSync(join(root, 'data.bin'), Buffer.from('needle\0binary'));
  writeFileSync(join(root, 'regex.txt'), 'log.*Error and a|b\n');
}

function makeGrepRunner(root: string) {
  const tools = buildTools(new Sandbox(root));
  const context: ToolContext = {
    signal: new AbortController().signal,
    sessionId: 'test',
  };
  return async (args: Record<string, unknown>): Promise<string> => {
    const call = prepareToolCall({ id: 'grep', name: 'grep', args }, tools);
    return String(await call.tool.run(call.call.args, context));
  };
}

function groupAlive(pid: number): boolean {
  if (process.platform === 'win32') return false;
  try {
    const rows = childProcess.execFileSync(
      '/bin/ps',
      ['-A', '-o', 'pgid=,stat='],
      { encoding: 'utf8' },
    );
    return rows.split('\n').some((row) => {
      const [group, state] = row.trim().split(/\s+/);
      return Number(group) === pid && !!state && !state.startsWith('Z');
    });
  } catch {
    return false;
  }
}

function pipeLauncher(): CommandLauncher {
  return async (request) => {
    request.signal.throwIfAborted();
    const fd = openSync(request.outputPath, 'a', 0o600);
    let child: ChildProcess;
    try {
      child = spawn(request.command, {
        cwd: request.cwd,
        env: request.env,
        shell: true,
        detached: process.platform !== 'win32',
        stdio: ['pipe', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    const shellExit = deferred<CommandExit>();
    let shellClosed = false;
    child.once('exit', (code, signal) => {
      shellExit.resolve({
        exitCode: code ?? 130,
        ...(signal ? { signal: 15 } : {}),
        remainingProcesses: !!child.pid && groupAlive(child.pid),
      });
    });
    child.once('close', () => {
      shellClosed = true;
    });
    const settled = (async () => {
      await shellExit.promise;
      await until(
        () => shellClosed && (!child.pid || !groupAlive(child.pid)),
        8000,
        'owned tree exit',
      );
    })();
    let stopping: Promise<void> | undefined;
    return {
      pid: child.pid,
      shellExit: shellExit.promise,
      settled,
      stop: () =>
        (stopping ??= (async () => {
          if (process.platform === 'win32') {
            if (!shellClosed && child.pid)
              await execAsync('taskkill', [
                '/PID',
                String(child.pid),
                '/T',
                '/F',
              ]).catch((error: { code?: unknown }) => {
                if (error.code !== 128) throw error;
              });
          } else if (child.pid && groupAlive(child.pid)) {
            await signalProcessGroup(child.pid, 'SIGTERM').catch(() => {});
            await new Promise((r) => setTimeout(r, 30));
            if (groupAlive(child.pid))
              await signalProcessGroup(child.pid, 'SIGKILL').catch(() => {});
          }
          await settled;
        })()),
    };
  };
}

function makePng(width: number, height: number): Buffer {
  const image = new PNG({ width, height });
  image.data.fill(200);
  return PNG.sync.write(image);
}

const toolCallMsg = (
  name: string,
  args: Record<string, unknown>,
  id: string = crypto.randomUUID(),
): Message => ({
  id: crypto.randomUUID(),
  role: 'assistant',
  content: '',
  tool_calls: [{ id, name, args }],
});

const textMsg = (content: string): Message => ({
  id: crypto.randomUUID(),
  role: 'assistant',
  content,
});

function nodeScript(dir: string, code: string, name = 'prog.cjs'): string {
  const path = join(dir, name);
  writeFileSync(path, code);
  return `"${process.execPath}" "${path}"`;
}

type CaseInput = { case: string; [key: string]: unknown };

export async function run(
  input: unknown,
  _row: Row & { repo: string },
): Promise<unknown> {
  const req = input as CaseInput;
  switch (req.case) {
    case 'chrome-group-close': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      return withScratch(async (dir, defer) => {
        const runOne = async (finalListing: (pid: number) => string) => {
          const pidFile = join(dir, `pid-${crypto.randomUUID()}.txt`);
          const scriptPath = join(dir, `chrome-${crypto.randomUUID()}.sh`);
          const quotedPid = `'${pidFile.replaceAll("'", "'\\''")}'`;
          writeFileSync(
            scriptPath,
            `#!/bin/sh\nprintf '%s\\n' "$$" > ${quotedPid}\nexit 0\n`,
            { mode: 0o755 },
          );
          let calls = 0;
          let pid = 0;
          let release = false;
          const browser = new ChromeBrowser({
            executable: scriptPath,
            trustFile: join(dir, `trust-${crypto.randomUUID()}.json`),
            closeTimeout: 500,
            processLister: async () => {
              if (!pid) return '';
              if (release) return `${pid} Z`;
              return ++calls <= 1 ? `${pid} Ss` : finalListing(pid);
            },
          });
          await browser
            .request(
              'fixture',
              'navigate',
              { url: 'https://fixture.invalid/' },
              new AbortController().signal,
            )
            .catch(() => {});
          await until(
            () =>
              existsSync(pidFile) &&
              /^\d+\n$/.test(readFileSync(pidFile, 'utf8')),
            5000,
            'fake chrome pid',
          );
          pid = Number(readFileSync(pidFile, 'utf8').trim());
          // Wait until the exited child is gone from OS process table before mocking EPERM.
          await until(() => !groupAlive(pid), 5000, 'fake chrome exit');
          const origKill = process.kill;
          const signals: number[] = [];
          process.kill = ((
            target: number,
            signal?: NodeJS.Signals | number,
          ) => {
            if (target === -pid) {
              signals.push(target);
              throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
            }
            return origKill.call(process, target, signal);
          }) as typeof process.kill;
          defer(() => {
            process.kill = origKill;
          });
          let firstError: string | null = null;
          let retryError: string | null = null;
          try {
            await browser.close();
          } catch (error) {
            firstError = (error as Error).message;
            try {
              await browser.close();
            } catch (retryErr) {
              retryError = (retryErr as Error).message;
            }
            // Release cleanly so nothing stays open.
            release = true;
            process.kill = origKill;
            await browser.close().catch(() => {});
          } finally {
            process.kill = origKill;
          }
          return {
            ok: firstError === null,
            error: firstError,
            retryError,
            signaled: signals.length > 0,
          };
        };

        const exiting = await runOne((pid) => `${pid} ?E\n${pid} Z`);
        const zombie = await runOne((pid) => `${pid} Z`);
        const running = await runOne((pid) => `${pid} Ss`);
        return { exiting, zombie, running };
      });
    }

    case 'chrome-handoff-preflight':
      return withScratch(async (dir, defer) => {
        const browser = new ChromeBrowser({
          executable: join(dir, 'no-such-chrome'),
          trustFile: join(dir, 'trust.json'),
        });
        defer(() => browser.close());
        try {
          await browser.request(
            'fixture',
            'handoff',
            { reason: 'sign in' },
            new AbortController().signal,
          );
          return { rejected: false, message: '' };
        } catch (error) {
          return { rejected: true, message: (error as Error).message };
        }
      });

    case 'browser-delete-after-tabs':
      return withScratch(async (dir, defer) => {
        const workspace = join(dir, 'ws');
        const home = join(dir, 'home');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(home, { recursive: true });
        const page = [
          '### Page',
          'tab t1 · "virtual services" · https://device.lan/vs',
          '### Snapshot',
          '| vs3 | [e4] checkbox |',
          '[e5] button "删除"',
          '[e6] button "添加"',
        ].join('\n');
        const requests: string[] = [];
        const port: BrowserPort = {
          async request(_session, action, args) {
            requests.push(
              `${action} ${String(args.ref ?? args.url ?? '')}`.trim(),
            );
            if (action === 'tabs')
              return {
                text: '### Tabs\n- t1 (shown) "virtual services"',
                origin: 'https://device.lan',
              };
            const text =
              action === 'click' && args.ref === 'e5'
                ? `Clicked e5 button "删除". It opened dialog d1.\n${page}\n### Dialogs waiting\n- [d1] confirm · tab t1 · from https://device.lan: "确定删除选中的虚拟服务吗？" → browser_dialog`
                : `${action} done\n${page}`;
            return { text, origin: 'https://device.lan' };
          },
        };
        const step = (
          id: string,
          name: string,
          args: Record<string, unknown>,
        ) => ({
          message: {
            id,
            role: 'assistant' as const,
            content: '',
            tool_calls: [{ id, name, args }],
          },
        });
        const model = new ScriptedModel([
          step('open', 'browser_navigate', { url: 'https://device.lan/vs' }),
          step('select', 'browser_click', { ref: 'e4', element: 'vs3' }),
          step('tabs', 'browser_tabs', { action: 'list' }),
          step('delete', 'browser_click', {
            ref: 'e5',
            element: 'the button',
          }),
          step('confirm', 'browser_dialog', { accept: true }),
          step('add', 'browser_click', { ref: 'e6', element: '添加' }),
          step('again', 'browser_click', { ref: 'e5', element: '删除' }),
          { message: { id: 'done', role: 'assistant', content: 'done' } },
          step('auto-delete', 'browser_click', { ref: 'e5', element: '删除' }),
          step('auto-confirm', 'browser_dialog', { accept: true }),
          { message: { id: 'auto-done', role: 'assistant', content: 'done' } },
        ]);
        const asked: { id: string; deletes: unknown; verdict: string }[] = [];
        const runtime = new AgentRuntime(
          isolated(dir, {
            workspace,
            home,
            settings: trustFolder(defaultSettings(), workspace),
            model,
            extraTools: browserTools(port),
            approve: async (call) => {
              const review = runtime.policy.review(call.name, call.args);
              asked.push({
                id: call.id,
                deletes: call.args.deletes ?? null,
                verdict: review.verdict,
              });
              return review.verdict === 'ASK_FORCED' ? 'approve' : 'always';
            },
          }),
        );
        defer(() => runtime.close());
        await runtime.harness.run('remove vs3');
        runtime.policy.setMode(runtime.session.id, 'auto');
        await runtime.harness.run('remove it again');
        const click = runtime.allTools.find(
          (tool) => tool.name === 'browser_click',
        )!;
        return {
          asked,
          requests,
          deletesInSchema:
            'deletes' in
            (click.parameters as { properties: Record<string, unknown> })
              .properties,
        };
      });

    case 'read-offload-with-backend':
      return withScratch(async (dir) => {
        const workspace = join(dir, 'ws');
        const offload = join(dir, 'offload');
        const outside = join(dir, 'outside');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(join(offload, 'large_tool_results'), { recursive: true });
        mkdirSync(join(offload, 'background_jobs', 'j1'), { recursive: true });
        mkdirSync(outside, { recursive: true });
        writeFileSync(join(offload, 'large_tool_results', 'r1.txt'), 'large\n');
        writeFileSync(
          join(offload, 'background_jobs', 'j1', 'output'),
          'job\n',
        );
        writeFileSync(join(outside, 'other.txt'), 'other\n');
        const backend: FileMutations = {
          authorize(path) {
            throw Error(`external file grant is missing or revoked: ${path}`);
          },
          async read(path) {
            throw Error(`backend read ${path}`);
          },
          async apply() {
            throw Error('no writes');
          },
        };
        const tools = buildTools(new Sandbox(workspace, offload), {
          fileMutations: backend,
        });
        const read = tools.find((entry) => entry.name === 'read_file')!;
        const context: ToolContext = {
          sessionId: 's',
          signal: new AbortController().signal,
        };
        const large = String(
          await read.run({ file_path: '/large_tool_results/r1.txt' }, context),
        );
        const job = String(
          await read.run({ file_path: '/background_jobs/j1/output' }, context),
        );
        let outsideError = '';
        try {
          await read.run({ file_path: join(outside, 'other.txt') }, context);
        } catch (error) {
          outsideError = (error as Error).message;
        }
        return { large, job, outsideError };
      });

    case 'edit-dollar-signs':
      return withScratch(async (dir) => {
        const line = 'grep -c \'READY$\' log; echo "$&" $` $$ $1 $<name>';
        const results: Record<string, { first: string; second: string }> = {};
        for (const native of [false, true]) {
          const workspace = join(dir, native ? 'native' : 'local');
          mkdirSync(workspace, { recursive: true });
          const path = join(workspace, 'plan.json');
          const backend: FileMutations = {
            async read(target) {
              return {
                path: target,
                content: readFileSync(target, 'utf8'),
                revision: 'v1',
              };
            },
            async apply(changes) {
              for (const change of changes)
                writeFileSync(change.path, change.content!);
            },
          };
          const tools = buildTools(
            new Sandbox(workspace),
            native ? { fileMutations: backend } : {},
          );
          const context: ToolContext = {
            signal: new AbortController().signal,
            sessionId: 's',
          };
          const call = (name: string, args: Record<string, unknown>) =>
            tools
              .find((tool) => tool.name === name)!
              .run({ file_path: 'plan.json', ...args }, context);
          writeFileSync(path, 'first\nCHECK\nX and X\nlast\n');
          await call('read_file', {});
          await call('edit_file', { old_string: 'CHECK', new_string: line });
          const first = readFileSync(path, 'utf8');
          await call('edit_file', {
            old_string: 'X',
            new_string: "$'",
            replace_all: true,
          });
          const second = readFileSync(path, 'utf8');
          results[native ? 'native' : 'local'] = { first, second };
        }
        return results;
      });

    case 'quiet-schema-validator': {
      const captured: string[] = [];
      const origWarn = console.warn;
      const origErr = console.error;
      const origLog = console.log;
      const origOutWrite = process.stdout.write.bind(process.stdout);
      const origErrWrite = process.stderr.write.bind(process.stderr);
      const tap =
        (tag: string) =>
        (chunk: string | Uint8Array): boolean => {
          captured.push(`${tag}:${String(chunk)}`);
          return true;
        };
      console.warn = (...args: unknown[]) =>
        captured.push(`warn:${args.join(' ')}`);
      console.error = (...args: unknown[]) =>
        captured.push(`error:${args.join(' ')}`);
      console.log = (...args: unknown[]) =>
        captured.push(`log:${args.join(' ')}`);
      process.stdout.write = tap('stdout') as typeof process.stdout.write;
      process.stderr.write = tap('stderr') as typeof process.stderr.write;
      try {
        const validator = new QuietJsonSchemaValidator();
        const check = validator.getValidator({
          type: 'object',
          properties: {
            a: { type: 'string', format: 'uri' },
            b: { type: 'string', format: 'x-unknown' },
          },
        } as never);
        const good = check({ a: 'https://192.0.2.10', b: 'anything' }).valid;
        const bad = check({ a: 'no' }).valid;
        return { output: captured.join('\n'), good, bad };
      } finally {
        console.warn = origWarn;
        console.error = origErr;
        console.log = origLog;
        process.stdout.write = origOutWrite;
        process.stderr.write = origErrWrite;
      }
    }

    case 'grep-patterns':
      return withScratch(async (dir) => {
        const proj = join(dir, 'proj');
        const logDir = join(dir, 'log');
        mkdirSync(logDir, { recursive: true });
        writeGrepProject(proj);
        writeFileSync(
          join(logDir, 'app.log'),
          'timeout reached\ndeadline passed\nlog: an Error\nTIMEOUT\nlog.*Error\na[bc]d\n',
        );
        const runLog = makeGrepRunner(logDir);
        const lines = async (pattern: string) =>
          [
            ...(
              await runLog({ pattern, output_mode: 'content', path: 'app.log' })
            ).matchAll(/^ {2}(\d+): /gm),
          ].map((match) => Number(match[1]));
        const runProj = makeGrepRunner(proj);
        return {
          alt: await lines('timeout|deadline'),
          literalWins: await lines('log.*Error'),
          wildcard: await lines('log.*an.*Error'),
          bracketsLiteral: await lines('a[bc]d'),
          unsupportedRegex: await lines('t[a-z]+t'),
          projectAlt: await runProj({
            pattern: 'const.*= 2|nothing',
            output_mode: 'content',
          }),
        };
      });

    case 'grep-not-searched':
      return withScratch(async (dir) => {
        const single = join(dir, 'single');
        const folder = join(dir, 'folder');
        mkdirSync(single, { recursive: true });
        mkdirSync(folder, { recursive: true });
        const runSingle = makeGrepRunner(single);
        writeFileSync(
          join(single, 'big.log'),
          Buffer.alloc(10 * 1024 * 1024 + 1, 0x78),
        );
        writeFileSync(
          join(single, 'gbk.txt'),
          Buffer.from([0x6e, 0x65, 0x65, 0x64, 0xb4, 0xed, 0x0a]),
        );
        writeFileSync(join(single, 'image.bin'), Buffer.from('need\0binary'));
        writeFileSync(join(single, '.env'), 'need=secret\n');
        writeFileSync(join(single, 'plain.txt'), 'nothing\n');
        const byFile = {
          big: await runSingle({ pattern: 'need', path: 'big.log' }),
          gbk: await runSingle({ pattern: 'need', path: 'gbk.txt' }),
          bin: await runSingle({ pattern: 'need', path: 'image.bin' }),
          env: await runSingle({ pattern: 'need', path: '.env' }),
          missing: await runSingle({ pattern: 'need', path: 'no/such.txt' }),
          plain: await runSingle({ pattern: 'need', path: 'plain.txt' }),
        };
        writeFileSync(join(folder, 'top.txt'), 'needle here\n');
        writeFileSync(
          join(folder, 'big.txt'),
          Buffer.concat([
            Buffer.alloc(10 * 1024 * 1024, 0x78),
            Buffer.from('needle\n'),
          ]),
        );
        writeFileSync(
          join(folder, 'gbk.txt'),
          Buffer.concat([Buffer.from('needle '), Buffer.from([0xff, 0xfe])]),
        );
        const folderAnswer = await makeGrepRunner(folder)({
          pattern: 'needle',
        });
        return { byFile, folderAnswer };
      });

    case 'grep-paths-readable':
      return withScratch(async (dir) => {
        const root = join(dir, 'proj');
        const own = join(dir, 'own');
        writeGrepProject(root);
        mkdirSync(join(own, 'large_tool_results'), { recursive: true });
        writeFileSync(
          join(own, 'large_tool_results', 'r1'),
          'needle in a result\n',
        );
        const tools = buildTools(new Sandbox(root, own));
        const context: ToolContext = {
          signal: new AbortController().signal,
          sessionId: 'test',
        };
        const call = async (name: string, args: Record<string, unknown>) =>
          String(
            await tools.find((tool) => tool.name === name)!.run(args, context),
          );
        const paths = [
          ...(await call('grep', { pattern: 'needle' })).split('\n'),
          await call('grep', {
            pattern: 'needle',
            path: '/large_tool_results',
          }),
        ];
        const allReadable = [];
        for (const path of paths)
          allReadable.push(
            (await call('read_file', { path })).includes('needle'),
          );
        return { paths, allReadable };
      });

    case 'grep-scratch-readable':
      return withScratch(async (dir) => {
        const root = join(dir, 'proj');
        const data = join(dir, 'data');
        writeGrepProject(root);
        const folder = join(data, 'scratch', 'run');
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, 'notes.txt'), 'needle in a note\n');
        const tools = buildTools(new Sandbox(root, data));
        const context: ToolContext = {
          signal: new AbortController().signal,
          sessionId: 'test',
        };
        const call = async (name: string, args: Record<string, unknown>) =>
          String(
            await tools.find((tool) => tool.name === name)!.run(args, context),
          );
        const path = await call('grep', { pattern: 'needle', path: folder });
        const content = await call('read_file', { path });
        return { content };
      });

    case 'grep-case-note':
      return withScratch(async (dir) => {
        const root = join(dir, 'ws');
        mkdirSync(root, { recursive: true });
        writeFileSync(
          join(root, 'list.txt'),
          'HTTP3-Quic listener\nQuic again\nplain\n',
        );
        writeFileSync(join(root, 'more.txt'), 'about quIC\r\n');
        writeFileSync(join(root, '.env'), 'QUIC=secret\n');
        writeFileSync(
          join(root, 'gbk.txt'),
          Buffer.from([0x71, 0x75, 0x69, 0x63, 0xb4, 0xed, 0x0a]),
        );
        const run = makeGrepRunner(root);
        const note = async (args: Record<string, unknown>) =>
          /Note: the search is case-sensitive\. .*/.exec(
            await run(args),
          )?.[0] ?? '';
        return {
          glob: await note({ pattern: 'QUIC', glob: '*.txt' }),
          found: await note({ pattern: 'Quic', glob: '*.txt' }),
          absent: await note({ pattern: 'NOMATCH', glob: '*.txt' }),
        };
      });

    case 'key-folder-classify':
      return withScratch(async (dir) => {
        const workspace = join(dir, 'work');
        const keysDir = join(dir, 'run-keys');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(keysDir, { recursive: true });
        const keys = new KeyFolder(() => keysDir, DEFAULT_CREDENTIAL_FILES);
        const generate =
          'openssl req -x509 -newkey rsa:2048 -days 1 -nodes -subj /CN=t';
        const verdict = (cmd: string) => {
          const r = classifyCommand(
            cmd,
            DEFAULT_CREDENTIAL_FILES,
            0,
            process.platform,
            keys,
          );
          return { verdict: r.verdict, reason: r.reason };
        };
        return {
          ownGenerate: verdict(
            `${generate} -keyout ${keysDir}/key.pem -out ${keysDir}/c.pem 2>/dev/null && cat ${keysDir}/c.pem ${keysDir}/key.pem > ${keysDir}/both.pem`,
          ),
          relativeKey: verdict('cat key.pem'),
          cdAndCat: verdict(`cd ${keysDir}; cat both.pem`),
          copyOut: verdict(`KEY=${keysDir}/key.pem; cp "$KEY" ${workspace}/`),
          installOut: verdict(
            `install -m 600 -o $(id -u) ${keysDir}/key.pem ${workspace}/`,
          ),
          parentEscape: verdict(`cat ${keysDir}/../key.pem`),
          mixedFiles: verdict(
            `FILES="${keysDir}/c.pem ${workspace}/key.pem"; cat $FILES`,
          ),
          envInKeys: verdict(`cat ${keysDir}/.env`),
        };
      });

    case 'attach-prompt-scale':
      return withScratch(async (dir) => {
        const workspace = join(dir, 'ws');
        const other = join(dir, 'other');
        mkdirSync(workspace, { recursive: true });
        mkdirSync(other, { recursive: true });
        const large = join(other, 'large shot.png');
        writeFileSync(large, makePng(3000, 2000));
        writeFileSync(join(workspace, 'small.png'), makePng(40, 30));
        const res = await attachPrompt(
          `${mention(large)} and @small.png`,
          workspace,
          new AbortController().signal,
          () => true,
        );
        const sizes = (res.message.attachments ?? []).map((item) => {
          const img = PNG.sync.read(Buffer.from(item.data, 'base64'));
          return {
            width: img.width,
            height: img.height,
            pixels: img.width * img.height,
          };
        });
        return { sizes, content: res.message.content };
      });

    case 'file-identity':
      return withScratch(async (dir) => {
        const path = join(dir, 'AGENTS.md');
        writeFileSync(path, 'instructions');
        const stat = statSync(path, { bigint: true });
        return {
          matchesStat: fileIdentity(path) === `${stat.dev}:${stat.ino}`,
          bigIdsDistinct: `${0x0021000000001234n}` !== `${0x0021000000001235n}`,
        };
      });

    case 'mentions-complete-cache':
      return withScratch(async (dir) => {
        const root = join(dir, 'proj');
        mkdirSync(join(root, 'a', 'Deep one'), { recursive: true });
        mkdirSync(join(root, 'node_modules', 'x'), { recursive: true });
        mkdirSync(join(root, '.hidden'), { recursive: true });
        for (const path of [
          'a/View.ts',
          'a/Deep one/view.test.ts',
          'a/Deep one/overview.md',
          'node_modules/x/view.js',
          '.hidden/view.txt',
        ])
          writeFileSync(join(root, path), '');
        let now = 0;
        const walk = new FileWalk(() => now);
        const norm = (list: string[]) =>
          list.map((p) => p.replaceAll('\\', '/'));
        const initial = norm(complete('view', root, 20, walk));
        const sameWithoutWalk =
          JSON.stringify(complete('view', root, 2)) ===
          JSON.stringify(complete('view', root, 2, walk));
        writeFileSync(join(root, 'a', 'review.md'), '');
        rmSync(join(root, 'a', 'Deep one', 'overview.md'));
        now = 1999;
        const at1999 = norm(complete('VIEW', root, 20, walk));
        now = 2000;
        const at2000 = norm(complete('view', root, 20, walk));
        const subfolder = norm(complete('view', join(root, 'a'), 20, walk));
        return { initial, sameWithoutWalk, at1999, at2000, subfolder };
      });

    case 'mentions-complete-unreadable': {
      if (!permissionsHold) return { skipped: 'permissions-do-not-hold' };
      return withScratch(async (dir, defer) => {
        const root = join(dir, 'proj');
        mkdirSync(join(root, 'locked'), { recursive: true });
        mkdirSync(join(root, 'open'), { recursive: true });
        writeFileSync(join(root, 'open', 'widget.ts'), '');
        chmodSync(join(root, 'locked'), 0);
        defer(() => chmodSync(join(root, 'locked'), 0o700));
        let readable = true;
        try {
          readdirSync(join(root, 'locked'));
        } catch {
          readable = false;
        }
        if (readable) return { skipped: 'account-reads-all' };
        return {
          open: complete('widget', root).map((p) => p.replaceAll('\\', '/')),
          gone: complete('widget', join(root, 'gone')),
        };
      });
    }

    case 'decode-output': {
      const bytes = req.utf8
        ? Buffer.from(String(req.utf8), 'utf8')
        : Buffer.from(String(req.hex), 'hex');
      const start = typeof req.start === 'number' ? req.start : 0;
      const end = typeof req.end === 'number' ? req.end : bytes.length;
      const slice = bytes.subarray(start, end);
      const options = (req.options ?? {}) as Parameters<typeof decodeOutput>[1];
      return decodeOutput(slice, options);
    }

    case 'plan-folder':
      return withScratch(async (dir) => {
        const runOne = async (desktop: boolean) => {
          const workspace = join(dir, desktop ? 'ws-d' : 'ws-t');
          const offload = join(dir, desktop ? 'off-d' : 'off-t');
          mkdirSync(workspace, { recursive: true });
          mkdirSync(offload, { recursive: true });
          const sandbox = new Sandbox(workspace, offload);
          sandbox.ownPlan = () => ({
            file: '/session_plans/own-session.md',
            path: sandbox.resolvePath('/session_plans/own-session.md'),
          });
          const backend: FileMutations = {
            authorize() {
              throw Error('the backend has no part in the plan folder');
            },
            async read() {
              throw Error('not used');
            },
            async apply() {
              throw Error('not used');
            },
          };
          const tools = buildTools(
            sandbox,
            desktop ? { fileMutations: backend } : {},
          );
          const context: ToolContext = {
            sessionId: 's',
            signal: new AbortController().signal,
          };
          const call = async (name: string, args: Record<string, unknown>) => {
            const tool = tools.find((item) => item.name === name)!;
            const ready = tool.prepare
              ? await tool.prepare(args, context)
              : tool.run;
            return ready(args, context);
          };
          const tryRefuse = async (
            name: string,
            args: Record<string, unknown>,
          ) => {
            try {
              await call(name, args);
              return '';
            } catch (error) {
              return (error as Error).message;
            }
          };
          const reviewError = await tryRefuse('write_file', {
            file_path: '/session_plans/proposal-review.md',
            content: '# Review\n',
          });
          const patchError = await tryRefuse('apply_patch', {
            patchText:
              '*** Begin Patch\n*** Add File: /session_plans/threat-proposal.md\n+# Threats\n*** End Patch',
          });
          const otherError = await tryRefuse('write_file', {
            file_path: '/session_plans/other-session.md',
            content: '# Not mine\n',
          });
          const folder = join(offload, 'session_plans');
          const noneWritten =
            !existsSync(join(folder, 'proposal-review.md')) &&
            !existsSync(join(folder, 'threat-proposal.md')) &&
            !existsSync(join(folder, 'other-session.md'));
          await call('write_file', {
            file_path: '/session_plans/own-session.md',
            content: '# Plan\n\n1. one\n',
          });
          await call('read_file', {
            file_path: '/session_plans/own-session.md',
          });
          await call('edit_file', {
            file_path: '/session_plans/own-session.md',
            old_string: '1. one',
            new_string: '1. one\n2. two',
          });
          const own = readFileSync(join(folder, 'own-session.md'), 'utf8');
          return { reviewError, patchError, otherError, noneWritten, own };
        };
        return { terminal: await runOne(false), desktop: await runOne(true) };
      });

    case 'private-command': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      return withScratch(async (dir) => {
        const execPriv = async (args: string[], inputStr: string) => {
          const stdio: StdioOptions = ['ignore', 'pipe', 'pipe', 'pipe'];
          const child = spawn('/bin/sh', args, { cwd: dir, stdio });
          givePrivately(child, inputStr);
          let out = '';
          let err = '';
          child.stdout!.on('data', (chunk) => (out += chunk));
          child.stderr!.on('data', (chunk) => (err += chunk));
          return new Promise<{
            out: string;
            err: string;
            code: number | null;
          }>((resolveRun, rejectRun) => {
            child.once('error', rejectRun);
            child.once('close', (code) => resolveRun({ out, err, code }));
          });
        };
        const secret = 'q9z8-x7w6-v5u4-synthetic';
        const marker = join(dir, 'marker');
        const whole = privateCommand(`echo '${secret}'; exit 3`);
        const wholeRes = await execPriv(whole.args, whole.input);
        const guarded = privateCommand(`echo started > "${marker}"; echo end`);
        const cutRes = await execPriv(guarded.args, guarded.input.slice(0, -1));
        let nulError = '';
        try {
          privateCommand('echo a\0b');
        } catch (error) {
          nulError = (error as Error).message;
        }
        return {
          argsHideSecret: !whole.args.join(' ').includes(secret),
          wholeOut: wholeRes.out,
          wholeCode: wholeRes.code,
          cutCode: cutRes.code,
          cutErr: cutRes.err,
          markerCreated: existsSync(marker),
          nulError,
        };
      });
    }

    case 'screenshot-win32-no-csc':
      return withScratch(async (dir) => {
        const commands: string[] = [];
        let errorMsg = '';
        try {
          await takeScreenshot({
            app: 'figma',
            target: join(dir, 'shot.png'),
            platform: 'win32',
            env: {},
            run: async (_command, args) => {
              commands.push(args.at(-1)!);
              return { code: 0, stdout: Buffer.from('apps:explorer\r\n') };
            },
          });
        } catch (error) {
          errorMsg = (error as Error).message;
        }
        const cmd = commands[0] ?? '';
        return {
          errorMsg,
          usesAddType: /Add-Type\s+-(TypeDefinition|MemberDefinition)/i.test(
            cmd,
          ),
          hasDefinePInvoke: cmd.includes('DefinePInvokeMethod'),
        };
      });

    case 'screenshot-win32-dpi':
      return withScratch(async (dir) => {
        const commands: string[] = [];
        let errorMsg = '';
        try {
          await takeScreenshot({
            app: 'legacy',
            target: join(dir, 'shot.png'),
            platform: 'win32',
            env: {},
            run: async (_command, args) => {
              commands.push(args.at(-1)!);
              return { code: 0, stdout: Buffer.from('apps:explorer\r\n') };
            },
          });
        } catch (error) {
          errorMsg = (error as Error).message;
        }
        const cmd = commands[0] ?? '';
        const windowBranch = cmd.split('} else {')[0] ?? '';
        const steps = [
          '$window::SetThreadDpiAwarenessContext($window::GetWindowDpiAwarenessContext($found.MainWindowHandle))',
          '$window::GetWindowRect($found.MainWindowHandle, $rect)',
          'New-Object Drawing.Bitmap ($rect[2] - $rect[0]), ($rect[3] - $rect[1])',
          '$window::PrintWindow($found.MainWindowHandle, $dc, 2)',
        ].map((step) => windowBranch.indexOf(step));
        return {
          errorMsg,
          allPresent: steps.every((at) => at >= 0),
          inOrder: steps.every((at, idx) => idx === 0 || at > steps[idx - 1]!),
        };
      });

    case 'tool-compat-format': {
      const warned: unknown[] = [];
      const origWarn = console.warn;
      console.warn = (...args: unknown[]) => warned.push(args);
      try {
        const tool: Tool = {
          name: 'synthetic_since',
          description: '',
          effect: 'read',
          parameters: {
            type: 'object',
            properties: {
              query: {
                anyOf: [
                  {
                    type: 'object',
                    properties: {
                      since: { type: 'string', format: 'date-time' },
                    },
                  },
                  { type: 'null' },
                ],
              },
            },
          },
          run: async () => 'ok',
        };
        const prepared = prepareToolCall(
          {
            id: 'since',
            name: 'synthetic_since',
            args: { query: { since: 'yesterday' } },
          },
          [tool],
        );
        return { args: prepared.call.args, warnings: warned.length };
      } finally {
        console.warn = origWarn;
      }
    }

    case 'sandbox-resolve-path': {
      const slashes = (path: string) => path.replaceAll('\\', '/');
      const box = new Sandbox('/workspace/tui-proj');
      const outside = slashes(box.resolvePath('/srv/data/file.txt'));
      const rel = slashes(box.resolvePath('notes.txt'));
      return {
        outsideNotPrefixed: !outside.includes('/workspace'),
        outsideEndsWith: outside.endsWith('/srv/data/file.txt'),
        relativeUnderWorkspace: rel.endsWith('tui-proj/notes.txt'),
      };
    }

    case 'files-under-concurrent':
      return withScratch(async (dir) => {
        const exported = folderWalk as Record<string, unknown>;
        const limitsRemoved =
          exported.WALK_LIMITS === undefined &&
          exported.MAX_CONCURRENT_WALKS === undefined &&
          exported.acquireWalkSlot === undefined &&
          exported.releaseWalkSlot === undefined;
        for (let d = 0; d < 20; d++) {
          const sub = join(dir, `d${d}`);
          mkdirSync(sub);
          for (let f = 0; f < 50; f++)
            writeFileSync(join(sub, `f${f}.txt`), 'x');
        }
        // In a process of its own, whose main thread counts the folders it reads from before the walk is loaded; a
        // worker has functions of its own
        const walk = new URL('../../../src/folder_walk.ts', import.meta.url);
        const script = `
          import fs from 'node:fs';
          import { syncBuiltinESMExports } from 'node:module';
          const dir = ${JSON.stringify(dir)};
          let here = 0;
          for (const [owner, name] of [[fs, 'readdir'], [fs, 'readdirSync'], [fs.promises, 'readdir']]) {
            const read = owner[name];
            owner[name] = (path, ...rest) => {
              if (String(path).startsWith(dir)) here++;
              return read.call(owner, path, ...rest);
            };
          }
          syncBuiltinESMExports();
          const { filesUnder } = await import(${JSON.stringify(walk.href)});
          const { signal } = new AbortController();
          const walks = await Promise.all(
            Array.from({ length: 12 }, () => filesUnder('**/*', dir, signal, true)),
          );
          console.log(JSON.stringify({
            allCount1000: walks.every((w) => w.files.length === 1000),
            noneStopped: walks.every((w) => !w.stopped),
            foldersReadOnTheMainThread: here,
          }));`;
        const { stdout } = await execAsync(process.execPath, [
          '--import',
          import.meta.resolve('tsx'),
          '--input-type=module',
          '-e',
          script,
        ]);
        return { limitsRemoved, ...(JSON.parse(stdout) as object) };
      });

    case 'workspace-folder-states':
      return withScratch(async (dir, defer) => {
        const makeLayout = () => {
          const sub = join(dir, crypto.randomUUID());
          const home = join(sub, 'home');
          const workspace = join(sub, 'parent', 'project');
          mkdirSync(home, { recursive: true });
          mkdirSync(workspace, { recursive: true });
          writeFileSync(join(workspace, 'a.txt'), 'hello one\n');
          return { sub, home, workspace };
        };
        const d0 = makeLayout();
        const there = folderProblem(d0.workspace) ?? null;
        let unreadable: string | null = null;
        if (permissionsHold) {
          chmodSync(d0.workspace, 0o000);
          try {
            unreadable = folderProblem(d0.workspace) ?? null;
          } finally {
            chmodSync(d0.workspace, 0o700);
          }
        }
        renameSync(d0.workspace, `${d0.workspace}-moved`);
        const missing = folderProblem(d0.workspace) ?? null;
        writeFileSync(d0.workspace, 'a file now');
        const notAFolder = folderProblem(d0.workspace) ?? null;

        const open = (
          dirs: ReturnType<typeof makeLayout>,
          replies: (Message | { message: Message; before: () => void })[],
        ) => {
          const steps = replies.map((reply) =>
            'message' in reply ? reply : { message: reply, before: undefined },
          );
          const model = new ScriptedModel(
            steps.map(({ message }) => ({ message })),
          );
          const origComplete = model.complete.bind(model);
          let turn = 0;
          model.complete = (...args: Parameters<typeof origComplete>) => {
            steps[turn++]?.before?.();
            return origComplete(...args);
          };
          const runtime = new AgentRuntime(
            isolated(dirs.sub, {
              workspace: dirs.workspace,
              home: dirs.home,
              userHome: join(dirs.sub, 'user'),
              settings: trustFolder(
                { ...defaultSettings(), mcpServers: {} },
                dirs.workspace,
              ),
              model,
            }),
          );
          defer(() => runtime.close());
          runtime.policy.setYolo(runtime.session.id, true);
          return runtime;
        };
        const answers = (runtime: AgentRuntime) =>
          runtime.store
            .messages(runtime.session.id)
            .filter((m) => m.role === 'tool')
            .map((m) => m.content);

        // Missing folder: commands and searches say so, never "no matches"
        const d1 = makeLayout();
        const r1 = open(d1, [
          toolCallMsg('read_file', { file_path: 'a.txt' }),
          {
            message: toolCallMsg('execute', { command: 'echo ran' }),
            before: () =>
              rmSync(d1.workspace, { recursive: true, force: true }),
          },
          toolCallMsg('execute', { command: 'echo ran', background: true }),
          toolCallMsg('grep', { pattern: 'hello' }),
          toolCallMsg('glob', { pattern: '**/*' }),
          toolCallMsg('ls', { path: '.' }),
          toolCallMsg('read_file', { file_path: 'a.txt' }),
          toolCallMsg('edit_file', {
            file_path: 'a.txt',
            old_string: 'one',
            new_string: 'two',
          }),
          toolCallMsg('delete', { file_path: 'a.txt' }),
          textMsg('done'),
        ]);
        await r1.harness.run('look around');
        const [_firstRead, ...missingAnswers] = answers(r1);
        const missingNamedAll = missingAnswers.every((a) =>
          a.includes(`The workspace folder ${d1.workspace} no longer exists`),
        );
        const missingCommandsNotRun = missingAnswers
          .slice(0, 2)
          .every((a) => a.includes('The command was not run.'));

        // write_file and apply_patch recreate a missing folder once
        const recreateOk: boolean[] = [];
        for (const [name, args, second] of [
          [
            'write_file',
            { file_path: 'sub/b.txt', content: 'new' },
            { file_path: 'c.txt', content: 'new' },
          ],
          [
            'apply_patch',
            {
              patchText:
                '*** Begin Patch\n*** Add File: sub/b.txt\n+new\n*** End Patch',
            },
            {
              patchText:
                '*** Begin Patch\n*** Add File: c.txt\n+new\n*** End Patch',
            },
          ],
        ] as const) {
          const d2 = makeLayout();
          const r2 = open(d2, [
            {
              message: toolCallMsg(name, args),
              before: () =>
                rmSync(d2.workspace, { recursive: true, force: true }),
            },
            toolCallMsg('execute', { command: 'echo ran' }),
            toolCallMsg(name, second),
            textMsg('done'),
          ]);
          await r2.harness.run('write');
          const [wrote, ran, again] = answers(r2);
          recreateOk.push(
            Boolean(
              wrote?.includes('no longer existed. This write created it again'),
            ) &&
              /^ran\s/.test(ran ?? '') &&
              !again?.includes('created it again') &&
              readFileSync(
                join(d2.workspace, 'sub', 'b.txt'),
                'utf8',
              ).trim() === 'new',
          );
        }

        // Replaced by a file
        const d3 = makeLayout();
        const r3 = open(d3, [
          {
            message: toolCallMsg('execute', { command: 'echo ran' }),
            before: () => {
              rmSync(d3.workspace, { recursive: true });
              writeFileSync(d3.workspace, 'a file now');
            },
          },
          toolCallMsg('write_file', { file_path: 'b.txt', content: 'x' }),
          toolCallMsg('grep', { pattern: 'hello' }),
          textMsg('done'),
        ]);
        await r3.harness.run('work');
        const fileNamedAll = answers(r3).every((a) =>
          a.includes('is not a folder any more: a file has its name'),
        );

        return {
          there,
          unreadable: permissionsHold ? unreadable : 'unreadable',
          missing,
          notAFolder,
          missingNamedAll,
          missingCommandsNotRun,
          recreateOk,
          fileNamedAll,
          fileUnchanged: readFileSync(d3.workspace, 'utf8') === 'a file now',
        };
      });

    case 'sandbox-makes-folder':
      return withScratch(async (dir) => {
        const workspace = join(dir, 'ws');
        mkdirSync(workspace, { recursive: true });
        const sandbox = new Sandbox(workspace);
        const exists = sandbox.makesFolder(join(workspace, 'b.txt'));
        rmSync(workspace, { recursive: true });
        const deleted = sandbox.makesFolder(join(workspace, 'b.txt'));
        const outside = sandbox.makesFolder(join(dir, 'b.txt'));
        writeFileSync(workspace, 'a file now');
        let fileError = '';
        try {
          sandbox.makesFolder(join(workspace, 'b.txt'));
        } catch (error) {
          fileError = (error as Error).message;
        }
        return { exists, deleted, outside, fileError };
      });

    case 'watch-abortable': {
      const unhandled: unknown[] = [];
      const note = (reason: unknown): void => void unhandled.push(reason);
      process.on('unhandledRejection', note);
      try {
        const runAbort = async (preAborted: boolean, msg: string) => {
          let fail!: (error: Error) => void;
          const work = new Promise<never>(
            (_resolve, reject) => (fail = reject),
          );
          let reason = '';
          if (preAborted) {
            try {
              await abortable(work, AbortSignal.abort(new Error(msg)));
            } catch (error) {
              reason = (error as Error).message;
            }
          } else {
            const ac = new AbortController();
            const waiting = abortable(work, ac.signal);
            ac.abort(new Error(msg));
            try {
              await waiting;
            } catch (error) {
              reason = (error as Error).message;
            }
          }
          fail(new Error('late failure'));
          await settle();
          return reason;
        };
        const after = await runAbort(false, 'stopped');
        const before = await runAbort(true, 'stopped before');
        return { after, before, unhandledCount: unhandled.length };
      } finally {
        process.off('unhandledRejection', note);
      }
    }

    case 'job-background-secrets':
      return withScratch(async (dir, defer) => {
        const value = 'private-job-value';
        const checks: Record<string, unknown> = {};
        for (const useTransport of [false, true]) {
          const root = join(dir, useTransport ? 'with' : 'without');
          mkdirSync(root, { recursive: true });
          saveSecret(root, 'JOB_TOKEN', value);
          saveSecret(root, 'LAB_PASSWORD', 'admin');
          const waits = `"${process.execPath}" -e "setTimeout(()=>{},5000)"`;
          const written: Record<
            string,
            { command: string; description?: string }
          > = {
            plain: { command: `${waits} %JOB_TOKEN%` },
            named: {
              command: `${waits} "%JOB_TOKEN%"`,
              description: 'Ask with %JOB_TOKEN%',
            },
            login: { command: `${waits} admin %LAB_PASSWORD%` },
          };
          const poll = (id: string) => ({
            message: {
              id,
              role: 'assistant' as const,
              content: '',
              tool_calls: [{ id, name: 'list_jobs', args: {} }],
            },
          });
          const model = new ScriptedModel([
            {
              message: {
                id: 'start',
                role: 'assistant',
                content: '',
                tool_calls: Object.entries(written).map(([id, args]) => ({
                  id,
                  name: 'execute',
                  args: { ...args, background: true },
                })),
              },
            },
            poll('once'),
            poll('twice'),
            { message: { id: 'done', role: 'assistant', content: 'started' } },
          ]);
          const runtime = new AgentRuntime(
            isolated(root, {
              workspace: root,
              home: root,
              settings: defaultSettings(),
              model,
              headless: true,
              ...(useTransport ? { commandLauncher: pipeLauncher() } : {}),
            }),
          );
          defer(() => runtime.close());
          const events: unknown[] = [];
          runtime.bus.subscribe((event) => events.push(event));
          runtime.policy.setYolo(runtime.session.id, true);
          await runtime.harness.run('sign in as admin and ask');
          const jobs = runtime.jobs.list(runtime.session.id);
          const fieldsMatch = Object.entries(written).every(([id, args]) => {
            const job = jobs.find((item) => item.origin?.toolCallId === id);
            return (
              job?.command === args.command &&
              job?.title === (args.description ?? args.command).slice(0, 160)
            );
          });
          const reminder = String(
            model.requests
              .at(-1)!
              .messages.find((m) => m.internal === 'job_poll_reminder')
              ?.content ?? '',
          );
          const everything = JSON.stringify([
            jobs,
            events,
            model.requests,
            runtime.store.messages(runtime.session.id),
          ]);
          await runtime.close();
          checks[useTransport ? 'withTransport' : 'withoutTransport'] = {
            fieldsMatch,
            reminderHasPlaceholders: /%JOB_TOKEN%.*%LAB_PASSWORD%/s.test(
              reminder,
            ),
            leakedValue: everything.includes(value),
            leakedPassword: everything.includes('admin admin'),
          };
        }
        return checks;
      });

    case 'job-background-title':
      return withScratch(async (dir, defer) => {
        const cmd = nodeScript(dir, 'setTimeout(() => {}, 200);');
        const plainCommand = 'echo named by its command';
        const model = new ScriptedModel([
          {
            message: {
              id: 'two-background-calls',
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'described',
                  name: 'execute',
                  args: {
                    command: cmd,
                    description: 'Wait until the build is ready',
                    background: true,
                  },
                },
                {
                  id: 'plain',
                  name: 'execute',
                  args: { command: plainCommand, background: true },
                },
              ],
            },
          },
          { message: { id: 'done', role: 'assistant', content: 'done' } },
        ]);
        const runtime = new AgentRuntime(
          isolated(dir, {
            workspace: dir,
            home: dir,
            settings: defaultSettings(),
            model,
            headless: true,
            commandLauncher: pipeLauncher(),
          }),
        );
        defer(() => runtime.close());
        runtime.policy.setYolo(runtime.session.id, true);
        await runtime.harness.run('start two background commands');
        const jobs = runtime.jobs.list(runtime.session.id);
        const described = jobs.find((j) => j.title.startsWith('Wait until'));
        const plain = jobs.find((j) => j !== described);
        return {
          describedTitle: described?.title ?? '',
          plainTitle: plain?.title ?? '',
          plainMatchesCommand: plain?.title === plain?.command,
        };
      });

    case 'job-wake-owed-retry': {
      mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      try {
        let notice = true;
        let starts = 0;
        let fail = true;
        const owedArgs: boolean[] = [];
        const wake = new JobWake({
          hasNotice: () => notice,
          occupied: () => false,
          closed: () => false,
          start: (owed) => {
            starts++;
            owedArgs.push(owed);
            notice = false;
            return fail
              ? Promise.reject(Error('model service broke off'))
              : Promise.resolve();
          },
        });
        wake.jobEnded();
        mock.timers.tick(1000);
        await settle();
        fail = false;
        mock.timers.tick(16_000);
        await settle();
        return { starts, owedArgs };
      } finally {
        mock.timers.reset();
      }
    }

    case 'job-wake-holding': {
      const savedEnv = process.env.CIRCLE_JOB_WAKES;
      delete process.env.CIRCLE_JOB_WAKES;
      mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      try {
        const makeWake = (rejectAll = false) => {
          const holds: JobHold[] = [];
          const wake = new JobWake({
            hasNotice: () => true,
            occupied: () => false,
            closed: () => false,
            start: () =>
              rejectAll
                ? Promise.reject(Error('model unavailable'))
                : Promise.resolve(),
            holding: (hold) => {
              holds.push(hold);
            },
          });
          return { wake, holds };
        };
        const limit = makeWake();
        for (let i = 0; i < 21; i++) {
          limit.wake.jobEnded();
          mock.timers.tick(1000);
        }
        const stopped = makeWake();
        stopped.wake.snooze();
        stopped.wake.jobEnded();
        mock.timers.tick(1000);
        const exhausted = makeWake(true);
        exhausted.wake.jobEnded();
        mock.timers.tick(1000);
        for (const wait of [16_000, 61_000, 241_000]) {
          await settle();
          mock.timers.tick(wait);
        }
        await settle();
        mock.timers.tick(1000);
        return {
          limitHolds: limit.holds,
          stoppedHolds: stopped.holds,
          exhaustedHolds: exhausted.holds,
        };
      } finally {
        mock.timers.reset();
        if (savedEnv === undefined) delete process.env.CIRCLE_JOB_WAKES;
        else process.env.CIRCLE_JOB_WAKES = savedEnv;
      }
    }

    case 'job-wake-workflow-wait': {
      const saved = process.env.CIRCLE_JOB_WAIT;
      mock.timers.enable({ apis: ['Date'] });
      try {
        const cases = [
          [true, false, 1801000],
          [true, false, 172800000],
          [true, true, 1801000],
          [false, false, 1801000],
        ] as const;
        const wakes: number[] = [];
        for (const [workflow, explicit, elapsed] of cases) {
          if (explicit) process.env.CIRCLE_JOB_WAIT = '1800';
          else delete process.env.CIRCLE_JOB_WAIT;
          let running = true;
          let notice = false;
          let count = 0;
          const runtime = {
            session: { id: 's' },
            jobs: {
              list: () =>
                running
                  ? [
                      {
                        kind: 'agent',
                        status: 'running',
                        startedBy: 'model',
                        ...(workflow
                          ? { workflow: { run: 'w', name: 'compile' } }
                          : {}),
                      },
                    ]
                  : [],
              hasNotices: () => notice,
            },
          };
          await answerJobsBeforeLeaving(runtime as never, {
            delay: async () => {
              mock.timers.tick(elapsed);
              if (running) {
                running = false;
                notice = true;
              }
            },
            wake: async () => {
              count++;
              notice = false;
            },
          });
          wakes.push(count);
        }
        return wakes;
      } finally {
        mock.timers.reset();
        if (saved === undefined) delete process.env.CIRCLE_JOB_WAIT;
        else process.env.CIRCLE_JOB_WAIT = saved;
      }
    }

    case 'jobs-redact':
      return withScratch(async (dir, defer) => {
        const jobs = new JobRegistry(new Sandbox(dir, join(dir, 'data')));
        const answer = deferred<string>();
        defer(async () => {
          answer.resolve('answered');
          await jobs.close();
        });
        jobs.redact = (text, sessionId) =>
          text.replaceAll('private-value', `%${sessionId}%`);
        const owner = { sessionId: 'one' };
        const runFn = (_signal: AbortSignal, log: (text: string) => void) => {
          log('looking\nsent private-value');
          return answer.promise;
        };
        const callJob = jobs.startCall('ask private-value', owner, runFn);
        const agentJob = jobs.startAgent('ask private-value', owner, runFn);
        const watchJob = jobs.startWatch(
          new Watch('ask private-value', () => null),
          owner,
        );
        await until(
          () =>
            Boolean(
              jobs.get(callJob.id)?.detail && jobs.get(agentJob.id)?.detail,
            ),
          5000,
          'job details',
        );
        const pick = (id: string) => {
          const j = jobs.get(id)!;
          return {
            title: j.title,
            command: j.command,
            detail: j.detail ?? null,
          };
        };
        const listing = {
          call: pick(callJob.id),
          agent: pick(agentJob.id),
          watch: pick(watchJob.id),
        };
        answer.resolve('answered');
        await jobs.wait(
          [callJob.id, agentJob.id],
          5,
          new AbortController().signal,
        );
        jobs.takeNotices('one');

        // Notice and wait_jobs redaction without heuristic *** masking
        jobs.redact = (text) => text.replaceAll('Winter,oak;lab', '%LAB%');
        const said = 'password=Winter,oak;lab';
        const fail = async () => {
          throw new Error(said);
        };
        const print = nodeScript(
          dir,
          `console.log(${JSON.stringify(said)})`,
          'print-secret.cjs',
        );
        const startBatch = async () => [
          await jobs.startShell(print, owner),
          jobs.startCall('answers', owner, async () => said),
          jobs.startCall('fails', owner, fail),
          jobs.startAgent('fails', owner, fail),
          jobs.startAgent('reports', owner, async () => said),
          jobs.startWatch(new Watch('answers', () => said), owner),
        ];
        const b1 = await startBatch();
        await until(
          () => b1.every(({ id }) => jobs.get(id)!.status !== 'running'),
          5000,
          'batch 1',
        );
        const noticeText = jobs.takeNotices('one')[0]!.content;
        const b2 = await startBatch();
        await until(
          () => b2.every(({ id }) => jobs.get(id)!.status !== 'running'),
          5000,
          'batch 2',
        );
        const waitTool = buildTools(new Sandbox(dir), { jobs }).find(
          (tool) => tool.name === 'wait_jobs',
        )!;
        const waitText = String(
          await waitTool.run(
            { job_ids: b2.map((j) => j.id) },
            { sessionId: 'one', signal: new AbortController().signal },
          ),
        );
        const noticeSections = noticeText.split('\n\n');
        const nonShellNotice = noticeSections
          .filter((s) => !/^j\d+ · shell ·/.test(s))
          .join('\n\n');
        const shellNotice = noticeSections
          .filter((s) => /^j\d+ · shell ·/.test(s))
          .join('\n\n');
        const waitSections = waitText.split('\n\n');
        const nonShellWait = waitSections
          .filter((s) => !/^j\d+ · shell ·/.test(s))
          .join('\n\n');
        const shellWait = waitSections
          .filter((s) => /^j\d+ · shell ·/.test(s))
          .join('\n\n');
        return {
          listing,
          nonShellNoticeLeaks: nonShellNotice.includes('oak'),
          noticeCount: noticeText.match(/password=%LAB%/g)?.length ?? 0,
          shellNoticeRaw: shellNotice.includes('password=Winter,oak;lab'),
          nonShellWaitLeaks: nonShellWait.includes('oak'),
          waitCount: waitText.match(/password=%LAB%/g)?.length ?? 0,
          shellWaitRaw: shellWait.includes('password=Winter,oak;lab'),
        };
      });

    case 'job-notice-agent-report':
      return withScratch(async (dir, defer) => {
        const jobs = new JobRegistry(new Sandbox(dir, join(dir, 'data')));
        defer(() => jobs.close().then(() => {}));
        const done = jobs.startAgent(
          'writer: case 9',
          { sessionId: 'lead' },
          async (_signal, log) => {
            for (let i = 0; i < 40; i++)
              log(
                `edit_file({"file_path":"plan.json","old_string":"${'旧'.repeat(200)}${i}"})`,
              );
            log('完成。计划已写入 plan.json。');
            return '完成。计划已写入 plan.json。';
          },
        );
        await jobs.wait([done.id], 5, new AbortController().signal);
        const notice = jobNotice(jobs.get(done.id)!);
        return {
          endsWithReport: notice.endsWith(
            'Report:\n完成。计划已写入 plan.json。',
          ),
          hasEditFile: notice.includes('edit_file'),
        };
      });

    case 'job-output-tail':
      return withScratch(async (dir) => {
        const log = join(dir, 'job.log');
        writeFileSync(
          log,
          '\x1b[?25l\x1b[2J\x1b[H' +
            'first line\r\n' +
            '\x1b[32msuite output\x1b[m\r\n' +
            '\x1b[K\r\n'.repeat(30) +
            '\x1b[K\x1b[2;1H\x1b[?25h',
        );
        return {
          full: outputTail(log),
          oneLine: outputTail(log, 32_768, 1),
        };
      });

    case 'workflow-many-agents-logs':
      return withScratch(async (dir) => {
        const script = `
export const meta = {
  name: 'many-agents',
  description: 'Run more than 1000 agents and more than 200 log entries',
  phases: [{ title: 'Run' }],
};
phase('Run');
for (let i = 0; i < 205; i++) log('entry-' + i);
const results = await parallel(
  Array.from({ length: 1005 }, (_, i) => () => agent('task-' + i)),
);
return { count: results.filter(Boolean).length, last: results[1004] };
`;
        const prepared = prepareWorkflowScript(script, 'many.js');
        const run = new WorkflowRun({
          id: 'w-many-1',
          sessionId: 's-many',
          prepared,
          folder: dir,
          script: 'many.js',
          scriptFile: join(dir, 'script.js'),
          maxConcurrent: 64,
          runner: async (req) => `ans-${req.index}`,
        });
        const parsed = JSON.parse(
          await run.run(new AbortController().signal),
        ) as { count: number; last: string };
        const persisted = readFileSync(join(dir, 'logs.txt'), 'utf8');
        return {
          count: parsed.count,
          last: parsed.last,
          logsLength: run.view.logs.length,
          firstLog: run.view.logs[0] ?? '',
          lastLog: run.view.logs[204] ?? '',
          fileHasFirst: persisted.includes('entry-0'),
          fileHasLast: persisted.includes('entry-204'),
        };
      });

    case 'process-exists-errors': {
      const origKill = process.kill;
      try {
        const out: boolean[] = [];
        for (const code of ['ESRCH', 'EPERM', 'EIO']) {
          process.kill = (() => {
            throw Object.assign(new Error(code), { code });
          }) as typeof process.kill;
          out.push(processExists(4711));
        }
        return out;
      } finally {
        process.kill = origKill;
      }
    }

    case 'process-group-taskkill': {
      const started = (
        state: Partial<
          Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>
        > = {},
      ): ChildProcess =>
        ({
          pid: 4321,
          exitCode: null,
          signalCode: null,
          ...state,
        }) as ChildProcess;
      const rec = () => {
        const calls: string[][] = [];
        return {
          calls,
          run: (file: string, args: string[], done: () => void) => {
            calls.push([file, ...args]);
            done();
          },
        };
      };
      const running = rec();
      await taskkillTree(started(), running.run);
      const endedCalls: number[] = [];
      for (const state of [
        { exitCode: 0 },
        { exitCode: 1 },
        { signalCode: 'SIGTERM' as const },
        { pid: undefined },
      ]) {
        const r = rec();
        await taskkillTree(started(state), r.run);
        endedCalls.push(r.calls.length);
      }
      const winForce = rec();
      await killProcessTree(started(), true, 'win32', winForce.run);
      const linux = rec();
      await killProcessTree(
        started({ pid: 2 ** 22 + 4321 }),
        true,
        'linux',
        linux.run,
      );
      const ending = started();
      const onceRec = rec();
      stopProcessTree(ending, 20, 'win32', (file, args, done) => {
        onceRec.run(file, args, done);
        (ending as { exitCode: number | null }).exitCode = 1;
      });
      const lastingRec = rec();
      stopProcessTree(started(), 20, 'win32', lastingRec.run);
      const cancelledRec = rec();
      const cancel = stopProcessTree(started(), 20, 'win32', cancelledRec.run);
      cancel();
      await new Promise((r) => setTimeout(r, 120));
      return {
        runningCalls: running.calls,
        endedCalls,
        winForceCalls: winForce.calls,
        linuxCalls: linux.calls.length,
        stopOnce: onceRec.calls.length,
        stopTwice: lastingRec.calls.length,
        stopCancelled: cancelledRec.calls.length,
      };
    }

    case 'signal-process-group-eperm': {
      if (process.platform === 'win32') return { skipped: 'win32' };
      const origKill = process.kill;
      let liveChild: ChildProcess | undefined;
      try {
        const exitedChild = spawn(process.execPath, ['-e', ''], {
          detached: true,
          stdio: 'ignore',
        });
        await once(exitedChild, 'exit');
        process.kill = (() => {
          throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
        }) as typeof process.kill;
        const exitedResult = await signalProcessGroup(
          exitedChild.pid!,
          'SIGTERM',
        );
        process.kill = origKill;

        liveChild = spawn(
          process.execPath,
          ['-e', 'setInterval(() => {}, 1000)'],
          { detached: true, stdio: 'ignore' },
        );
        await once(liveChild, 'spawn');
        const livePid = liveChild.pid!;
        process.kill = ((target: number, signal?: NodeJS.Signals | number) => {
          if (target === -livePid)
            throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
          return origKill.call(process, target, signal);
        }) as typeof process.kill;
        let liveError = '';
        try {
          await signalProcessGroup(livePid, 'SIGTERM');
        } catch (error) {
          liveError = (error as Error).message;
        }
        return { exitedResult, liveError };
      } finally {
        process.kill = origKill;
        if (liveChild?.pid) {
          try {
            process.kill(-liveChild.pid, 'SIGKILL');
          } catch {
            /* already stopped */
          }
          if (liveChild.exitCode === null && liveChild.signalCode === null)
            await once(liveChild, 'exit').catch(() => {});
        }
      }
    }

    case 'windows-stranded-tree': {
      interface ProcRow {
        pid: number;
        parent: number;
        started?: number;
        name?: string;
      }
      const makeApi = (processes: ProcRow[]): WindowsChildrenApi => ({
        processes: () =>
          processes.map(({ pid, parent, name }) => ({
            pid,
            parent,
            name: name ?? 'node.exe',
          })),
        started: (pid) => processes.find((entry) => entry.pid === pid)?.started,
      });
      const sort = (nums: number[]) => [...nums].sort((a, b) => a - b);
      const shell = req.shell as {
        pid: number;
        started: number;
        ended: number;
      };
      const firstTable = req.firstTable as ProcRow[];
      const secondTable = req.secondTable as ProcRow[];
      const known = req.known as {
        pid: number;
        started: number;
        ended?: number;
      }[];
      const first = strandedTree(makeApi(firstTable), shell);
      const second = strandedTree(makeApi(secondTable), shell, known);
      const laterTable = secondTable
        .filter((row) => ![210, 300].includes(row.pid))
        .concat([
          { pid: 300, parent: 4, started: 30_000 },
          { pid: 800, parent: 300, started: 31_000 },
        ]);
      const later = strandedTree(makeApi(laterTable), shell, second.known);
      return {
        first: {
          live: sort(first.live.map((p) => p.pid)),
          roots: sort(first.roots),
        },
        second: {
          live: sort(second.live.map((p) => p.pid)),
          roots: sort(second.roots),
        },
        later: {
          live: sort(later.live.map((p) => p.pid)),
          roots: sort(later.roots),
        },
      };
    }

    case 'workflow-record-journal':
      return withScratch(async (dir) => {
        const f1 = join(dir, 'seq');
        const f2 = join(dir, 'mid');
        mkdirSync(f1, { recursive: true });
        mkdirSync(f2, { recursive: true });
        const before = Date.now();
        const r1 = new WorkflowRun({
          id: 'w-seq',
          sessionId: 's1',
          prepared: prepareWorkflowScript(
            `export const meta = { name: 'seq', description: 'Sequential record check' };\nreturn [await agent('one'), await agent('two')]`,
            'seq.js',
          ),
          folder: f1,
          script: 'seq.js',
          scriptFile: join(f1, 'script.js'),
          maxConcurrent: 2,
          runner: async (agentReq) => `${agentReq.prompt} done`,
        });
        await r1.run(new AbortController().signal);
        const lines = readFileSync(join(f1, 'journal.jsonl'), 'utf8')
          .trim()
          .split('\n')
          .map(
            (line) => JSON.parse(line) as { t: string; i: number; ts: string },
          );
        const journalValid = lines.every(
          (l) =>
            new Date(l.ts).toISOString() === l.ts &&
            Date.parse(l.ts) >= before &&
            Date.parse(l.ts) <= Date.now(),
        );
        const untimed = join(f1, 'untimed.jsonl');
        writeFileSync(
          untimed,
          lines
            .map(({ ts: _ts, ...line }) => JSON.stringify(line) + '\n')
            .join(''),
        );
        const r1Again = new WorkflowRun({
          id: 'w-seq-2',
          sessionId: 's1',
          prepared: prepareWorkflowScript(
            `export const meta = { name: 'seq', description: 'Sequential record check' };\nreturn [await agent('one'), await agent('two')]`,
            'seq.js',
          ),
          folder: join(dir, 'seq-2'),
          script: 'seq.js',
          scriptFile: join(f1, 'script.js'),
          maxConcurrent: 2,
          previous: {
            id: r1.view.id,
            events: readJournal(untimed),
            agents: r1.view.agents,
          },
          runner: async () => {
            throw new Error('should not re-run');
          },
        });
        await r1Again.run(new AbortController().signal);

        const ac = new AbortController();
        const hang: AgentRunner = (_agentReq, hooks) =>
          new Promise((_, reject) => {
            hooks.signal.addEventListener(
              'abort',
              () => reject(hooks.signal.reason),
              { once: true },
            );
          });
        const r2 = new WorkflowRun({
          id: 'w-mid',
          sessionId: 's2',
          prepared: prepareWorkflowScript(
            `export const meta = { name: 'mid', description: 'Mid-run record check' };
phase('Work')
return await parallel([
  () => agent('ends'),
  () => agent('goes on'),
  async () => { await agent('fails'); return agent('goes on too') },
])`,
            'mid.js',
          ),
          folder: f2,
          script: 'mid.js',
          scriptFile: join(f2, 'script.js'),
          maxConcurrent: 4,
          runner: (agentReq, hooks) => {
            if (agentReq.prompt === 'fails')
              return Promise.reject(new Error('the endpoint failed'));
            return agentReq.prompt === 'ends'
              ? Promise.resolve('what it found')
              : hang(agentReq, hooks);
          },
        });
        const ended = r2.run(ac.signal).catch(() => {});
        try {
          await until(
            () => readRunRecord(f2)?.agents.filter((a) => a.ended).length === 2,
            5000,
            'mid-run run.json',
          );
          const rec = readRunRecord(f2)!;
          return {
            events: lines.map((l) => `${l.t} ${l.i}`),
            journalValid,
            replayStates: r1Again.view.agents.map((a) => a.state),
            midStatus: rec.status,
            midHasEnded: 'ended' in rec,
            midAgents: rec.agents.slice(0, 3).map((a) => ({
              label: a.label,
              state: a.state,
              result: a.result ?? null,
              error: a.error ?? null,
              hasTimes:
                typeof a.started === 'number' &&
                (a.state === 'running' || typeof a.ended === 'number'),
            })),
          };
        } finally {
          ac.abort(new Error('stop'));
          await ended;
        }
      });

    case 'job-notice-workflow-returns':
      return withScratch(async (dir) => {
        const resultFile = join(dir, 'result.txt');
        writeFileSync(resultFile, '{"good":"found it"}');
        const job: Job = {
          id: 'j1',
          kind: 'agent',
          title: 'partly',
          command: 'partly',
          status: 'done',
          reason: 'exit',
          started: 1000,
          ended: 2000,
          outputPath: join(dir, 'out.txt'),
          virtualPath: '/background_jobs/j1/output',
          sessionId: 's1',
          workflow: {
            run: 'run-1',
            name: 'partly',
            result: resultFile,
            agents: { returned: 1, without: 2 },
          },
        };
        return jobNotice(job);
      });

    case 'workflow-tool-description-live':
      return withScratch(async (dir, defer) => {
        const variable = 'CIRCLE_WORKFLOW_MAX_CONCURRENT_AGENTS';
        const saved = process.env[variable];
        delete process.env[variable];
        defer(() => {
          if (saved === undefined) delete process.env[variable];
          else process.env[variable] = saved;
        });
        const told: (string | undefined)[] = [];
        const answer = ({ tools }: ModelRequest) => {
          const { description } = tools.find(
            ({ name }) => name === 'workflow',
          )!;
          told.push(/At most (\d+) agents run at once/.exec(description)?.[1]);
          return Promise.resolve({
            message: textMsg('answered'),
            usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0 },
          });
        };
        const runtime = new AgentRuntime(
          isolated(dir, {
            workspace: dir,
            home: join(dir, 'home'),
            settings: defaultSettings(),
            model: new ScriptedModel([answer, answer]),
          }),
        );
        defer(() => runtime.close());
        await runtime.harness.run('one');
        runtime.options.settings.workflow_agents = 24;
        await runtime.harness.run('two');
        return told;
      });

    case 'jobs-close-refused-start':
      return withScratch(async (dir, defer) => {
        const jobs = new JobRegistry(new Sandbox(dir, join(dir, 'data')));
        defer(() => jobs.close().then(() => {}));
        let invalidCode = '';
        try {
          await jobs.startShell('echo \0', { sessionId: 's1' });
        } catch (error) {
          invalidCode = String((error as NodeJS.ErrnoException).code ?? '');
        }
        const origSpawn = childProcess.spawn;
        childProcess.spawn = ((file: string, options: object) =>
          origSpawn(file, {
            ...options,
            cwd: join(dir, 'nowhere'),
          })) as typeof origSpawn;
        syncBuiltinESMExports();
        try {
          await jobs.startShell('echo ran', { sessionId: 's1' });
          await jobs.close();
        } finally {
          childProcess.spawn = origSpawn;
          syncBuiltinESMExports();
        }
        const anyRunning = jobs.list().some((row) => row.status === 'running');
        return { invalidCode, anyRunning };
      });

    default:
      throw new Error(`unknown jobs-sandbox case: ${String(req.case)}`);
  }
}

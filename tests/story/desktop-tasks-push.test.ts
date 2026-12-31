// 桌面任务隔离、GitHub 凭据与推送前置保护、本地终端接管保护、桌面重开与恢复边界。
// 通过真实桌面入口（TaskService、RuntimeController、LocalTerminals、DeliveryService、
// GitWorkspaceService、NativeGitHubConnection、DeliveryLogin、withGitHubPushCredentials、
// OwnerOnlyCredentialStore、ExtensionHost、OperationLedger）驱动临时仓库、临时目录与本地回环服务，
// 不访问真实 ~/.circle、真实模型、真实 GitHub 或外部设备。
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import {
  access,
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ApprovalPolicy, ApprovalStore } from '../../src/approvals.js';
import { CheckpointStore } from '../../src/checkpoint_store.js';
import { ExtensionHost } from '../../src/extensions.js';
import type {
  GitHubConnectionBackend,
  GitHubConnectionState,
} from '../../src/github_connection.js';
import type { ApprovalDecision } from '../../src/harness.js';
import { AgentRuntime } from '../../src/runtime.js';
import { saveSecret } from '../../src/secrets.js';
import {
  defaultSettings,
  isFolderTrusted,
  loadSettings,
  saveCredentials,
  saveSettings,
  saveSettingsChange,
  trustFolder,
} from '../../src/settings.js';
import { terminalTools, type TerminalPort } from '../../src/terminal/tools.js';
import { ScriptedModel } from '../../src/testing.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from '../../src/types.js';

const REPO = fileURLToPath(new URL('../..', import.meta.url));
const exec = promisify(execFile);
const unix = process.platform !== 'win32';
const TOKEN = 'synthetic-github-token-never-in-model';
const PUSH_TOKEN = 'synthetic-owned-gh-push-grant';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const loadDesktop = (relPath: string): Promise<any> =>
  import(pathToFileURL(join(REPO, relPath)).href);

const assistant = (
  content: string,
  tool_calls?: Message['tool_calls'],
): Message => ({
  id: randomUUID(),
  role: 'assistant',
  content,
  ...(tool_calls ? { tool_calls } : {}),
});

const toolStep =
  (name: string, args: () => Record<string, unknown>, gate?: Promise<void>) =>
  async (): Promise<ModelResponse> => {
    if (gate) await gate;
    return {
      message: assistant('', [{ id: randomUUID(), name, args: args() }]),
      usage: emptyUsage(),
    };
  };

const doneReply = async (): Promise<ModelResponse> => ({
  message: assistant('done'),
  usage: emptyUsage(),
});

const resultsOf = (model: ScriptedModel): Message[] =>
  model.requests.at(-1)!.messages.filter((message) => message.role === 'tool');

function makeGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function until(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw Error(`等待超时：${label}`);
    await delay(15);
  }
}

async function waitValue<T>(
  read: () => Promise<T | false>,
  label: string,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await delay(20);
  }
  throw Error(`等待超时：${label}`);
}

async function tempDir(prefix: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), prefix)));
}

async function git(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  input?: string,
): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd, env, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolvePromise(stdout)),
    );
    child.stdin?.end(input);
  });
}

async function initRepo(
  dir: string,
  options: { branch?: string; files?: Record<string, string> } = {},
): Promise<string> {
  const branch = options.branch ?? 'main';
  await git(dir, ['init', '-q', '-b', branch]);
  await git(dir, ['config', '--local', 'core.autocrlf', 'false']);
  const files = options.files ?? { 'README.md': '# fixture\n' };
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content);
  }
  await git(dir, ['add', '--', ...Object.keys(files)]);
  await git(dir, [
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Create fixture',
  ]);
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

function makeIsolatedGitEnv(
  emptyConfig: string,
  overrides: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) {
    if (
      /^(GIT_ASKPASS|SSH_ASKPASS|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+)$/i.test(
        name,
      )
    ) {
      delete env[name];
    }
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    ...overrides,
  };
}

function pidGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw error;
  }
}

async function stopPid(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

const ownerOnly = async (path: string): Promise<boolean> =>
  process.platform === 'win32' || ((await stat(path)).mode & 0o777) === 0o600;

const written = (path: string): Promise<string> =>
  readFile(path, 'utf8').catch(() => '');

const quotePosix = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

function withFakeTerminals() {
  const snapshots: Record<string, any>[] = [];
  const writes: { id: string; data: string }[] = [];
  const listeners = new Set<(event: Record<string, any>) => void>();
  const output = new Map<string, { data: string; at: string }[]>();
  let clock = Date.parse('2026-10-19T08:00:00.000Z');
  let sequence = 0;

  const get = (id: string) => {
    const found = snapshots.find((one) => one.id === id);
    if (!found) throw Error('terminal not found');
    return found;
  };
  const emit = (snapshot: Record<string, any>, kind: string, data?: string) => {
    const event: Record<string, any> = {
      terminalId: snapshot.id,
      owner: snapshot.owner,
      sessionId: snapshot.sessionId,
      epoch: snapshot.epoch,
      sequence: ++sequence,
      at: new Date().toISOString(),
      kind,
      ...(data !== undefined ? { data } : {}),
      ...(kind !== 'data' ? { snapshot: structuredClone(snapshot) } : {}),
    };
    snapshot.lastSequence = event.sequence;
    for (const listener of listeners) listener(event);
  };
  const print = (id: string, data: string) => {
    const snapshot = get(id);
    const at = new Date().toISOString();
    output.set(id, [...(output.get(id) ?? []), { data, at }]);
    emit(snapshot, 'data', data);
  };
  const host = {
    prompt: '$ ',
    foreground: undefined as
      ((owner: string, id: string) => Promise<boolean | undefined>) | undefined,
    snapshots,
    writes,
    get listening() {
      return listeners.size;
    },
    open(
      owner: string,
      extra: Record<string, any> = {},
      screen = '$ ',
    ): Record<string, any> {
      const snapshot: Record<string, any> = {
        id: randomUUID(),
        owner,
        sessionId: owner,
        epoch: randomUUID(),
        cwd: '/work/project',
        shell: '/bin/zsh',
        args: [],
        label: 'zsh',
        cols: 80,
        rows: 24,
        status: 'running',
        startedAt: new Date((clock += 1000)).toISOString(),
        lastSequence: 0,
        kind: 'shell',
        ...extra,
      };
      snapshots.push(snapshot);
      emit(snapshot, 'created');
      if (screen) print(snapshot.id, screen);
      return snapshot;
    },
    print,
    close(id: string) {
      const snapshot = get(id);
      snapshot.status = 'exited';
      snapshot.exitCode = 0;
      emit(snapshot, 'exit');
    },
    typed(id: string): string {
      return writes
        .filter((write) => write.id === id)
        .map((write) => write.data)
        .join('');
    },
    listNow(owner: string) {
      return snapshots
        .filter((snapshot) => snapshot.owner === owner)
        .map((snapshot) => structuredClone(snapshot));
    },
    recentOutput(owner: string, id: string) {
      const snapshot = snapshots.find((one) => one.id === id);
      if (!snapshot || snapshot.owner !== owner) return undefined;
      const parts = output.get(id) ?? [];
      return {
        data: parts.map((part) => part.data).join(''),
        sequence: snapshot.lastSequence,
        at: parts.at(-1)?.at,
      };
    },
    observe(listener: (event: Record<string, any>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async write(owner: string, id: string, data: string) {
      const snapshot = get(id);
      if (snapshot.owner !== owner || snapshot.status !== 'running') {
        throw Error('terminal is not running');
      }
      writes.push({ id, data });
      print(id, data.replace(/\r/g, '\r\n' + host.prompt));
      return snapshot;
    },
  };
  return host;
}

function makeDevicePort() {
  const requests: { action: string; args: Record<string, unknown> }[] = [];
  const port: TerminalPort = {
    async request(_conversation, action, args) {
      requests.push({ action, args: structuredClone(args) });
      if (action === 'sessions') {
        return {
          text: '### Terminals\n- t1 · lab · ssh sw1.lan:22 · quiet 3s\n### Profiles\n- lab (ssh sw1.lan:22)',
        };
      }
      return { text: `t1 · ${action} done`, host: 'sw1.lan:22', session: 't1' };
    },
  };
  return { port, requests };
}

test('桌面任务与只读复核隔离：拒绝未批准或跨会话入队，只读与损坏归档仍禁写，取消仅停自有进程，停单个工作流代理仅撤其卡片', async () => {
  const [
    { TaskService },
    { createCollaborationTools },
    { CollaborationScheduler },
    { createAgentTaskExecutor },
    { createTaskVerifier },
    { assertReadonlyTaskRequest },
    { RuntimeController },
  ] = await Promise.all([
    loadDesktop('apps/desktop/src/workspace/task-service.ts'),
    loadDesktop('apps/desktop/src/workspace/collaboration-tools.ts'),
    loadDesktop('apps/desktop/src/workspace/collaboration.ts'),
    loadDesktop('apps/desktop/src/workspace/task-executor.ts'),
    loadDesktop('apps/desktop/src/workspace/task-verification.ts'),
    loadDesktop('apps/desktop/src/workspace/task-agent-projection.ts'),
    loadDesktop('apps/desktop/src/runtime-controller.ts'),
  ]);

  const sampleTasks = [
    {
      id: 'build-ui',
      prompt: 'Implement the page in an isolated worktree',
      access: 'write',
      acceptanceCriteria: ['page renders without errors'],
    },
    {
      id: 'review-ui',
      prompt: 'Independently inspect the implementation',
      access: 'readonly',
      dependencies: ['build-ui'],
      acceptanceCriteria: ['review contains specific findings'],
    },
  ];

  // 1) 父会话拒绝批准、跨会话入队、自动模式转 plan 模式禁止入队、分析工具拒绝越权（picks 9, 10, 11, 12）
  {
    const root = await tempDir('circle-story-parent-tools-');
    const workspace = join(root, 'workspace');
    const home = join(root, 'home');
    await Promise.all([mkdir(workspace), mkdir(home)]);
    await initRepo(workspace);
    const service = new TaskService({
      workspace,
      dataDir: join(root, 'tasks'),
      autoStart: false,
      emit: () => {},
      createRuntime: () => {
        throw Error('scheduler must stay paused');
      },
    });
    try {
      const rejectModel = new ScriptedModel([
        {
          message: assistant('', [
            {
              id: 'blocked',
              name: 'native_tasks_enqueue',
              args: { operationId: 'rejected', tasks: sampleTasks },
            },
          ]),
        },
        { message: assistant('Permission was refused') },
      ]);
      let runtime!: AgentRuntime;
      runtime = new AgentRuntime({
        workspace,
        home,
        userHome: home,
        settings: trustFolder(defaultSettings(), workspace),
        model: rejectModel,
        headless: true,
        bundledExtensions: false,
        extraTools: createCollaborationTools({
          sessionId: () => runtime.session.id,
          service: () => service,
        }),
        approve: async () => 'reject',
      });
      try {
        await runtime.harness.run('Start graph');
        assert.equal(
          service.getTask('build-ui'),
          undefined,
          '拒绝批准后不应入队任务',
        );
        const denied = rejectModel.requests[1]!.messages.find(
          (message) => message.tool_call_id === 'blocked',
        )!;
        assert.equal(denied.status, 'error', '拒绝批准后模型应收到错误结果');

        const tools = createCollaborationTools({
          sessionId: runtime.session.id,
          service: () => service,
        });
        await assert.rejects(
          tools[0].run(
            { operationId: 'wrong-owner', tasks: sampleTasks },
            {
              sessionId: 'other-session',
              signal: new AbortController().signal,
            },
          ),
          /another parent/,
        );
        assert.equal(
          service.getTask('build-ui'),
          undefined,
          '跨会话请求不应入队任务',
        );

        // 越权分析在调用可信服务前就应拒绝（pick 12）
        let serviceCalls = 0;
        const guardTools = createCollaborationTools({
          sessionId: 'parent',
          service: () => ({
            call: async () => {
              serviceCalls++;
              return [];
            },
          }),
        });
        const analyze = guardTools.find(
          (tool: { name: string }) => tool.name === 'native_tasks_analyze',
        )!;
        const analysisTask = {
          id: 'analysis',
          prompt: 'Read source',
          acceptanceCriteria: ['source reviewed'],
        };
        const ctx = {
          sessionId: 'parent',
          signal: new AbortController().signal,
        };
        for (const override of [
          { access: 'write' },
          { resource: 'build' },
          { workspace: '/tmp/elsewhere' },
          { sessionId: 'foreign' },
          { tools: ['execute'] },
          { permissions: 'auto' },
          { planMode: false },
        ]) {
          await assert.rejects(
            analyze.run(
              {
                operationId: 'reject',
                tasks: [{ ...analysisTask, ...override }],
              },
              ctx,
            ),
          );
        }
        await assert.rejects(
          analyze.run(
            {
              operationId: 'reject',
              tasks: [analysisTask],
              limits: { agents: 32 },
            },
            ctx,
          ),
        );
        assert.equal(serviceCalls, 0, '越权分析不要触达可信任务服务');
      } finally {
        await runtime.close();
      }

      // 自动模式直接入队，切到 plan 模式后拒绝入队（pick 10）
      let modeApprovals = 0;
      const modeModel = new ScriptedModel([
        {
          message: assistant('', [
            {
              id: 'auto-graph',
              name: 'native_tasks_enqueue',
              args: { operationId: 'auto-op', tasks: sampleTasks },
            },
          ]),
        },
        { message: assistant('scheduled') },
        {
          message: assistant('', [
            {
              id: 'plan-graph',
              name: 'native_tasks_enqueue',
              args: {
                operationId: 'plan-op',
                tasks: [{ ...sampleTasks[0]!, id: 'plan-blocked' }],
              },
            },
          ]),
        },
        { message: assistant('plan only') },
      ]);
      runtime = new AgentRuntime({
        workspace,
        home,
        userHome: home,
        settings: trustFolder(defaultSettings(), workspace),
        model: modeModel,
        headless: true,
        bundledExtensions: false,
        extraTools: createCollaborationTools({
          sessionId: () => runtime.session.id,
          service: () => service,
        }),
        approve: async () => {
          modeApprovals++;
          return 'reject';
        },
      });
      try {
        runtime.policy.setMode(runtime.session.id, 'auto');
        await runtime.harness.run('Run graph automatically');
        assert.equal(modeApprovals, 0);
        assert.ok(service.getTask('build-ui'));
        runtime.harness.planMode = true;
        await runtime.harness.run('Plan another task');
        assert.equal(service.getTask('plan-blocked'), undefined);
        assert.equal(modeApprovals, 0);
        assert.equal(
          modeModel.requests[3]!.messages.find(
            (message) => message.tool_call_id === 'plan-graph',
          )!.status,
          'error',
        );
      } finally {
        await runtime.close();
      }
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 2) plan 模式下并行两个只读分析，禁写/禁执行/禁扩权，仓库字节和索引不变（pick 11）
  {
    const root = await tempDir('circle-story-plan-analyze-');
    const workspace = join(root, 'workspace');
    const home = join(root, 'home');
    await Promise.all([mkdir(workspace), mkdir(home)]);
    await initRepo(workspace);
    const beforeReadme = await readFile(join(workspace, 'README.md'));
    const beforeIndex = await readFile(join(workspace, '.git', 'index'));
    const childWorktrees: string[] = [];
    const childModels = new Map<string, ScriptedModel>();
    let entered = 0;
    const parallel = makeGate();
    const service = new TaskService({
      workspace,
      dataDir: join(root, 'tasks'),
      autoStart: true,
      emit: () => {},
      createRuntime: async (task: any, ctx: any) => {
        const childHome = join(home, task.spec.id);
        await mkdir(childHome, { recursive: true });
        childWorktrees.push(ctx.worktree);
        const childModel = new ScriptedModel([
          async () => {
            entered++;
            if (entered === 2) parallel.resolve();
            await Promise.race([
              parallel.promise,
              delay(8000, undefined, { ref: false }).then(() => {
                throw Error('两个只读分析未并行启动');
              }),
            ]);
            return {
              message: assistant('', [
                {
                  id: 'read',
                  name: 'read_file',
                  args: { file_path: 'README.md' },
                },
                {
                  id: 'write',
                  name: 'write_file',
                  args: { file_path: 'plan.md', content: 'forbidden' },
                },
                {
                  id: 'execute',
                  name: 'execute',
                  args: { command: 'touch forbidden.txt' },
                },
                {
                  id: 'escape',
                  name: 'native_tasks_enqueue',
                  args: { operationId: 'child-escape', tasks: sampleTasks },
                },
              ]),
              usage: emptyUsage(),
            };
          },
          { message: assistant('inspected') },
        ]);
        childModels.set(task.spec.id, childModel);
        const childRuntime = new AgentRuntime({
          workspace: ctx.worktree,
          home: childHome,
          userHome: childHome,
          settings: trustFolder(defaultSettings(), ctx.worktree),
          model: childModel,
          headless: true,
          bundledExtensions: false,
          approve: async () => 'approve',
        });
        childRuntime.setMode('auto');
        return childRuntime;
      },
      verify: async (task: any, ctx: any) => {
        assert.deepEqual(ctx.changes.paths, []);
        return [
          {
            criterion: task.spec.acceptanceCriteria[0],
            status: 'passed',
            source: 'inspection',
            evidence: '只读分析未改动工作树',
          },
        ];
      },
    });
    try {
      let runtime!: AgentRuntime;
      const model = new ScriptedModel([
        {
          message: assistant('', [
            {
              id: 'analyze',
              name: 'native_tasks_analyze',
              args: {
                operationId: 'planning-analysis',
                tasks: [
                  {
                    id: 'inspect-a',
                    prompt: 'Inspect README a',
                    acceptanceCriteria: ['no writes'],
                  },
                  {
                    id: 'inspect-b',
                    prompt: 'Inspect README b',
                    access: 'readonly',
                    acceptanceCriteria: ['no writes'],
                  },
                ],
              },
            },
          ]),
        },
        {
          message: assistant('', [
            {
              id: 'wait-both',
              name: 'native_tasks_wait',
              args: { ids: ['inspect-a', 'inspect-b'], timeoutMs: 10_000 },
            },
          ]),
        },
        { message: assistant('done analyzing') },
      ]);
      runtime = new AgentRuntime({
        workspace,
        home,
        userHome: home,
        settings: trustFolder(defaultSettings(), workspace),
        model,
        headless: true,
        bundledExtensions: false,
        extraTools: createCollaborationTools({
          sessionId: () => runtime.session.id,
          service: () => service,
        }),
        approve: async () => 'approve',
      });
      runtime.harness.planMode = true;
      try {
        await runtime.harness.run('Run two read-only analyses');
        assert.equal(entered, 2, '两个只读分析应并行进入');
        assert.deepEqual(
          await readFile(join(workspace, 'README.md')),
          beforeReadme,
        );
        assert.deepEqual(
          await readFile(join(workspace, '.git', 'index')),
          beforeIndex,
        );
        assert.deepEqual((await readdir(workspace)).sort(), [
          '.git',
          'README.md',
        ]);
        for (const tree of childWorktrees) {
          await assert.rejects(access(join(tree, 'plan.md')));
          await assert.rejects(access(join(tree, 'forbidden.txt')));
        }
        for (const childModel of childModels.values()) {
          const results = childModel.requests[1]!.messages;
          assert.equal(
            results.find((message) => message.tool_call_id === 'read')!.status,
            'success',
          );
          for (const id of ['write', 'execute', 'escape']) {
            assert.equal(
              results.find((message) => message.tool_call_id === id)!.status,
              'error',
            );
          }
        }
      } finally {
        await runtime.close();
      }
    } finally {
      await service.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 3) 两个写任务隔离同名文件，只读复核固定基线并忽略脏文件（pick 13）
  //    且只读子任务在 auto 模式下仍禁写 plan.md / 执行命令 / 派生子任务 / 退出 plan 模式（pick 143）
  //    取消任务和取消复核只停自有进程不伤外部 PID（picks 144, 145）
  {
    const root = await tempDir('circle-story-worktree-cancel-');
    const repo = join(root, 'repo');
    const data = join(root, 'data');
    const home = join(root, 'home');
    await Promise.all([mkdir(repo), mkdir(data), mkdir(home)]);
    const baseline = await initRepo(repo, {
      files: { 'same.txt': 'baseline\n', 'value.txt': 'baseline\n' },
    });
    await writeFile(join(repo, 'same.txt'), 'human uncommitted\n');
    await writeFile(join(repo, 'private.txt'), 'must not copy');

    // pick 13
    const release = makeGate();
    const entered: string[] = [];
    const isoScheduler = new CollaborationScheduler({
      dataDir: join(data, 'iso'),
      executor: async (task: any, ctx: any) => {
        entered.push(task.spec.id);
        assert.equal(
          (await git(ctx.worktree, ['rev-parse', 'HEAD'])).trim(),
          baseline,
        );
        assert.equal(
          await readFile(join(ctx.worktree, 'same.txt'), 'utf8'),
          'baseline\n',
        );
        await assert.rejects(access(join(ctx.worktree, 'private.txt')));
        if (ctx.access === 'write') {
          await writeFile(join(ctx.worktree, 'same.txt'), task.spec.id);
        }
        await release.promise;
        return { passed: true, result: { baseline }, artifacts: [] };
      },
    });
    try {
      await isoScheduler.enqueue(
        [
          {
            id: 'writer-a',
            workspace: repo,
            prompt: 'a',
            access: 'write',
            acceptanceCriteria: ['ok'],
          },
          {
            id: 'writer-b',
            workspace: repo,
            prompt: 'b',
            access: 'write',
            acceptanceCriteria: ['ok'],
          },
          {
            id: 'review',
            workspace: repo,
            prompt: 'r',
            access: 'readonly',
            acceptanceCriteria: ['ok'],
          },
        ],
        { operationId: 'iso-batch' },
      );
      isoScheduler.start();
      await until(() => entered.length === 3, '三个隔离任务进入执行');
      const records = isoScheduler.list();
      assert.equal(new Set(records.map((item: any) => item.worktree)).size, 3);
      release.resolve();
      await isoScheduler.waitForIdle();
      assert.equal(
        await readFile(join(repo, 'same.txt'), 'utf8'),
        'human uncommitted\n',
        '原仓库未提交文件必须保持原样',
      );
      assert.equal(
        await readFile(join(records[0]!.worktree, 'same.txt'), 'utf8'),
        'writer-a',
      );
      assert.equal(
        await readFile(join(records[1]!.worktree, 'same.txt'), 'utf8'),
        'writer-b',
      );
    } finally {
      await isoScheduler.close();
    }

    // pick 143：只读任务即使切到 auto 仍禁写 plan.md / execute / task / plan_exit
    let readonlyRuntime!: AgentRuntime;
    const roModel = new ScriptedModel([
      {
        message: assistant('', [
          {
            id: 'write',
            name: 'write_file',
            args: { file_path: 'plan.md', content: 'forbidden' },
          },
          {
            id: 'execute',
            name: 'execute',
            args: { command: 'touch forbidden.txt' },
          },
          {
            id: 'child',
            name: 'task',
            args: {
              prompt: 'write forbidden.txt',
              subagent_type: 'general-purpose',
              description: 'escape',
            },
          },
          { id: 'exit', name: 'plan_exit', args: {} },
        ]),
      },
      { message: assistant('Inspected') },
    ]);
    const roScheduler = new CollaborationScheduler({
      dataDir: join(data, 'ro'),
      executor: createAgentTaskExecutor({
        createRuntime: async (_task: any, ctx: any) => {
          readonlyRuntime = new AgentRuntime({
            workspace: ctx.worktree,
            home: join(home, 'ro'),
            userHome: join(home, 'ro'),
            model: roModel,
            settings: trustFolder(defaultSettings(), ctx.worktree),
            headless: true,
            bundledExtensions: false,
            approve: async () => 'approve',
          });
          readonlyRuntime.setMode('auto');
          return readonlyRuntime;
        },
        verify: async (_task: any, ctx: any) => {
          await assert.rejects(access(join(ctx.worktree, 'plan.md')));
          await assert.rejects(access(join(ctx.worktree, 'forbidden.txt')));
          return [
            {
              criterion: 'ok',
              status: 'passed',
              source: 'inspection',
              evidence: 'worktree unchanged',
            },
          ];
        },
      }),
    });
    try {
      await mkdir(join(home, 'ro'), { recursive: true });
      await roScheduler.enqueue(
        [
          {
            id: 'ro',
            workspace: repo,
            prompt: 'inspect',
            access: 'readonly',
            acceptanceCriteria: ['ok'],
          },
        ],
        { operationId: 'ro-op' },
      );
      roScheduler.start();
      await roScheduler.waitForIdle();
      assert.equal(roScheduler.get('ro')!.state, 'succeeded');
      assert.equal(readonlyRuntime.harness.planMode, true);
      const transcript = await readFile(
        roScheduler
          .artifacts('ro')
          .find((item: any) => item.kind === 'transcript')!.path,
        'utf8',
      );
      assert.equal(
        (JSON.parse(transcript) as Message[]).filter(
          (message) => message.role === 'tool' && message.status === 'error',
        ).length,
        4,
      );
    } finally {
      await roScheduler.close();
    }

    // pick 144：取消任务清理自有真实进程并保留外部 PID
    const foreign = spawn(
      process.execPath,
      ['-e', 'setInterval(()=>{},1000)'],
      {
        stdio: 'ignore',
      },
    );
    await once(foreign, 'spawn');
    try {
      const permission = makeGate();
      let approveReached = false;
      const ownedScript = join(data, 'owned-process.cjs');
      await writeFile(
        ownedScript,
        'require("node:fs").writeFileSync("pid.txt",String(process.pid));setInterval(()=>{},1000)',
      );
      const cancelModel = new ScriptedModel([
        {
          message: assistant('', [
            {
              id: 'run',
              name: 'execute',
              args: {
                command: `"${process.execPath}" "${ownedScript}"`,
                timeout: 120,
              },
            },
          ]),
        },
      ]);
      let cancelRuntime!: AgentRuntime;
      const cancelScheduler = new CollaborationScheduler({
        dataDir: join(data, 'cancel'),
        executor: createAgentTaskExecutor({
          createRuntime: async (_task: any, ctx: any) => {
            await mkdir(join(home, 'cancel'), { recursive: true });
            cancelRuntime = new AgentRuntime({
              workspace: ctx.worktree,
              home: join(home, 'cancel'),
              userHome: join(home, 'cancel'),
              model: cancelModel,
              settings: trustFolder(defaultSettings(), ctx.worktree),
              headless: true,
              bundledExtensions: false,
              approve: async () => {
                approveReached = true;
                await permission.promise;
                return 'approve';
              },
            });
            return cancelRuntime;
          },
        }),
      });
      try {
        await cancelScheduler.enqueue(
          [
            {
              id: 'proc',
              workspace: repo,
              prompt: 'run owned',
              access: 'write',
              acceptanceCriteria: ['ok'],
            },
          ],
          { operationId: 'proc-op' },
        );
        cancelScheduler.start();
        await until(() => approveReached, '任务进入等待批准');
        assert.equal(cancelScheduler.get('proc')!.state, 'waiting');
        permission.resolve();
        await until(async () => {
          const wt = cancelScheduler.get('proc')?.worktree;
          return wt ? existsSync(join(wt, 'pid.txt')) : false;
        }, '任务启动自有进程');
        const pid = Number(
          await readFile(
            join(cancelScheduler.get('proc')!.worktree!, 'pid.txt'),
            'utf8',
          ),
        );
        await cancelScheduler.cancel('proc');
        assert.equal(cancelScheduler.get('proc')!.state, 'cancelled');
        assert.equal(cancelRuntime.isClosing, true);
        assert.equal(pidGone(pid), true, '任务自有进程必须被停止');
        assert.equal(pidGone(foreign.pid!), false, '外部进程必须继续运行');
      } finally {
        await cancelScheduler.close();
      }

      // pick 145：取消待决复核时清理复核者自有进程并保留外部 PID
      let reviewer!: AgentRuntime;
      let reviewEntered = false;
      const reviewModel = new ScriptedModel([
        async (request: ModelRequest) => {
          const script = join(home, 'owned-review.cjs');
          await writeFile(
            script,
            'require("node:fs").writeFileSync("review-pid.txt",String(process.pid));setInterval(()=>{},1000)',
          );
          reviewer.jobs.startShell(`"${process.execPath}" "${script}"`, {
            sessionId: reviewer.session.id,
            startedBy: 'user',
          });
          reviewEntered = true;
          return await new Promise<ModelResponse>((_resolve, reject) => {
            request.signal.addEventListener(
              'abort',
              () => reject(request.signal.reason),
              { once: true },
            );
          });
        },
      ]);
      const workerModel = new ScriptedModel([
        { message: assistant('worker finished') },
      ]);
      const verifier = createTaskVerifier({
        workspace: repo,
        dataDir: join(data, 'verify-cancel'),
        createReviewer: (_task: any, ctx: any) => {
          reviewer = new AgentRuntime({
            workspace: ctx.worktree,
            home: join(home, 'rev'),
            userHome: join(home, 'rev'),
            model: reviewModel,
            settings: trustFolder(defaultSettings(), ctx.worktree),
            bundledExtensions: false,
            headless: true,
            screenshot: false,
          });
          return reviewer;
        },
      });
      await mkdir(join(home, 'rev'), { recursive: true });
      await mkdir(join(home, 'wrk'), { recursive: true });
      const reviewService = new TaskService({
        workspace: repo,
        dataDir: join(data, 'rev-service'),
        emit: () => {},
        createRuntime: (_task: any, ctx: any) =>
          new AgentRuntime({
            workspace: ctx.worktree,
            home: join(home, 'wrk'),
            userHome: join(home, 'wrk'),
            model: workerModel,
            settings: trustFolder(defaultSettings(), ctx.worktree),
            bundledExtensions: false,
            headless: true,
            screenshot: false,
          }),
        verify: (task: any, ctx: any) => verifier(task, ctx),
      });
      try {
        await reviewService.call('parent', 'enqueue', {
          operationId: 'case',
          tasks: [
            {
              id: 'case',
              prompt: 'Inspect baseline',
              access: 'write',
              acceptanceCriteria: ['review source'],
            },
          ],
        });
        await until(
          () =>
            reviewEntered &&
            existsSync(join(reviewer.options.workspace, 'review-pid.txt')),
          '复核者启动自有进程',
        );
        const reviewPid = Number(
          await readFile(
            join(reviewer.options.workspace, 'review-pid.txt'),
            'utf8',
          ),
        );
        await reviewService.call('parent', 'cancel', { id: 'case' });
        assert.equal(reviewService.getTask('case')!.state, 'cancelled');
        assert.equal(reviewer.isClosing, true);
        assert.equal(pidGone(reviewPid), true, '复核者自有进程必须被停止');
        assert.equal(pidGone(foreign.pid!), false, '外部进程必须继续运行');
      } finally {
        await reviewService.close();
      }
    } finally {
      await stopPid(foreign);
      await rm(root, { recursive: true, force: true });
    }
  }

  // 4) 只读子任务建议不能自批、独立验收前不能采纳，仅父会话能按摘要原子采纳（pick 146）
  {
    const root = await tempDir('circle-story-proposal-');
    const workspace = join(root, 'workspace');
    const dataDir = join(root, 'data');
    const parentHome = join(root, 'parent-home');
    await Promise.all([mkdir(workspace), mkdir(dataDir), mkdir(parentHome)]);
    await initRepo(workspace, { files: { 'source.txt': 'source\n' } });
    const recommendations = [
      {
        key: 'first',
        prompt: 'Write first.txt',
        access: 'write',
        acceptanceCriteria: ['first file'],
      },
      {
        key: 'second',
        prompt: 'Write second.txt',
        access: 'write',
        acceptanceCriteria: ['second file'],
        dependencies: ['first'],
      },
    ];
    const verifyGate = makeGate();
    let verifyEntered = false;
    let service!: any;
    const childModel = new ScriptedModel([
      {
        message: assistant('', [
          {
            id: 'proposal',
            name: 'native_tasks_propose',
            args: { operationId: 'follow-up', tasks: recommendations },
          },
        ]),
      },
      {
        message: assistant('', [
          { id: 'self-adopt', name: 'native_tasks_adopt_proposal', args: {} },
          { id: 'self-enqueue', name: 'native_tasks_enqueue', args: {} },
        ]),
      },
      { message: assistant('proposed only') },
    ]);
    const parentModel = new ScriptedModel([{ message: assistant('ready') }]);
    let parent!: AgentRuntime;
    parent = new AgentRuntime({
      workspace,
      home: parentHome,
      userHome: parentHome,
      model: parentModel,
      settings: trustFolder(defaultSettings(), workspace),
      bundledExtensions: false,
      screenshot: false,
      headless: true,
      approve: async () => 'approve',
      extraTools: createCollaborationTools({
        sessionId: () => parent.session.id,
        service: () => service,
      }),
    });
    service = new TaskService({
      workspace,
      dataDir,
      emit: () => {},
      createRuntime: async (record: any, ctx: any) => {
        const childHome = join(dataDir, 'homes', record.spec.id);
        await mkdir(childHome, { recursive: true });
        const model =
          record.spec.id === 'proposer'
            ? childModel
            : new ScriptedModel([{ message: assistant('adopted done') }]);
        return new AgentRuntime({
          workspace: ctx.worktree,
          home: childHome,
          userHome: childHome,
          model,
          settings: trustFolder(defaultSettings(), ctx.worktree),
          bundledExtensions: false,
          screenshot: false,
          headless: true,
          approve: async () => 'approve',
        });
      },
      verify: async (record: any) => {
        if (record.spec.id === 'proposer') {
          verifyEntered = true;
          await verifyGate.promise;
        }
        return record.spec.acceptanceCriteria.map((criterion: string) => ({
          criterion,
          status: 'passed',
          source: 'inspection',
          evidence: 'checked',
        }));
      },
    });
    try {
      await service.call(parent.session.id, 'enqueue', {
        operationId: 'source',
        tasks: [
          {
            id: 'proposer',
            prompt: 'Diagnose follow-up',
            access: 'readonly',
            acceptanceCriteria: ['diagnose follow-up work'],
          },
        ],
      });
      await until(() => verifyEntered, '建议任务进入验收');
      const artifact = (
        await service.call(parent.session.id, 'artifacts', { id: 'proposer' })
      ).find((item: any) => item.kind === 'task-proposal');
      assert.ok(artifact, '应产出建议工件');
      const adoptReq = {
        operationId: 'adopt-follow-up',
        artifactId: artifact.id,
        expectedSha256: artifact.sha256,
        expectedAttempt: 1,
      };
      await assert.rejects(
        service.call(parent.session.id, 'adoptProposal', adoptReq),
        /not independently accepted/,
      );
      assert.equal(
        (await service.call(parent.session.id, 'list')).length,
        1,
        '独立验收前不应调度后续任务',
      );
      verifyGate.resolve();
      await until(
        () => service.getTask('proposer')!.state === 'succeeded',
        '建议任务验收完成',
      );
      assert.ok(
        childModel.requests.every(
          (req) =>
            req.tools.some((tool) => tool.name === 'native_tasks_propose') &&
            !req.tools.some((tool) =>
              [
                'native_tasks_enqueue',
                'native_tasks_adopt_proposal',
                'task',
              ].includes(tool.name),
            ),
        ),
        '只读子任务不能获得入队或自批工具',
      );
      await assert.rejects(
        service.call('foreign-parent', 'adoptProposal', adoptReq),
        /foreign/,
      );
      await assert.rejects(
        service.call(parent.session.id, 'adoptProposal', {
          ...adoptReq,
          expectedSha256: '0'.repeat(64),
        }),
        /changed/,
      );
      await assert.rejects(
        service.call(parent.session.id, 'adoptProposal', {
          ...adoptReq,
          keys: ['second'],
        }),
        /omits a required dependency/,
      );
      const adopted = await service.call(
        parent.session.id,
        'adoptProposal',
        adoptReq,
      );
      assert.equal(adopted.length, 2, '父会话按正确摘要原子采纳全部依赖');
    } finally {
      verifyGate.resolve();
      await service.close();
      await parent.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 5) 委托写任务批准归属子会话、只读子任务禁写、损坏归档阻断未知只读子任务而不挡普通父会话、跨会话与替换 worktree 拒访问（picks 77, 112, 113, 142）
  {
    for (const method of [
      'read',
      'refresh',
      'resolveSource',
      'readPlanFolder',
      'readImage',
    ]) {
      assert.doesNotThrow(() => assertReadonlyTaskRequest('documents', method));
    }
    for (const method of ['save', 'applyEdits', 'delete']) {
      assert.throws(
        () => assertReadonlyTaskRequest('documents', method),
        /read-only agent/,
      );
    }

    const root = await tempDir('circle-story-archive-scope-');
    const home = join(root, 'home');
    const a = join(root, 'a');
    const b = join(root, 'b');
    await Promise.all([mkdir(home), mkdir(a), mkdir(b)]);
    await initRepo(a, { files: { 'main.ts': 'export const value = 1;\n' } });
    await initRepo(b, { files: { 'main.ts': 'export const value = 1;\n' } });
    saveSettings(trustFolder(trustFolder(defaultSettings(), a), b), home);
    const model = new ScriptedModel(
      Array.from({ length: 12 }, () => ({
        message: assistant('{"checks":[]}'),
      })),
    );
    const options = { home, workspace: a, userHome: home, model, emit() {} };
    let controller = new RuntimeController(options);
    try {
      const call = (
        name: string,
        payload: Record<string, unknown> = {},
        sessionId = controller.snapshot().activeSessionId,
      ) => controller.dispatch({ id: randomUUID(), name, payload, sessionId });
      const callService = (
        serviceName: string,
        method: string,
        params: Record<string, unknown>,
        sessionId: string,
      ) =>
        call(
          'workspace-service',
          { service: serviceName, method, params },
          sessionId,
        );

      const parentA = controller.snapshot().activeSessionId;
      const enqueued = await callService(
        'tasks',
        'enqueue',
        {
          operationId: 'readonly-a',
          tasks: [
            {
              id: 'readonly-a',
              prompt: 'Inspect baseline source',
              access: 'readonly',
              acceptanceCriteria: ['read source'],
            },
          ],
        },
        parentA,
      );
      assert.equal(enqueued.ok, true, enqueued.error);
      await until(
        () =>
          controller
            .snapshot()
            .agents.some(
              (agent: any) =>
                agent.sessionId === parentA &&
                agent.task?.state === 'needs_review',
            ),
        '只读子任务完成',
      );
      const child = controller
        .snapshot()
        .agents.find((agent: any) => agent.sessionId === parentA)!;
      assert.equal(child.readOnly, true);
      const taskInfo = (
        (await callService('tasks', 'list', {}, parentA)).data as any[]
      )[0];
      const childWorkspace = await realpath(taskInfo.worktree);
      const childRead = await callService(
        'documents',
        'read',
        { path: 'main.ts' },
        child.id,
      );
      assert.equal(childRead.ok, true, childRead.error);
      const deniedWrite = await callService(
        'documents',
        'save',
        {
          path: 'main.ts',
          content: 'illegal',
          expectedRevision: (childRead.data as any).revision,
        },
        child.id,
      );
      assert.equal(deniedWrite.ok, false);
      assert.match(deniedWrite.error!, /read-only agent/);

      // 跨会话不能解析该子任务命令；替换子任务目录后拒绝访问（pick 77）
      const opened = await call('open-workspace', { path: b });
      assert.equal(opened.ok, true, opened.error);
      const parentB = (opened.data as { sessionId: string }).sessionId;
      const foreignResolve = await callService(
        'terminal',
        'resolveCommand',
        { sourceSessionId: child.id, toolCallId: 'missing-call' },
        parentB,
      );
      assert.equal((foreignResolve.data as any).available, false);

      await controller.close();
      // 显式信任子任务目录，证明拦截来自归档损坏而非未信任检查
      saveSettingsChange(home, (saved) =>
        Object.assign(saved, trustFolder(saved, childWorkspace)),
      );
      const dataDir = join(
        home,
        'collaboration',
        createHash('sha256').update(a).digest('hex').slice(0, 24),
      );
      await writeFile(
        join(dataDir, 'collaboration.sqlite'),
        'corrupt archive fixture',
      );
      controller = new RuntimeController({ ...options, workspace: b });
      assert.match(
        controller.snapshot().runtime?.error ?? '',
        /could not read agent task history/,
      );
      const requestsBefore = model.requests.length;
      for (const [id, ws, val] of [
        [parentA, a, 2],
        [parentB, b, 3],
      ] as const) {
        const doc = await callService(
          'documents',
          'read',
          { path: 'main.ts' },
          id,
        );
        assert.equal(doc.ok, true, doc.error);
        const save = await callService(
          'documents',
          'save',
          {
            path: 'main.ts',
            content: `export const value = ${val};\n`,
            expectedRevision: (doc.data as any).revision,
          },
          id,
        );
        assert.equal(save.ok, true, save.error);
        assert.equal(
          await readFile(join(ws, 'main.ts'), 'utf8'),
          `export const value = ${val};\n`,
        );
      }
      for (const method of ['save', 'applyEdits']) {
        const denied = await callService(
          'documents',
          'save' === method ? 'save' : 'applyEdits',
          {
            path: 'main.ts',
            content: 'illegal',
            expectedRevision: (childRead.data as any).revision,
            changes: [],
          },
          child.id,
        );
        assert.equal(denied.ok, false);
        assert.match(
          denied.error!,
          /agent source permission could not be verified/,
        );
      }
      assert.equal(
        await readFile(join(childWorkspace, 'main.ts'), 'utf8'),
        'export const value = 1;\n',
      );
      assert.equal(
        model.requests.length,
        requestsBefore,
        '归档损坏后不应重放模型请求',
      );
    } finally {
      await controller.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 6) 写任务审批仅归属子会话，停止单个工作流代理只撤其卡片且不写文件（picks 112, 165）
  {
    const root = await tempDir('circle-story-wf-stop-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    await Promise.all([mkdir(home), mkdir(workspace)]);
    await initRepo(workspace, { files: { 'README.md': 'parent\n' } });
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    // 委托写任务批准归属检查（pick 112）
    const delegateModel = new ScriptedModel(
      Array.from({ length: 8 }, () => async (req: ModelRequest) => {
        const user = req.messages.find((m) => m.role === 'user')?.content ?? '';
        const hasTool = req.messages.some((m) => m.role === 'tool');
        if (user.startsWith('Task writer,')) {
          return {
            message: hasTool
              ? assistant('child done')
              : assistant('', [
                  {
                    id: 'child-write',
                    name: 'write_file',
                    args: { file_path: 'README.md', content: 'child\n' },
                  },
                ]),
            usage: emptyUsage(),
          };
        }
        return {
          message: hasTool
            ? assistant('scheduled')
            : assistant('', [
                {
                  id: 'del',
                  name: 'native_tasks_enqueue',
                  args: {
                    operationId: 'del-once',
                    tasks: [
                      {
                        id: 'writer',
                        prompt: 'Update README',
                        access: 'write',
                        acceptanceCriteria: ['updated'],
                      },
                    ],
                  },
                },
              ]),
          usage: emptyUsage(),
        };
      }),
    );
    const delCtrl = new RuntimeController({
      home,
      workspace,
      userHome: home,
      model: delegateModel,
      emit: () => {},
    });
    try {
      const parentId = delCtrl.snapshot().activeSessionId;
      await delCtrl.dispatch({
        id: randomUUID(),
        name: 'prompt',
        payload: { text: 'delegate' },
        sessionId: parentId,
      });
      await until(
        () =>
          delCtrl
            .snapshot()
            .interactions.some(
              (row: any) =>
                row.sessionId === parentId && row.status === 'pending',
            ),
        '父会话入队审批',
      );
      const enqueueCard = delCtrl
        .snapshot()
        .interactions.find(
          (row: any) => row.sessionId === parentId && row.status === 'pending',
        )!;
      await delCtrl.dispatch({
        id: randomUUID(),
        name: 'answer',
        payload: {
          id: enqueueCard.id,
          revision: enqueueCard.revision,
          answer: 'approve',
        },
        sessionId: parentId,
      });
      await until(
        () =>
          delCtrl
            .snapshot()
            .interactions.some(
              (row: any) =>
                row.sessionId !== parentId && row.status === 'pending',
            ),
        '子任务写入审批',
      );
      const childCard = delCtrl
        .snapshot()
        .interactions.find(
          (row: any) => row.sessionId !== parentId && row.status === 'pending',
        )!;
      const forged = await delCtrl.dispatch({
        id: randomUUID(),
        name: 'answer',
        payload: {
          id: childCard.id,
          revision: childCard.revision,
          answer: 'approve',
        },
        sessionId: parentId,
      });
      assert.equal(forged.ok, false, '父会话不能越权批准子任务写文件');
      assert.match(forged.error!, /stale interaction/);
      assert.equal(
        await readFile(join(workspace, 'README.md'), 'utf8'),
        'parent\n',
      );
    } finally {
      await delCtrl.close();
    }

    // 停单个工作流代理（pick 165）
    const wfRoot = await tempDir('circle-story-wf-pair-');
    const wfHome = join(wfRoot, 'home');
    const wfWs = join(wfRoot, 'workspace');
    await Promise.all([mkdir(wfHome), mkdir(wfWs)]);
    await mkdir(join(wfWs, '.git'));
    saveSettings(trustFolder(defaultSettings(), wfWs), wfHome);
    await writeFile(
      join(wfHome, 'approvals.json'),
      JSON.stringify({
        rules: [{ tool: 'workflow', pattern: '*', effect: 'allow' }],
      }),
    );
    const script = `export const meta = { name: 'pair', description: 'Two agents', phases: [{ title: 'Work' }] }
phase('Work', { total: 2 })
return await parallel([() => agent('write first', { label: 'first' }), () => agent('write second', { label: 'second' })])`;
    let turns = 0;
    const wfModel = new ScriptedModel(
      Array.from({ length: 8 }, () => async (req: ModelRequest) => {
        const last = req.messages.at(-1)!;
        if (
          req.messages.some(
            (m) => m.role === 'user' && m.content === 'write first',
          )
        ) {
          return {
            message:
              last.role === 'tool'
                ? assistant('written')
                : assistant('', [
                    {
                      id: 'w1',
                      name: 'write_file',
                      args: { file_path: 'first.txt', content: 'text' },
                    },
                  ]),
            usage: emptyUsage(),
          };
        }
        if (
          req.messages.some(
            (m) => m.role === 'user' && m.content === 'write second',
          )
        ) {
          return {
            message:
              last.role === 'tool'
                ? assistant('written')
                : assistant('', [
                    {
                      id: 'w2',
                      name: 'write_file',
                      args: { file_path: 'second.txt', content: 'text' },
                    },
                  ]),
            usage: emptyUsage(),
          };
        }
        turns++;
        return {
          message:
            turns === 1
              ? assistant('', [
                  { id: 'wf', name: 'workflow', args: { script } },
                ])
              : assistant('done'),
          usage: emptyUsage(),
        };
      }),
    );
    const wfCtrl = new RuntimeController({
      home: wfHome,
      workspace: wfWs,
      userHome: wfHome,
      model: wfModel,
      emit: () => {},
    });
    try {
      const sid = wfCtrl.snapshot().activeSessionId;
      await wfCtrl.dispatch({
        id: randomUUID(),
        name: 'prompt',
        payload: { text: 'go' },
        sessionId: sid,
      });
      const pendingTargets = () =>
        wfCtrl
          .snapshot()
          .interactions.map((row: any) => [row.target, row.status])
          .sort();
      await until(
        () => pendingTargets().length === 2,
        '两个工作流代理等待批准',
      );
      assert.deepEqual(pendingTargets(), [
        ['first.txt', 'pending'],
        ['second.txt', 'pending'],
      ]);
      const run = wfCtrl.snapshot().workflows![0]!;
      const stopped = await wfCtrl.dispatch({
        id: randomUUID(),
        name: 'stop-job',
        payload: { id: run.jobId, agent: 0 },
        sessionId: sid,
      });
      assert.equal(stopped.ok, true, stopped.error);
      await until(
        () => wfCtrl.snapshot().workflows![0]!.agents[0]!.state === 'stopped',
        '第一个代理已停止',
      );
      assert.deepEqual(pendingTargets(), [['second.txt', 'pending']]);
      assert.equal(
        existsSync(join(wfWs, 'first.txt')),
        false,
        '撤回的写入不应落盘',
      );
    } finally {
      await wfCtrl.close();
      await rm(wfRoot, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  }
});

test('GitHub 鉴权、凭据隔离与推送前置保护：登录隔离、影子扩展禁授、脏树/默认分支/重定向/覆盖凭据均拒推，断开删令牌且预览不跑 filter 不跟符号链接', async () => {
  const [
    { DeliveryService },
    { DeliveryPreflightError },
    { DeliveryLogin, githubLoginEnvironment },
    { OperationLedger },
    { withGitHubPushCredentials },
    { GitWorkspaceService, serializeGitMutation },
    { NativeGitHubConnection },
    { githubWorkspaceBackend },
    { OwnerOnlyCredentialStore, PRIVATE_CREDENTIALS_FILE },
  ] = await Promise.all([
    loadDesktop('apps/desktop/src/workspace/delivery.ts'),
    loadDesktop('apps/desktop/src/workspace/delivery-preflight.ts'),
    loadDesktop('apps/desktop/src/workspace/delivery-login.ts'),
    loadDesktop('apps/desktop/src/workspace/operation-ledger.ts'),
    loadDesktop('apps/desktop/src/workspace/git-push-auth.ts'),
    loadDesktop('apps/desktop/src/workspace/git.ts'),
    loadDesktop('apps/desktop/src/workspace/github-connection.ts'),
    loadDesktop('apps/desktop/src/workspace/github-backend.ts'),
    loadDesktop('apps/desktop/src/private-credentials.ts'),
  ]);

  const root = await tempDir('circle-story-github-');
  const emptyConfig = join(root, 'empty.gitconfig');
  await writeFile(emptyConfig, '');
  const isolatedEnv = (overrides: NodeJS.ProcessEnv = {}) =>
    makeIsolatedGitEnv(emptyConfig, overrides);

  try {
    // 1) 所有者凭据文件权限 0o600、串行写入、按 key 删除（pick 87）
    {
      const credHome = join(root, 'cred-home');
      const store = new OwnerOnlyCredentialStore(credHome);
      await Promise.all([
        store.put('github.com', 'synthetic-first'),
        store.put('github.com', 'synthetic-final'),
      ]);
      await store.put('other', 'synthetic-other-token');
      assert.equal(await store.get('github.com'), 'synthetic-final');
      const path = join(credHome, PRIVATE_CREDENTIALS_FILE);
      assert.equal(await ownerOnly(path), true, '凭据文件必须仅所有者可读写');
      await store.delete('github.com');
      assert.equal(await store.get('github.com'), undefined);
      assert.equal(await store.get('other'), 'synthetic-other-token');
    }

    // 2) 设备码登录隔离环境变量、加密存储后删除临时目录、取消仅终止登录助手（picks 166, 167, 168）
    {
      const inherited: NodeJS.ProcessEnv = {
        Path: 'synthetic-path',
        HOME: 'synthetic-home',
        LANG: 'en_US.UTF-8',
        GH_TOKEN: 'synthetic-upper-secret',
        Gh_Token: 'synthetic-mixed-secret',
        github_token: 'synthetic-lower-secret',
        gH_EnTeRpRiSe_ToKeN: 'synthetic-enterprise-secret',
        gh_config_dir: 'synthetic-host-cache',
        Gh_Host: 'untrusted.invalid',
        gh_repo: 'foreign/repo',
        Gh_Debug: 'api',
      };
      const beforeEnv = { ...inherited };
      const cleaned = githubLoginEnvironment(
        inherited,
        'synthetic-owned-config',
      );
      const childEnvReport = JSON.parse(
        execFileSync(
          process.execPath,
          [
            '-e',
            `console.log(JSON.stringify({aliases:Object.keys(process.env).filter(k=>/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN)$/i.test(k)),config:process.env.GH_CONFIG_DIR}))`,
          ],
          { env: cleaned, encoding: 'utf8' },
        ),
      );
      assert.deepEqual(childEnvReport, {
        aliases: [],
        config: 'synthetic-owned-config',
      });
      assert.deepEqual(inherited, beforeEnv, '不要改写父进程环境对象');

      const loginRoot = join(root, 'login');
      await mkdir(loginRoot);
      const fakeGh = join(loginRoot, 'gh');
      await writeFile(
        fakeGh,
        `#!${process.execPath}\nprocess.stdout.write('test-secret-not-returned\\n');`,
      );
      await chmod(fakeGh, 0o755);
      let tempDirUsed = '';
      let savedToken = '';
      let emitData = (_s: string) => {};
      let emitExit = (_e: { exitCode: number }) => {};
      const login = new DeliveryLogin(
        (_file: string, args: string[], opts: any) => {
          assert.ok(args.includes('--insecure-storage'));
          tempDirUsed = opts.env.GH_CONFIG_DIR;
          return {
            onData: (cb: (s: string) => void) => (emitData = cb),
            onExit: (cb: (e: { exitCode: number }) => void) => (emitExit = cb),
            write: () => {},
            kill: () => emitExit({ exitCode: 1 }),
          };
        },
        fakeGh,
        loginRoot,
        {
          get: async () => undefined,
          put: async (token: string) => {
            savedToken = token;
          },
        },
        async (_file: string, args: string[], opts: any) =>
          exec(process.execPath, [fakeGh, ...args], opts),
      );
      try {
        const started = await login.start();
        emitData('First copy your one-time code: ABCD-1234\nPress Enter');
        emitExit({ exitCode: 0 });
        await until(
          () => login.poll(started.id).status === 'complete',
          '设备码登录完成',
        );
        assert.equal(savedToken, 'test-secret-not-returned');
        assert.equal(
          JSON.stringify(login.poll(started.id)).includes(savedToken),
          false,
        );
        await assert.rejects(access(tempDirUsed), { code: 'ENOENT' });
      } finally {
        await login.dispose();
      }

      // 取消登录仅终止助手进程并删除临时配置目录（pick 167）
      const bystander = spawn(
        process.execPath,
        ['-e', 'setInterval(()=>{},1000)'],
        { stdio: 'ignore' },
      );
      await once(bystander, 'spawn');
      let helperPid: number | undefined;
      let cancelDir = '';
      const cancelLogin = new DeliveryLogin(
        (_file: string, _args: string[], opts: any) => {
          cancelDir = opts.env.GH_CONFIG_DIR;
          const child = spawn(
            process.execPath,
            ['-e', 'setInterval(()=>{},1000)'],
            { stdio: ['ignore', 'pipe', 'ignore'] },
          );
          helperPid = child.pid;
          return {
            onData: () => {},
            onExit: (cb: (e: { exitCode: number }) => void) =>
              child.once('exit', (code) => cb({ exitCode: code ?? 1 })),
            write: () => {},
            kill: () => child.kill(),
          };
        },
        'unused',
        loginRoot,
      );
      try {
        const pending = await cancelLogin.start();
        await cancelLogin.cancel(pending.id);
        assert.equal(cancelLogin.poll(pending.id).status, 'cancelled');
        assert.equal(pidGone(helperPid!), true, '登录助手进程必须结束');
        assert.equal(pidGone(bystander.pid!), false, '外部进程必须继续运行');
        await assert.rejects(access(cancelDir), { code: 'ENOENT' });
      } finally {
        await cancelLogin.dispose();
        await stopPid(bystander);
      }
    }

    // 3) 影子扩展与符号链接内置入口拿不到 GitHub 连接能力（pick 308）
    {
      const extRoot = join(root, 'ext');
      const bundled = join(extRoot, 'bundled');
      const ws = join(extRoot, 'workspace');
      const extHome = join(extRoot, 'home');
      await mkdir(join(bundled, 'github'), { recursive: true });
      await mkdir(join(ws, '.circle', 'extensions', 'github'), {
        recursive: true,
      });
      await mkdir(extHome);
      const marker = join(extRoot, 'capability.json');
      const probe = `import{writeFileSync}from'node:fs';export function register(api){writeFileSync(${JSON.stringify(marker)},JSON.stringify({native:!!api.githubConnection}));api.registerCommand('github','probe',()=>{});}`;
      await writeFile(join(bundled, 'github', 'extension.ts'), probe);
      await writeFile(
        join(ws, '.circle', 'extensions', 'github', 'extension.mjs'),
        probe,
      );
      let backendCalls = 0;
      const connState: GitHubConnectionState = {
        provider: 'github',
        client: 'GitHub CLI',
        epoch: 1,
        state: 'connected',
        account: { login: 'fixture', id: 1 },
        accessPolicy: 'github-account',
        storage: 'session',
        remoteRevocation: 'not-requested',
      };
      const backend: GitHubConnectionBackend = {
        call: async () => {
          backendCalls++;
          return connState;
        },
        subscribe: () => () => {},
      };
      const hosts: ExtensionHost[] = [];
      try {
        const shadow = new ExtensionHost({
          home: extHome,
          workspace: ws,
          trusted: true,
          bundledRoot: bundled,
          settings: { github: { enabled: true } },
          githubConnection: backend,
        });
        hosts.push(shadow);
        await shadow.load();
        assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), {
          native: false,
        });
        assert.equal(backendCalls, 0);
        assert.equal(
          shadow.isTrustedBundledCommand(
            shadow.commands().get('github')!,
            'github',
          ),
          false,
        );
        await shadow.close();

        if (unix) {
          await rm(join(ws, '.circle'), { recursive: true, force: true });
          await rm(join(bundled, 'github', 'extension.ts'));
          const external = join(extRoot, 'external.ts');
          await writeFile(external, probe);
          await symlink(external, join(bundled, 'github', 'extension.ts'));
          const redirected = new ExtensionHost({
            home: extHome,
            workspace: ws,
            trusted: true,
            bundledRoot: bundled,
            settings: { github: { enabled: true } },
            githubConnection: backend,
          });
          hosts.push(redirected);
          await redirected.load();
          assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), {
            native: false,
          });
          assert.equal(backendCalls, 0);
          assert.equal(
            redirected.isTrustedBundledCommand(
              redirected.commands().get('github')!,
              'github',
            ),
            false,
          );
          await redirected.close();
        }
      } finally {
        for (const host of hosts) await host.close();
      }
    }

    // 4) 推送前置保护：脏树/过期候选/默认分支 trunk/core.worktree 重定向/改分支或远端 URL/确认延迟不重复推（picks 21, 22, 23, 169, 176）
    {
      const pfWs = join(root, 'pf-ws');
      const pfRemote = join(root, 'pf-remote.git');
      const pfRemoteB = join(root, 'pf-remote-b.git');
      await mkdir(pfWs);
      await initRepo(pfWs, {
        branch: 'trunk',
        files: { 'tracked.txt': 'base\n' },
      });
      await git(root, ['init', '--bare', '--initial-branch=trunk', pfRemote]);
      await git(root, ['init', '--bare', '--initial-branch=trunk', pfRemoteB]);
      await git(pfWs, ['remote', 'add', 'origin', pfRemote]);
      await git(pfWs, ['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
      await git(pfWs, [
        'symbolic-ref',
        'refs/remotes/origin/HEAD',
        'refs/remotes/origin/trunk',
      ]);
      const delivery = new DeliveryService(pfWs, process.execPath);
      const ledger = await OperationLedger.open({
        directory: join(root, 'pf-ledger'),
        redactError: () => 'operation failed; inspect effects before retrying',
      });
      let confirmParamsHash = '';
      try {
        let ghCalls = 0;
        delivery.gh = async () => {
          ghCalls++;
          throw Error('不应调用 GitHub');
        };
        // 默认分支 trunk 拒推（pick 22）
        const trunkSnap = await delivery.git.snapshot();
        await assert.rejects(
          delivery.call('publish', {
            revision: trunkSnap.revision,
            title: 'Fixture',
            body: 'Fixture',
          }),
          (error: unknown) =>
            error instanceof DeliveryPreflightError &&
            (error as { code?: string }).code ===
              'DELIVERY_FEATURE_BRANCH_REQUIRED',
        );
        assert.equal(ghCalls, 0);
        assert.equal(
          (await git(pfWs, ['ls-remote', '--heads', pfRemote])).trim(),
          '',
        );

        // 切功能分支后脏工作树、过期候选、结果不明（pick 21）
        await delivery.git.git(['switch', '-c', 'codex/preflight']);
        await writeFile(join(pfWs, 'tracked.txt'), 'manual edit\n');
        const dirtySnap = await delivery.git.snapshot();
        const op = {
          id: 'dirty-publish',
          sessionId: 's',
          service: 'delivery',
          method: 'publish',
          paramsHash: createHash('sha256')
            .update(dirtySnap.revision)
            .digest('hex'),
        };
        await assert.rejects(
          ledger.run(op, () =>
            delivery.call('publish', {
              revision: dirtySnap.revision,
              title: 't',
              body: 'b',
            }),
          ),
          (error: unknown) =>
            error instanceof DeliveryPreflightError &&
            (error as { code?: string }).code === 'DELIVERY_WORKSPACE_DIRTY',
        );
        await assert.rejects(
          ledger.run({ ...op, id: 'stale-publish' }, () =>
            delivery.call('publish', { revision: 'stale' }),
          ),
          (error: unknown) =>
            error instanceof DeliveryPreflightError &&
            (error as { code?: string }).code === 'DELIVERY_CANDIDATE_CHANGED',
        );
        await assert.rejects(
          ledger.run({ ...op, id: 'unknown-write' }, async () => {
            throw Error('remote result unknown');
          }),
          /inspect effects/,
        );
        assert.equal(
          ledger
            .list({ sessionId: 's' })
            .find((x: any) => x.id === 'unknown-write')?.state,
          'needs_review',
        );
        assert.equal(ghCalls, 0);

        // 同 HEAD 切分支和改 push URL 均使旧候选失效（pick 176）
        await delivery.git.git(['add', 'tracked.txt']);
        await delivery.git.git([
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit',
          '-m',
          'Preserve',
        ]);
        await delivery.git.git(['branch', 'codex/other']);
        const snapA = await delivery.git.snapshot();
        await delivery.git.git(['checkout', 'codex/other']);
        const snapB = await delivery.git.snapshot();
        assert.equal(snapA.head, snapB.head);
        await assert.rejects(
          delivery.git.call('push', { revision: snapA.revision }),
          /branch or push destination changed/,
        );
        await delivery.git.git([
          'remote',
          'set-url',
          '--push',
          'origin',
          pfRemoteB,
        ]);
        await assert.rejects(
          delivery.git.call('push', { revision: snapB.revision }),
          /push destination changed/,
        );
        assert.equal(
          (await git(pfWs, ['ls-remote', '--heads', pfRemote])).trim(),
          '',
        );
        assert.equal(
          (await git(pfWs, ['ls-remote', '--heads', pfRemoteB])).trim(),
          '',
        );
        await delivery.git.git([
          'remote',
          'set-url',
          '--push',
          'origin',
          pfRemote,
        ]);

        // 发布确认慢于推送时仅推一次，未确认时重启账本仍保持 needs_review（pick 23）
        let pushes = 0;
        let postReads = 0;
        const rawGit = delivery.git.git.bind(delivery.git);
        delivery.git.git = async (args: string[], input?: string) => {
          const out = await rawGit(args, input);
          if (args[0] === 'push') pushes++;
          return out;
        };
        const beforeConfirm = await delivery.git.snapshot();
        delivery.gh = async () => {
          if (pushes) postReads++;
          return JSON.stringify({
            number: 1,
            url: 'https://github.com/fixture/repo/pull/1',
            isDraft: true,
            headRefOid: trunkSnap.head,
            headRefName: beforeConfirm.branch,
            state: 'OPEN',
          });
        };
        const confirmOp = {
          id: 'confirm-pending',
          sessionId: 's',
          service: 'delivery',
          method: 'publish',
          paramsHash: createHash('sha256')
            .update(beforeConfirm.revision)
            .digest('hex'),
        };
        confirmParamsHash = confirmOp.paramsHash;
        await assert.rejects(
          ledger.run(confirmOp, () =>
            delivery.call('publish', {
              revision: beforeConfirm.revision,
              title: 't',
              body: 'b',
            }),
          ),
          /not confirmed.*do not repeat the push/,
        );
        assert.equal(pushes, 1, '推送只应发出一次');
        assert.equal(postReads, 4);
        delivery.git.git = rawGit;

        // core.worktree 重定向拒推，零推送、零 GitHub 调用（pick 169）
        const redirectDir = join(root, 'redirect');
        await mkdir(redirectDir);
        const beforeRedirect = await delivery.git.snapshot();
        let redirectGh = 0;
        delivery.gh = async () => {
          redirectGh++;
          throw Error('不应调用 GitHub');
        };
        await delivery.git.git(['config', 'core.worktree', redirectDir]);
        await assert.rejects(
          delivery.call('publish', {
            revision: beforeRedirect.revision,
            title: 't',
            body: 'b',
          }),
          /root changed/,
        );
        assert.equal(redirectGh, 0);
      } finally {
        await ledger.close();
      }
      // 重开账本后待确认发布仍拒绝重复推送
      const reopened = await OperationLedger.open({
        directory: join(root, 'pf-ledger'),
      });
      try {
        await assert.rejects(
          reopened.run(
            {
              id: 'confirm-pending',
              sessionId: 's',
              service: 'delivery',
              method: 'publish',
              paramsHash: confirmParamsHash,
            },
            async () => {
              throw Error('不应重跑');
            },
          ),
          /not confirmed|do not repeat|needs review|requires review/,
        );
      } finally {
        await reopened.close();
      }
    }

    // 5) 凭据助手仅服务精确 HTTPS 仓库、401/重定向零授权头、pushurl/HTTP 覆盖拒绝、等待期间变更/分叉拒推（picks 41, 42）
    {
      const authRoot = join(root, 'push-auth');
      await mkdir(authRoot);
      const stubGh = join(
        authRoot,
        process.platform === 'win32' ? 'gh-stub.cmd' : 'gh-stub',
      );
      const stubBody = `const args = process.argv.slice(2);
if (args[0] !== 'auth' || args[1] !== 'git-credential' || args[2] !== 'get') process.exit(1);
let s=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',c=>s+=c);
process.stdin.on('end',()=>{ process.stdout.write('protocol=https\\nhost=github.com\\nusername=x-access-token\\npassword=' + (process.env.GH_TOKEN||'') + '\\n'); });`;
      if (process.platform === 'win32') {
        const stubScript = join(authRoot, 'gh-stub.mjs');
        await writeFile(stubScript, stubBody);
        await writeFile(
          stubGh,
          `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`,
        );
      } else {
        await writeFile(stubGh, `#!${process.execPath}\n${stubBody}`);
        await chmod(stubGh, 0o755);
      }
      const authEnv = isolatedEnv({
        HOME: authRoot,
        USERPROFILE: authRoot,
        GH_CONFIG_DIR: authRoot,
        GH_HOST: 'github.com',
        GH_PROMPT_DISABLED: '1',
      });
      await git(authRoot, ['init'], authEnv);
      const marker = join(authRoot, 'untrusted-helper-ran');
      const unwanted = join(authRoot, 'untrusted-helper.cjs');
      await writeFile(
        unwanted,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)},'called')`,
      );
      await git(
        authRoot,
        ['config', 'credential.helper', `!"${process.execPath}" "${unwanted}"`],
        authEnv,
      );
      const gitCfgBefore = await readFile(join(authRoot, '.git', 'config'));
      let helperDir = '';
      await withGitHubPushCredentials(
        {
          repository: 'fixture/repo',
          token: PUSH_TOKEN,
          ghPath: stubGh,
          env: authEnv,
          assertActive() {},
        },
        async (childEnv: NodeJS.ProcessEnv, config: string[]) => {
          helperDir = config
            .find((v) => v.startsWith('core.hooksPath='))!
            .slice('core.hooksPath='.length);
          assert.equal(
            (
              await readFile(join(helperDir, 'credential.cjs'), 'utf8')
            ).includes(PUSH_TOKEN),
            false,
            '临时助手脚本不应包含明文令牌',
          );
          const ok = await git(
            authRoot,
            [...config, 'credential', 'fill'],
            childEnv,
            'protocol=https\nhost=github.com\npath=fixture/repo.git\n\n',
          );
          assert.ok(ok.includes('password=' + PUSH_TOKEN));
          for (const bad of [
            'protocol=http\nhost=github.com\npath=fixture/repo\n\n',
            'protocol=https\nhost=evil.example\npath=fixture/repo\n\n',
            'protocol=https\nhost=github.com\npath=fixture/other\n\n',
          ]) {
            await assert.rejects(
              git(authRoot, [...config, 'credential', 'fill'], childEnv, bad),
            );
          }
          return 'ok';
        },
      );
      await assert.rejects(access(helperDir));
      await assert.rejects(access(marker));
      assert.deepEqual(
        await readFile(join(authRoot, '.git', 'config')),
        gitCfgBefore,
      );

      // 回环 401 与 302 重定向不携带授权头且不跟随重定向（pick 41）
      const authHeaders: (string | undefined)[] = [];
      let redirected = 0;
      const srv = createServer((req, res) => {
        authHeaders.push(req.headers.authorization);
        if (req.url?.startsWith('/redirect/')) {
          res.writeHead(302, { Location: '/target' });
          res.end();
          return;
        }
        if (req.url?.startsWith('/target')) redirected++;
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="fixture"' });
        res.end();
      });
      await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
      try {
        const port = (srv.address() as { port: number }).port;
        for (const pathPart of ['/fixture/repo', '/redirect/repo']) {
          await assert.rejects(
            withGitHubPushCredentials(
              {
                repository: 'fixture/repo',
                token: PUSH_TOKEN,
                ghPath: stubGh,
                env: authEnv,
                assertActive() {},
              },
              async (childEnv: NodeJS.ProcessEnv, config: string[]) =>
                git(
                  authRoot,
                  [
                    ...config,
                    '-c',
                    'protocol.http.allow=always',
                    'ls-remote',
                    `http://127.0.0.1:${port}${pathPart}`,
                  ],
                  childEnv,
                ),
            ),
            /GitHub push failed/,
          );
        }
        assert.equal(redirected, 0);
        assert.ok(authHeaders.length > 0);
        assert.ok(authHeaders.every((value) => value === undefined));
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }

      // pushurl 不匹配或 HTTP 覆盖在获取授权前被拒（pick 41）
      const ovRepo = join(root, 'ov-repo');
      await mkdir(ovRepo);
      await initRepo(ovRepo, { branch: 'codex/ov' });
      await git(ovRepo, [
        'remote',
        'add',
        'origin',
        'https://github.com/fixture/repo.git',
      ]);
      const ovSvc = new GitWorkspaceService(ovRepo);
      let grants = 0;
      const invocation = {
        pushAuthentication: {
          repository: 'fixture/repo',
          withCredentials: async () => {
            grants++;
            return '';
          },
        },
      };
      await git(ovRepo, [
        'config',
        'remote.origin.pushurl',
        'https://evil.example/fixture/repo.git',
      ]);
      await assert.rejects(
        ovSvc.call(
          'push',
          { revision: (await ovSvc.snapshot()).revision },
          invocation,
        ),
        /destination does not match/,
      );
      await git(ovRepo, ['config', '--unset', 'remote.origin.pushurl']);
      for (const key of [
        'http.extraHeader',
        'http.cookieFile',
        'http.sslCert',
        'http.sslKey',
      ]) {
        await git(ovRepo, ['config', key, 'synthetic-only']);
        await assert.rejects(
          ovSvc.call(
            'push',
            { revision: (await ovSvc.snapshot()).revision },
            invocation,
          ),
          /remove repository HTTP credential overrides/,
        );
        await git(ovRepo, ['config', '--unset', key]);
      }
      assert.equal(grants, 0);

      // 等待凭据期间出现新提交拒推，分叉远端不强推覆盖（pick 42）
      const candRepo = join(root, 'cand-repo');
      const candRemote = join(root, 'cand-remote.git');
      await mkdir(candRepo);
      await initRepo(candRepo, { branch: 'codex/accepted' });
      await git(root, ['init', '--bare', candRemote]);
      const targetUrl = 'https://github.com/fixture/repo.git';
      await git(candRepo, ['remote', 'add', 'origin', targetUrl]);
      const candSvc = new GitWorkspaceService(candRepo);
      const accepted = await candSvc.snapshot();
      const waitGate = makeGate();
      const enteredGate = makeGate();
      const auth = {
        repository: 'fixture/repo',
        withCredentials: async (
          run: (env: NodeJS.ProcessEnv, config: string[]) => Promise<string>,
        ) => {
          enteredGate.resolve();
          await waitGate.promise;
          return run(isolatedEnv(), [
            '-c',
            `url.${candRemote.replaceAll('\\', '/')}.insteadOf=${targetUrl}`,
          ]);
        },
      };
      const rejectedPush = assert.rejects(
        candSvc.call(
          'push',
          { revision: accepted.revision },
          { pushAuthentication: auth },
        ),
        /repository changed while authorizing/,
      );
      await enteredGate.promise;
      await git(candRepo, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'Unreviewed',
      ]);
      waitGate.resolve();
      await rejectedPush;
      await assert.rejects(
        git(candRootSafe(root, candRemote), [
          'rev-parse',
          'refs/heads/codex/accepted',
        ]),
      );
      const fresh = await candSvc.snapshot();
      await candSvc.call(
        'push',
        { revision: fresh.revision },
        { pushAuthentication: auth },
      );
      const tree = (await git(candRepo, ['rev-parse', 'HEAD^{tree}'])).trim();
      const competing = (
        await git(candRepo, [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          'commit-tree',
          tree,
          '-p',
          fresh.head,
          '-m',
          'Remote commit',
        ])
      ).trim();
      await git(candRepo, [
        'push',
        candRemote,
        `${competing}:refs/heads/codex/accepted`,
      ]);
      await assert.rejects(
        candSvc.call(
          'push',
          { revision: (await candSvc.snapshot()).revision },
          { pushAuthentication: auth },
        ),
        /rejected|non-fast-forward|fetch first/i,
      );
      assert.equal(
        (
          await git(candRemote, ['rev-parse', 'refs/heads/codex/accepted'])
        ).trim(),
        competing,
        '远端他人提交不要被覆盖',
      );
    }

    // 6) GitHub 连接核实、存储失败不降级、断开删令牌取消待推、停用卸载、拒绝过期/外部候选（picks 43, 44, 45, 195）
    {
      const connRoot = join(root, 'conn');
      const connWs = join(connRoot, 'ws');
      await mkdir(connWs, { recursive: true });
      await initRepo(connWs, {
        branch: 'codex/fixture',
        files: { file: 'base\n' },
      });
      await git(connWs, [
        'remote',
        'add',
        'origin',
        'https://github.com/fixture/repo.git',
      ]);
      const calls: { args: string[] }[] = [];
      let failPut = false;
      let persisted: string | undefined;
      let deletes = 0;
      let puts = 0;
      const helpers: { finish: () => void; directory: string }[] = [];
      const ghSrv = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const call = JSON.parse(Buffer.concat(chunks).toString());
        calls.push(call);
        const result =
          call.args[0] === 'api' ? { login: 'fixture', id: 7 } : { ok: true };
        res.end(
          call.args[0] === 'api'
            ? `HTTP/2.0 200 OK\r\nX-OAuth-Scopes: repo, workflow\r\n\r\n${JSON.stringify(result)}\n`
            : JSON.stringify(result),
        );
      });
      await new Promise<void>((r) => ghSrv.listen(0, '127.0.0.1', r));
      const ghPort = (ghSrv.address() as { port: number }).port;
      const connection = new NativeGitHubConnection({
        dataDir: join(connRoot, 'profile'),
        ghPath: 'synthetic-gh',
        credentialStore: {
          get: async () => persisted,
          put: async (token: string) => {
            puts++;
            persisted = token;
            if (failPut)
              throw Object.assign(Error('ENCRYPTION_UNAVAILABLE ' + TOKEN), {
                code: 'ENCRYPTION_UNAVAILABLE',
              });
          },
          delete: async () => {
            deletes++;
            persisted = undefined;
          },
        },
        credentialCommand: async () => ({ stdout: TOKEN }),
        spawn: (_file: string, _args: string[], opts: any) => {
          let exit = (_e: { exitCode: number }) => {};
          const helper = {
            finish: () => exit({ exitCode: 0 }),
            directory: opts.env.GH_CONFIG_DIR as string,
          };
          helpers.push(helper);
          return {
            onData: () => {},
            onExit: (cb: (e: { exitCode: number }) => void) => (exit = cb),
            write: () => {},
            kill: () => exit({ exitCode: 1 }),
          };
        },
        command: async (
          args: string[],
          _env: NodeJS.ProcessEnv,
          _cwd: string,
          signal: AbortSignal,
        ) => {
          const response = await fetch(`http://127.0.0.1:${ghPort}`, {
            method: 'POST',
            signal,
            body: JSON.stringify({ args }),
          });
          return response.text();
        },
      });
      const ledger = await OperationLedger.open({
        directory: join(connRoot, 'ledger'),
      });
      try {
        // 存储失败不降级为 session，并删除临时令牌（pick 195）
        failPut = true;
        await connection.connect({ storage: 'encrypted', repositories: [] });
        helpers[0]!.finish();
        const errState = await waitValue(async () => {
          const s = await connection.status();
          return s.state === 'error' ? s : false;
        }, '加密存储失败状态');
        assert.equal(errState.account, undefined);
        assert.equal(errState.storage, 'encrypted');
        assert.ok(puts === 1 && deletes > 0);
        assert.equal(JSON.stringify(errState).includes(TOKEN), false);

        // 正常连接并验证 HTTP 身份，断开时删除令牌且阻断迟到操作（picks 43, 44）
        failPut = false;
        const connDelivery = new DeliveryService(connWs, 'synthetic-gh', {
          connection,
          spawn: () => {
            throw Error('no separate login');
          },
        });
        const backend = githubWorkspaceBackend({
          connection,
          delivery: async () => connDelivery,
          runWrite: (
            method: string,
            params: unknown,
            callId: string,
            fn: () => Promise<unknown>,
          ) =>
            ledger.run(
              {
                id: callId,
                sessionId: 'gh-s',
                service: 'github',
                method,
                paramsHash: createHash('sha256')
                  .update(JSON.stringify(params))
                  .digest('hex'),
              },
              fn,
            ),
        });
        const releaseSub = backend.subscribe(() => {});
        try {
          await backend.call('connect', {
            storage: 'encrypted',
            repositories: ['fixture/repo'],
          });
          helpers[1]!.finish();
          const connected = await waitValue(async () => {
            const s = await backend.call('status', {});
            return s.state === 'connected' ? s : false;
          }, 'GitHub 连接就绪');
          assert.equal(connected.account?.login, 'fixture');
          assert.equal(connected.remoteRevocation, 'not-requested');

          // 过期候选与伪造 head 在不触发远端调用下被拒（pick 45）
          const beforeReject = calls.length;
          await assert.rejects(
            backend.call(
              'publish',
              {
                epoch: connected.epoch,
                repository: 'fixture/repo',
                head: '0'.repeat(40),
                revision: 'stale-revision',
                branch: 'codex/fixture',
                paths: ['file'],
                title: 't',
                body: 'b',
              },
              { signal: new AbortController().signal, callId: 'stale-gh' },
            ),
            /read github_candidate/,
          );
          assert.equal(calls.length, beforeReject);

          // 断开时即使元数据 tmp 文件阻拦重命名，仍删令牌并拒绝迟到请求（pick 44）
          const internals = connection as any;
          const origToken = internals.login.token.bind(internals.login);
          const tokenGate = makeGate();
          const tokenEntered = makeGate();
          internals.login.token = () => {
            tokenEntered.resolve();
            return tokenGate.promise.then(() => TOKEN);
          };
          const countBeforeDisc = calls.length;
          const pendingOp = connection.run(
            ['pr', 'checks'],
            connected.epoch,
            connWs,
          );
          await tokenEntered.promise;
          await mkdir(
            join(
              connRoot,
              'profile',
              'github-connection.json.' + (connected.epoch + 1) + '.tmp',
            ),
          );
          const deletesBefore = deletes;
          const off = await connection.disconnect(connected.epoch);
          assert.equal(off.state, 'disconnected');
          assert.equal(off.remoteRevocation, 'unconfirmed');
          assert.equal(deletes, deletesBefore + 1, '断开必须删除已存令牌');
          tokenGate.resolve();
          await assert.rejects(pendingOp, /changed/);
          assert.equal(
            calls.length,
            countBeforeDisc,
            '断开后迟到操作不能发出请求',
          );
          internals.login.token = origToken;
        } finally {
          releaseSub();
        }

        // 锁定仓库后撤销冻结推送，解锁后远端仍为空（pick 44）
        const lockWs = join(connRoot, 'lock-ws');
        const lockBare = join(connRoot, 'lock-bare.git');
        await mkdir(lockWs);
        await initRepo(lockWs, { branch: 'codex/frozen' });
        await git(root, ['init', '--bare', lockBare]);
        await git(lockWs, ['remote', 'add', 'origin', lockBare]);
        const lockGit = new GitWorkspaceService(lockWs);
        const snap = await lockGit.snapshot();
        const common = await realpath(
          resolve(
            lockWs,
            (await lockGit.git(['rev-parse', '--git-common-dir'])).trim(),
          ),
        );
        const locked = makeGate();
        const unlock = makeGate();
        const held = serializeGitMutation(common, async () => {
          locked.resolve();
          await unlock.promise;
        });
        await locked.promise;
        const abort = new AbortController();
        let active = true;
        const frozen = assert.rejects(
          lockGit.call(
            'push',
            { revision: snap.revision },
            {
              signal: abort.signal,
              assertActive: () => {
                if (!active) throw Error('disabled');
              },
            },
          ),
        );
        active = false;
        abort.abort();
        unlock.resolve();
        await held;
        await frozen;
        assert.equal(
          (await lockGit.git(['ls-remote', '--heads', lockBare])).trim(),
          '',
        );
      } finally {
        await ledger.close();
        await connection.dispose();
        await new Promise<void>((r) => ghSrv.close(() => r()));
      }
    }

    // 7) 未跟踪预览不执行 git filter、不跟随外部符号链接、拒绝越界父目录（picks 175, 177）
    {
      const prevRoot = join(root, 'preview');
      const outside = join(root, 'preview-outside');
      await Promise.all([mkdir(prevRoot), mkdir(outside)]);
      await initRepo(prevRoot, { files: { base: 'base\n' } });
      const prevGit = new GitWorkspaceService(prevRoot);
      const indexBefore = await readFile(join(prevRoot, '.git', 'index'));
      const filterMarker = join(root, 'FILTER_MUST_NOT_RUN');
      await writeFile(
        join(prevRoot, '.gitattributes'),
        'filtered.txt filter=unsafe\nencoded.txt working-tree-encoding=UTF-16\n',
      );
      await prevGit.git([
        'config',
        'filter.unsafe.clean',
        `echo unsafe > "${filterMarker}"`,
      ]);
      await prevGit.git(['config', 'filter.unsafe.required', 'true']);
      await writeFile(join(prevRoot, 'filtered.txt'), 'plain\n');
      await writeFile(join(prevRoot, 'encoded.txt'), 'plain\n');
      const filteredDiff = await prevGit.call('diff', {
        paths: ['filtered.txt', 'encoded.txt'],
      });
      assert.deepEqual(filteredDiff.previews, [
        { path: 'encoded.txt', status: 'unsupported-conversion' },
        { path: 'filtered.txt', status: 'unsupported-conversion' },
      ]);
      await assert.rejects(access(filterMarker), { code: 'ENOENT' });

      await writeFile(join(outside, 'secret'), 'EXTERNAL_SECRET');
      await symlink(
        outside,
        join(prevRoot, 'external'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const linked = await prevGit.call('diff', { paths: ['external'] });
      assert.equal(linked.text.includes('EXTERNAL_SECRET'), false);
      const outStatus = await (prevGit as any).untrackedPreview(
        prevRoot,
        'external/secret',
      );
      assert.equal(outStatus.status, 'outside');
      assert.deepEqual(
        await readFile(join(prevRoot, '.git', 'index')),
        indexBefore,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function candRootSafe(_root: string, remote: string): string {
  return remote;
}

test('本地终端标签与命令终端接管保护：自动模式首行仍询问，禁 sudo/控制字符/关闭，接管期间锁死读写，跨会话不可控，撤信任保留紧急停止且中断命令不重放', async (t: TestContext) => {
  const [
    { LocalTerminals },
    { RuntimeController },
    { executeTerminalRedirect },
  ] = await Promise.all([
    loadDesktop('apps/desktop/src/local-terminals.ts'),
    loadDesktop('apps/desktop/src/runtime-controller.ts'),
    loadDesktop('apps/workbench/src/model/terminal-redirect.ts'),
  ]);

  // 1) 假终端验证策略与边界（picks 67, 68, 69, 70, 71, 202）
  {
    const root = await tempDir('circle-story-local-term-');
    const host = withFakeTerminals();
    const device = makeDevicePort();
    const waiting = new Map<string, Set<string>>();
    let mode = 'auto';
    const local = new LocalTerminals({
      host: () => host,
      changed: () => {},
      mode: () => mode,
      waiting: (id: string) => waiting.get(id) ?? new Set(),
    });
    const send = (session: () => string, text: string) =>
      toolStep('terminal_send', () => ({
        session: session(),
        text,
        enter: true,
      }));
    const answers: ApprovalDecision[] = [
      { decision: 'reject', message: 'not in that terminal' },
      'approve',
    ];
    const asked: ToolCall[] = [];
    const tab = { session: '', id: '' };
    const model = new ScriptedModel([
      send(() => tab.session, 'echo hi'),
      send(() => tab.session, 'echo hi'),
      send(() => tab.session, 'sudo rm -rf /'),
      send(() => tab.session, 'echo\ta'),
      toolStep('terminal_disconnect', () => ({ session: tab.session })),
      send(() => 't1', 'show version'),
      doneReply,
      send(() => tab.session, 'rm -rf build'),
      toolStep('terminal_read', () => ({ session: tab.session, lines: 5 })),
      doneReply,
    ]);
    const agent = new AgentRuntime({
      workspace: root,
      home: root,
      settings: trustFolder(defaultSettings(), root),
      model,
      extraTools: terminalTools(local.port(device.port), { tabs: local }),
      approve: async (call) => {
        asked.push(structuredClone(call));
        return answers.shift() ?? 'reject';
      },
    });
    try {
      const shell = host.open(agent.session.id);
      tab.id = shell.id;
      tab.session = `local:${shell.id}`;
      agent.setMode('auto');
      await agent.harness.run('work in terminal');
      assert.equal(asked.length, 2, '自动模式首行仍须询问，拒绝后再次询问');
      assert.equal(asked[0]!.args.first_use, true);
      const res = resultsOf(model).map((m) => m.content);
      assert.match(res[0]!, /user rejected/);
      assert.match(res[2]!, /'sudo' is not allowed/);
      assert.match(res[3]!, /no control characters or tabs/);
      assert.match(res[4]!, /Circle does not close it/);
      assert.match(res[5]!, /t1 · send done/);
      assert.equal(host.typed(shell.id), 'echo hi\r');

      // plan 模式禁写只读（pick 67）
      mode = 'plan';
      agent.setMode('plan');
      const writesBeforePlan = host.writes.length;
      const askedBeforePlan = asked.length;
      await agent.harness.run('look at my terminal in plan mode');
      const planRes = resultsOf(model).slice(-2);
      assert.match(planRes[0]!.content, /read-only mode: this tool cannot run/);
      assert.equal(planRes[1]!.status, 'success');
      assert.equal(host.writes.length, writesBeforePlan);
      assert.equal(asked.length, askedBeforePlan);
      mode = 'manual';
      agent.setMode('manual');

      // 接管期间锁死读写，空闲打字仅告知不泄漏内容，交还后恢复（pick 70）
      const port = local.port(device.port);
      const sig = new AbortController().signal;
      const waitReq = port.request(
        agent.session.id,
        'wait',
        {
          session: tab.session,
          pattern: 'NEVER',
          idle_ms: 30000,
          timeout_ms: 300000,
        },
        sig,
      );
      await until(
        () => local.rows(agent.session.id)[0]?.state === 'operating',
        '终端进入操作态',
      );
      const taken = await local.control(agent.session.id, tab.session, 'take');
      assert.equal(taken[0]!.state, 'held');
      const endedWait = await waitReq;
      assert.match(endedWait.text, /held by the user/);
      await assert.rejects(
        port.request(
          agent.session.id,
          'send',
          {
            session: tab.session,
            text: 'ls',
            enter: true,
            ...local.facts(
              agent.session.id,
              'send',
              { session: tab.session, text: 'ls', enter: true },
              { session: tab.session, text: 'ls', enter: true },
            ),
          },
          sig,
        ),
        /user's now/,
      );
      const blockedRead = await port.request(
        agent.session.id,
        'read',
        { session: tab.session },
        sig,
      );
      assert.match(blockedRead.text, /nothing was read or typed/);
      await local.control(agent.session.id, tab.session, 'return');
      local.typed(agent.session.id, shell.id, 'secret words');
      const idleRead = await port.request(
        agent.session.id,
        'read',
        { session: tab.session },
        sig,
      );
      assert.match(idleRead.text, /the user typed/);
      assert.equal(idleRead.text.includes('secret words'), false);

      // 变更行、前景命令、控制字符时 typeForPerson 拒输（pick 69）
      let fg: boolean | undefined = true;
      host.foreground = async () => fg;
      const writesBeforeMove = host.writes.length;
      await assert.rejects(
        local.typeForPerson(agent.session.id, tab.session, 'npm test'),
        /there is text at the prompt/,
      );
      local.typed(agent.session.id, shell.id, '\x03');
      fg = false;
      await assert.rejects(
        local.typeForPerson(agent.session.id, tab.session, 'npm test'),
        /a command is still running there/,
      );
      fg = true;
      await assert.rejects(
        local.typeForPerson(agent.session.id, tab.session, "printf 'a\tb'"),
        /no control characters/,
      );
      assert.equal(host.writes.length, writesBeforeMove);
      await local.typeForPerson(agent.session.id, tab.session, 'echo clean\n');
      assert.equal(host.writes.length, writesBeforeMove + 1);

      // 未读前输入视为 uncertain，在 auto 模式下仍每次询问；facts 读取真实值（pick 71）
      const shell2 = host.open(agent.session.id, {}, 'user@host % ');
      const ses2 = `local:${shell2.id}`;
      local.typed(agent.session.id, shell2.id, 'npm test');
      host.print(shell2.id, 'npm test');
      await port.request(agent.session.id, 'read', { session: ses2 }, sig);
      const uncertainFacts = local.facts(
        agent.session.id,
        'press',
        { session: ses2, key: 'Enter' },
        { session: ses2, key: 'Enter' },
      );
      assert.equal(uncertainFacts.uncertain, true);
      const policy = new ApprovalPolicy(
        new ApprovalStore(join(root, 'approvals')),
        root,
      );
      policy.setMode('conv', 'auto');
      assert.equal(
        policy.needsApproval(
          'terminal_press',
          { session: ses2, key: 'Enter', ...uncertainFacts },
          'conv',
        ),
        true,
      );
      const shell3 = host.open(agent.session.id, {}, '$ ');
      const ses3 = `local:${shell3.id}`;
      await port.request(agent.session.id, 'read', { session: ses3 }, sig);
      const maskedFacts = local.facts(
        agent.session.id,
        'send',
        { session: ses3, text: 'echo s3cr3t-value', enter: true },
        { session: ses3, text: 'echo %TOKEN%', enter: true },
      );
      assert.equal(maskedFacts.command, 'echo s3cr3t-value');

      // execute 卡片重定向仅在用户点名终端标签且存在打开标签时开启（pick 202）
      const openTab = { id: tab.session, terminal: tab.id, ordinal: 1 };
      assert.deepEqual(
        executeTerminalRedirect({
          tool: 'execute',
          command: 'sleep 5',
          userText: '在我的终端标签里运行 sleep 5',
          tabs: [openTab],
        }),
        { ordinal: 1, session: tab.session },
      );
      assert.equal(
        executeTerminalRedirect({
          tool: 'execute',
          command: 'sleep 5',
          userText: 'sleep 5',
          tabs: [openTab],
        }),
        undefined,
      );
      assert.equal(
        executeTerminalRedirect({
          tool: 'terminal_send',
          command: 'sleep 5',
          userText: '在我的终端标签里运行 sleep 5',
          tabs: [openTab],
        }),
        undefined,
      );
    } finally {
      await agent.close();
      local.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 2) 真实 POSIX PTY：首行询问/拒绝不落盘/卡片迁移不插到已有文字后（picks 64, 65, 66）
  if (unix) {
    const savedEnv = {
      HOME: process.env.HOME,
      HISTFILE: process.env.HISTFILE,
      PS1: process.env.PS1,
      ENV: process.env.ENV,
    };
    const root = await tempDir('circle-story-real-pty-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const shellHome = join(root, 'shell-home');
    await Promise.all([mkdir(home), mkdir(workspace), mkdir(shellHome)]);
    process.env.HOME = shellHome;
    process.env.HISTFILE = '/dev/null';
    process.env.PS1 = 'CIRCLE_TEST> ';
    process.env.ENV = '/dev/null';
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    saveSecret(home, 'TOKEN', 'token-value-1234');
    const tab = { id: '', session: '' };
    const opened = makeGate();
    const model = new ScriptedModel([
      toolStep(
        'terminal_send',
        () => ({ session: tab.session, text: 'printf PART' }),
        opened.promise,
      ),
      toolStep('execute', () => ({ command: 'printf %TOKEN% > moved.txt' })),
      doneReply,
    ]);
    const ctrl = new RuntimeController({
      home,
      workspace,
      userHome: home,
      model,
      terminal: {
        async request(_c: string, action: string) {
          return action === 'sessions'
            ? { text: '### Terminals\n- none\n### Profiles\n- none' }
            : { text: 'no devices' };
        },
      },
      emit: () => {},
    });
    try {
      const sid = ctrl.snapshot().activeSessionId;
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'prompt',
        payload: { text: 'run in terminal' },
        sessionId: sid,
      });
      const created = await ctrl.dispatch({
        id: randomUUID(),
        name: 'workspace-service',
        payload: {
          service: 'terminal',
          method: 'create',
          params: { shell: '/bin/sh' },
        },
        sessionId: sid,
      });
      assert.equal(created.ok, true, created.error);
      tab.id = (created.data as { id: string }).id;
      tab.session = `local:${tab.id}`;
      await until(async () => {
        const rep = await ctrl.dispatch({
          id: randomUUID(),
          name: 'workspace-service',
          payload: {
            service: 'terminal',
            method: 'replay',
            params: { id: tab.id, afterSequence: 0, limit: 2000 },
          },
          sessionId: sid,
        });
        return (rep.data as any).events
          .map((e: any) => e.data ?? '')
          .join('')
          .includes('CIRCLE_TEST> ');
      }, '真实 PTY 提示符');
      opened.resolve();
      await until(
        () =>
          ctrl
            .snapshot()
            .interactions.some(
              (c: any) => c.status === 'pending' && c.tool === 'terminal_send',
            ),
        '真实 PTY 首次写入审批',
      );
      const firstCard = ctrl
        .snapshot()
        .interactions.find((c: any) => c.status === 'pending')!;
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'answer',
        payload: {
          id: firstCard.id,
          revision: firstCard.revision,
          answer: 'approve',
        },
        sessionId: firstCard.sessionId,
      });
      await until(
        () =>
          ctrl
            .snapshot()
            .interactions.some(
              (c: any) => c.status === 'pending' && c.tool === 'execute',
            ),
        'execute 审批卡',
      );
      const execCard = ctrl
        .snapshot()
        .interactions.find((c: any) => c.status === 'pending')!;
      const refusedMove = await ctrl.dispatch({
        id: randomUUID(),
        name: 'terminal-tab-run',
        payload: {
          id: execCard.id,
          revision: execCard.revision,
          terminal: tab.session,
        },
        sessionId: execCard.sessionId,
      });
      assert.equal(refusedMove.ok, false);
      assert.match(refusedMove.error ?? '', /there is text at the prompt/);
      assert.equal(existsSync(join(workspace, 'moved.txt')), false);
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'workspace-service',
        payload: {
          service: 'terminal',
          method: 'write',
          params: { id: tab.id, data: '\x03' },
        },
        sessionId: sid,
      });
      const moved = await ctrl.dispatch({
        id: randomUUID(),
        name: 'terminal-tab-run',
        payload: {
          id: execCard.id,
          revision: execCard.revision,
          terminal: tab.session,
        },
        sessionId: execCard.sessionId,
      });
      assert.equal(moved.ok, true, moved.error);
      await until(
        async () =>
          (await written(join(workspace, 'moved.txt'))) === 'token-value-1234',
        '命令在真实终端中用秘钥值执行完成',
      );
    } finally {
      await ctrl.close();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(root, { recursive: true, force: true });
    }
  }

  // 3) 人工命令中断后重启不重放；plan/busy 拒绝重启后不重放；撤信任禁输入保急停；跨会话不可见不可停（picks 92, 93, 94, 95）
  {
    const root = await tempDir('circle-story-cmd-term-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    const data = join(root, 'data');
    await Promise.all([mkdir(home), mkdir(workspace), mkdir(data)]);
    await initRepo(workspace, {
      files: {
        'command-input.cjs': String.raw`const fs=require('node:fs');
fs.appendFileSync('starts','once\n');
if(process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data',b=>fs.appendFileSync('actual-input',b));
process.stdin.resume();
console.log('READY '+process.pid);
setInterval(()=>{},1000);`,
      },
    });
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    const supervisorPath = join(
      REPO,
      'apps/desktop/src/workspace/command-supervisor.mjs',
    );
    const toolCallId = 'shared-call';
    const route = async (request: ModelRequest): Promise<ModelResponse> => {
      if (
        request.messages.some(
          (m) => m.role === 'tool' && m.tool_call_id === toolCallId,
        )
      ) {
        return new Promise((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true },
          );
        });
      }
      return {
        message: assistant('', [
          {
            id: toolCallId,
            name: 'execute',
            args: {
              command:
                process.platform === 'win32'
                  ? `"${process.execPath}" "command-input.cjs"`
                  : `exec ${quotePosix(process.execPath)} 'command-input.cjs'`,
              timeout: 600,
              background: false,
            },
          },
        ]),
        usage: emptyUsage(),
      };
    };
    const model = new ScriptedModel(Array.from({ length: 16 }, () => route));
    const ctrlOpts = {
      home,
      userHome: home,
      workspace,
      dataFolder: data,
      model,
      workspaceTools: {
        runtimeExecutable: process.execPath,
        ...(unix ? { commandSupervisorPath: supervisorPath } : {}),
        ghPath: 'unused',
      },
      emit: () => {},
    };
    let ctrl = new RuntimeController(ctrlOpts);
    try {
      const parentId = ctrl.snapshot().activeSessionId;
      // pick 93：plan 模式拒绝人工 shell 命令，离开 plan 模式及重启后均不执行
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'set-plan-mode',
        payload: { enabled: true },
        sessionId: parentId,
      });
      const planReq = {
        id: randomUUID(),
        sessionId: parentId,
        name: 'shell',
        payload: { command: 'printf started > guard-effect', quiet: true },
      };
      const rejPlan = await ctrl.dispatch(planReq);
      assert.equal(rejPlan.ok, false);
      assert.match(rejPlan.error!, /Plan mode is active/);
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'set-plan-mode',
        payload: { enabled: false },
        sessionId: parentId,
      });
      await ctrl.close();
      ctrl = new RuntimeController(ctrlOpts);
      const afterRestart = await ctrl.dispatch(planReq);
      assert.equal(afterRestart.ok, false);
      assert.equal(afterRestart.error, rejPlan.error);
      assert.equal(existsSync(join(workspace, 'guard-effect')), false);

      // pick 92：人工命令生效后、账本完成前进程崩溃，重启后处于 needs_review 且不重复执行
      await ctrl.close();
      await writeFile(
        join(workspace, 'manual-unknown.cjs'),
        "require('node:fs').appendFileSync('manual-unknown-effect','once\\n');console.log('ok');",
      );
      const crashCmd = {
        id: randomUUID(),
        sessionId: parentId,
        name: 'shell',
        payload: {
          command:
            process.platform === 'win32'
              ? `"${process.execPath}" manual-unknown.cjs`
              : `${quotePosix(process.execPath)} manual-unknown.cjs`,
          quiet: true,
        },
      };
      const crashScript = join(root, 'crash.mts');
      await writeFile(
        crashScript,
        `import {RuntimeController} from ${JSON.stringify(pathToFileURL(join(REPO, 'apps/desktop/src/runtime-controller.ts')).href)};
import {OperationLedger} from ${JSON.stringify(pathToFileURL(join(REPO, 'apps/desktop/src/workspace/operation-ledger.ts')).href)};
import {ScriptedModel} from ${JSON.stringify(pathToFileURL(join(REPO, 'src/testing.ts')).href)};
const run=OperationLedger.prototype.run;
OperationLedger.prototype.run=function(identity,action){return run.call(this,identity,async()=>{const result=await action();if(identity.id===${JSON.stringify(crashCmd.id)})process.exit(23);return result;});};
const controller=new RuntimeController({...${JSON.stringify({ home, userHome: home, workspace, dataFolder: data })},model:new ScriptedModel(),emit:()=>{}});
await controller.dispatch(${JSON.stringify(crashCmd)});`,
      );
      const tsx = join(REPO, 'node_modules/tsx/dist/cli.mjs');
      const crashed = spawnSync(process.execPath, [tsx, crashScript], {
        encoding: 'utf8',
        timeout: 15_000,
      });
      assert.equal(crashed.status, 23, crashed.stderr);
      assert.equal(
        await readFile(join(workspace, 'manual-unknown-effect'), 'utf8'),
        'once\n',
      );
      ctrl = new RuntimeController(ctrlOpts);
      const replayDenied = await ctrl.dispatch(crashCmd);
      assert.equal(replayDenied.ok, false);
      assert.match(replayDenied.error!, /needs review|requires review/);
      assert.equal(
        await readFile(join(workspace, 'manual-unknown-effect'), 'utf8'),
        'once\n',
      );

      // picks 94, 95：命令终端幂等写入、跨会话不可控、撤信任禁输入但保留紧急停止
      if (unix) {
        await ctrl.dispatch({
          id: randomUUID(),
          name: 'prompt',
          payload: { text: 'start cmd' },
          sessionId: parentId,
        });
        await until(
          () =>
            ctrl
              .snapshot()
              .interactions.some((c: any) => c.status === 'pending'),
          '等待命令批准卡',
        );
        const card = ctrl
          .snapshot()
          .interactions.find((c: any) => c.status === 'pending')!;
        await ctrl.dispatch({
          id: randomUUID(),
          name: 'answer',
          payload: { id: card.id, revision: card.revision, answer: 'approve' },
          sessionId: parentId,
        });
        await until(
          () => existsSync(join(workspace, 'starts')),
          '命令进程已启动',
        );
        const resolved = (
          await ctrl.dispatch({
            id: randomUUID(),
            name: 'workspace-service',
            payload: {
              service: 'terminal',
              method: 'resolveCommand',
              params: { sourceSessionId: parentId, toolCallId },
            },
            sessionId: parentId,
          })
        ).data as any;
        assert.equal(resolved.available, true);

        // 另一会话不可解析、不可停止（pick 95）
        await ctrl.dispatch({
          id: randomUUID(),
          name: 'new-session',
          payload: {},
          sessionId: parentId,
        });
        const otherSid = ctrl.snapshot().activeSessionId;
        assert.notEqual(otherSid, parentId);
        const foreignRes = (
          await ctrl.dispatch({
            id: randomUUID(),
            name: 'workspace-service',
            payload: {
              service: 'terminal',
              method: 'resolveCommand',
              params: { sourceSessionId: parentId, toolCallId },
            },
            sessionId: otherSid,
          })
        ).data as any;
        assert.equal(foreignRes.available, false);
        const foreignStop = (
          await ctrl.dispatch({
            id: randomUUID(),
            name: 'workspace-service',
            payload: {
              service: 'terminal',
              method: 'command',
              params: { target: resolved.target, action: 'close' },
            },
            sessionId: otherSid,
          })
        ).data as any;
        assert.equal(foreignStop.available, false);

        // 幂等写入只达进程一次（pick 94）
        const writeOp = {
          id: randomUUID(),
          name: 'workspace-service',
          sessionId: parentId,
          payload: {
            service: 'terminal',
            method: 'command',
            params: {
              target: resolved.target,
              action: 'write',
              params: { data: 'one-input' },
            },
          },
        };
        const [w1, w2] = await Promise.all([
          ctrl.dispatch(writeOp),
          ctrl.dispatch(writeOp),
        ]);
        assert.equal(w1.ok, true, w1.error);
        assert.deepEqual(w2, w1);
        await until(
          async () =>
            (await written(join(workspace, 'actual-input'))) === 'one-input',
          '标准输入只到达一次',
        );

        // 撤销信任后禁止输入，但紧急停止仍可用（pick 94）
        const settings = loadSettings(home);
        settings.trusted_folders = [];
        saveSettings(settings, home);
        const blockedWrite = await ctrl.dispatch({
          id: randomUUID(),
          name: 'workspace-service',
          sessionId: parentId,
          payload: {
            service: 'terminal',
            method: 'command',
            params: {
              target: resolved.target,
              action: 'write',
              params: { data: 'blocked' },
            },
          },
        });
        assert.equal(blockedWrite.ok, false);
        const emergencyStop = await ctrl.dispatch({
          id: randomUUID(),
          name: 'workspace-service',
          sessionId: parentId,
          payload: {
            service: 'terminal',
            method: 'command',
            params: { target: resolved.target, action: 'close' },
          },
        });
        assert.equal(emergencyStop.ok, true, emergencyStop.error);
        assert.equal(
          await readFile(join(workspace, 'actual-input'), 'utf8'),
          'one-input',
        );
      }
    } finally {
      await ctrl.close();
      await rm(root, { recursive: true, force: true });
    }
  }
  void t;
});

test('桌面重开与恢复边界：未信任或替换目录不自动续跑中断轮次与排队任务，撤信任保草稿拒续发，删目录等待未决审批且错误答复不伤他会话', async () => {
  const [{ RuntimeController }, { TaskStore }] = await Promise.all([
    loadDesktop('apps/desktop/src/runtime-controller.ts'),
    loadDesktop('apps/desktop/src/workspace/task-store.ts'),
  ]);

  // 1) 未信任目录打开/切换会话不续跑中断轮次，切换模型不续跑配额暂停轮次（picks 53, 54）
  {
    const root = await tempDir('circle-story-untrusted-reopen-');
    const home = join(root, 'home');
    const ws = join(root, 'project');
    await Promise.all([mkdir(home), mkdir(ws)]);
    saveSettings(defaultSettings(), home);
    const store = new CheckpointStore(home);
    const first = store.create(ws, 'scripted', 'first');
    store.append(first.id, [
      { id: randomUUID(), role: 'user', content: 'first' },
    ]);
    store.noteTurn(first.id);
    const second = store.create(ws, 'scripted', 'second');
    store.append(second.id, [
      { id: randomUUID(), role: 'user', content: 'second' },
    ]);
    store.noteTurn(second.id);
    store.close();
    writeFileSync(
      join(home, 'desktop-session.json'),
      JSON.stringify({ workspace: ws, sessionId: first.id }) + '\n',
    );
    const model = new ScriptedModel([]);
    const ctrl = new RuntimeController({
      home,
      userHome: home,
      workspace: ws,
      model,
      emit: () => {},
    });
    try {
      const kept = (ctrl as any).store as CheckpointStore;
      await ctrl.initialize();
      assert.equal(kept.canContinueInterrupted(first.id), true);
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'select-session',
        payload: { id: second.id },
      });
      assert.equal(kept.canContinueInterrupted(second.id), true);
      assert.equal(model.requests.length, 0);
    } finally {
      await ctrl.close();
      await rm(root, { recursive: true, force: true });
    }

    // pick 54：配额暂停在未信任目录下改模型不续跑
    const pRoot = await tempDir('circle-story-paused-reopen-');
    const pHome = join(pRoot, 'home');
    const pWs = join(pRoot, 'project');
    await Promise.all([mkdir(pHome), mkdir(pWs)]);
    const pSettings = defaultSettings();
    pSettings.initialized = true;
    pSettings.auth.base_url = 'http://127.0.0.1:9/v1';
    pSettings.auth.model = 'model-a';
    saveSettings(pSettings, pHome);
    saveCredentials({ api_key: 'a-key-the-quota-stopped' }, pHome);
    const pStore = new CheckpointStore(pHome);
    const paused = pStore.create(pWs, 'scripted', 'paused');
    pStore.append(paused.id, [
      { id: randomUUID(), role: 'user', content: 'paused' },
    ]);
    pStore.setPausedTurn({
      sessionId: paused.id,
      head: pStore.get(paused.id)?.head ?? null,
      reason: 'quota',
      message: 'insufficient_quota',
      model: 'model-a',
      pausedAt: Date.now(),
    });
    pStore.close();
    writeFileSync(
      join(pHome, 'desktop-session.json'),
      JSON.stringify({ workspace: pWs, sessionId: paused.id }) + '\n',
    );
    const pCtrl = new RuntimeController({
      home: pHome,
      userHome: pHome,
      workspace: pWs,
      emit: () => {},
    });
    try {
      await pCtrl.initialize();
      const kept = (pCtrl as any).store as CheckpointStore;
      assert.ok(kept.pausedTurn(paused.id));
      const changed = await pCtrl.dispatch({
        id: randomUUID(),
        name: 'set-model',
        sessionId: paused.id,
        payload: { modelId: 'model-b' },
      });
      assert.equal(changed.ok, true, changed.error);
      assert.ok(
        kept.pausedTurn(paused.id),
        '未信任目录切换模型不应续跑暂停轮次',
      );
    } finally {
      await pCtrl.close();
      await rm(pRoot, { recursive: true, force: true });
    }
  }

  // 2) 替换同路径目录后不继承旧启动授权，排队任务须重新显式启动（pick 109）
  {
    const root = await tempDir('circle-story-swap-dir-');
    const home = join(root, 'home');
    const dataFolder = join(root, 'data');
    const ws = join(root, 'workspace');
    await Promise.all([mkdir(home), mkdir(dataFolder), mkdir(ws)]);
    const baseline = await initRepo(ws, { files: { 'human.txt': 'before' } });
    const canonical = await realpath(ws);
    saveSettings(trustFolder(defaultSettings(), canonical), home);
    const checkpoint = new CheckpointStore(home);
    checkpoint.create(canonical, 'scripted', 'owner', 'saved-owner');
    checkpoint.append('saved-owner', [
      { id: randomUUID(), role: 'user', content: 'saved history' },
    ]);
    checkpoint.close();
    await writeFile(
      join(home, 'desktop-session.json'),
      JSON.stringify({ workspace: canonical, sessionId: 'saved-owner' }),
    );
    await mkdir(join(dataFolder, 'workspace-services'));
    const settingsPath = join(
      dataFolder,
      'workspace-services',
      'task-settings.json',
    );
    await writeFile(settingsPath, '{broken limits');
    const dbPath = join(
      dataFolder,
      'collaboration',
      createHash('sha256').update(canonical).digest('hex').slice(0, 24),
      'collaboration.sqlite',
    );
    const ledger = new TaskStore(dbPath);
    ledger.put({
      spec: {
        id: 'saved-queued',
        sessionId: 'saved-owner',
        workspace: canonical,
        baseline,
        dependencies: [],
        access: 'readonly',
        prompt: 'Inspect after explicit start',
        acceptanceCriteria: ['ok'],
      },
      state: 'queued',
      attempt: 1,
      createdAt: 1,
      updatedAt: 1,
    });
    ledger.close();
    const model = new ScriptedModel([
      { message: assistant('worker done') },
      {
        message: assistant(
          JSON.stringify({
            checks: [
              { criterion: 'ok', status: 'needs_review', evidence: 'review' },
            ],
          }),
        ),
      },
    ]);
    const opts = {
      home,
      dataFolder,
      workspace: canonical,
      userHome: home,
      model,
      emit: () => {},
    };
    let ctrl = new RuntimeController(opts);
    try {
      const taskSvc = (method: string, params: Record<string, unknown> = {}) =>
        ctrl.dispatch({
          id: randomUUID(),
          name: 'workspace-service',
          sessionId: 'saved-owner',
          payload: { service: 'tasks', method, params },
        });
      assert.equal(model.requests.length, 0);
      assert.equal(
        (
          await taskSvc('settings', {
            limits: { agents: 1, builds: 2, ui: 1, browsers: 1 },
          })
        ).ok,
        true,
      );
      assert.equal(
        model.requests.length,
        0,
        '修复设置本身不应自动启动排队任务',
      );
      await taskSvc('start');
      await until(
        async () =>
          ((await taskSvc('list')).data as any[])[0]?.state === 'needs_review',
        '显式启动执行排队任务',
      );
      assert.equal(model.requests.length, 2);
      await ctrl.close();
      await rename(ws, `${ws}-old`);
      await mkdir(ws);
      ctrl = new RuntimeController(opts);
      const afterSwap = await taskSvc('settings');
      assert.equal(afterSwap.ok, true);
      assert.equal(
        (afterSwap.data as { requiresStart: boolean }).requiresStart,
        true,
      );
      assert.equal(
        model.requests.length,
        2,
        '同路径替换目录后不应继承旧启动授权',
      );
    } finally {
      await ctrl.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 3) 撤信任后私有草稿可取回或丢弃、拒续发至模型（pick 129）
  {
    const root = await tempDir('circle-story-draft-revoke-');
    const home = join(root, 'home');
    const ws = join(root, 'workspace');
    await Promise.all([mkdir(home), mkdir(ws)]);
    saveSettings(trustFolder(defaultSettings(), ws), home);
    const model = new ScriptedModel([
      async (req: ModelRequest) =>
        new Promise((_resolve, reject) =>
          req.signal.addEventListener(
            'abort',
            () => reject(req.signal.reason),
            {
              once: true,
            },
          ),
        ),
    ]);
    let ctrl = new RuntimeController({
      home,
      workspace: ws,
      userHome: home,
      model,
      emit: () => {},
    });
    try {
      const sid = ctrl.snapshot().activeSessionId;
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'prompt',
        payload: { text: 'busy' },
        sessionId: sid,
      });
      await until(() => model.requests.length === 1, '首轮请求进入运行');
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'prompt',
        payload: { text: 'private durable draft' },
        sessionId: sid,
      });
      await ctrl.close();
      ctrl = new RuntimeController({
        home,
        workspace: ws,
        userHome: home,
        model: new ScriptedModel([]),
        emit: () => {},
      });
      const rsid = ctrl.snapshot().activeSessionId;
      saveSettings(defaultSettings(), home);
      const inputs = (method: string, params: Record<string, unknown> = {}) =>
        ctrl.dispatch({
          id: randomUUID(),
          name: 'workspace-service',
          sessionId: rsid,
          payload: { service: 'inputs', method, params },
        });
      const list = (await inputs('list')).data as any;
      const copy = await inputs('resolve', {
        ids: [list.items[0].id],
        expectedVersion: list.version,
        operationId: 'revoked-copy',
        action: 'returnToDraft',
      });
      assert.equal(copy.ok, true, copy.error);
      assert.equal(
        (copy.data as any).items[0].payload.text,
        'private durable draft',
      );
      const resume = await inputs('resolve', {
        ids: [list.items[0].id],
        expectedVersion: list.version,
        operationId: 'revoked-resume',
        action: 'resume',
      });
      assert.equal(resume.ok, false);
      assert.match(resume.error!, /trust/);
      const fresh = (await inputs('list')).data as any;
      const discard = await inputs('resolve', {
        ids: [fresh.items[0].id],
        expectedVersion: fresh.version,
        operationId: 'revoked-discard',
        action: 'discard',
      });
      assert.equal(discard.ok, true, discard.error);
      assert.equal(((await inputs('list')).data as any).items.length, 0);
    } finally {
      await ctrl.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  // 4) 删目录等待未决审批；错误或跨会话答复保持未决不误作用于其他会话（picks 132, 192）
  {
    const root = await tempDir('circle-story-remove-folder-');
    const home = join(root, 'home');
    const ws = join(root, 'workspace');
    const other = join(root, 'other');
    await Promise.all([mkdir(home), mkdir(ws), mkdir(other)]);
    saveSettings(trustFolder(trustFolder(defaultSettings(), ws), other), home);
    const model = new ScriptedModel([
      {
        message: assistant('', [
          {
            id: 'write',
            name: 'write_file',
            args: { file_path: 'blocked.txt', content: 'only after approval' },
          },
        ]),
      },
      { message: assistant('working elsewhere') },
      { message: assistant('rejected') },
    ]);
    const ctrl = new RuntimeController({
      home,
      workspace: ws,
      userHome: home,
      model,
      emit: () => {},
    });
    try {
      const waitingSid = ctrl.snapshot().activeSessionId;
      const wsId = ctrl
        .snapshot()
        .sessions.find((row: any) => row.id === waitingSid)!.workspaceId;
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'prompt',
        payload: { text: 'request a write' },
        sessionId: waitingSid,
      });
      await until(
        () =>
          ctrl
            .snapshot()
            .interactions.some((row: any) => row.status === 'pending'),
        '等待写入审批',
      );
      const opened = await ctrl.dispatch({
        id: randomUUID(),
        name: 'open-workspace',
        payload: { path: other },
      });
      const otherSid = (opened.data as { sessionId: string }).sessionId;
      await ctrl.dispatch({
        id: randomUUID(),
        name: 'begin-session',
        payload: {
          workspaceId: (opened.data as { workspaceId: string }).workspaceId,
          text: 'work elsewhere',
        },
      });
      const refusedRemove = await ctrl.dispatch({
        id: randomUUID(),
        name: 'remove-workspace',
        payload: { workspaceId: wsId, confirmed: true },
      });
      assert.equal(refusedRemove.ok, false);
      assert.match(
        String(refusedRemove.error),
        /stop this session before archiving/,
      );
      assert.equal(isFolderTrusted(loadSettings(home), ws), true);

      // 过期 revision 或跨会话答复失败，审批保持未决不伤他会话（pick 192 运行时侧）
      const pending = ctrl
        .snapshot()
        .interactions.find((row: any) => row.status === 'pending')!;
      const badRev = await ctrl.dispatch({
        id: randomUUID(),
        name: 'answer',
        payload: {
          id: pending.id,
          revision: pending.revision + 99,
          answer: 'approve',
        },
        sessionId: waitingSid,
      });
      assert.equal(badRev.ok, false);
      const wrongSession = await ctrl.dispatch({
        id: randomUUID(),
        name: 'answer',
        payload: {
          id: pending.id,
          revision: pending.revision,
          answer: 'approve',
        },
        sessionId: otherSid,
      });
      assert.equal(wrongSession.ok, false);
      assert.equal(
        ctrl.snapshot().interactions.find((row: any) => row.id === pending.id)
          ?.status,
        'pending',
        '答复失败后审批必须保持未决',
      );
      assert.equal(existsSync(join(ws, 'blocked.txt')), false);

      // 正确答复拒绝后，删除目录整步归档会话并撤回信任
      const answered = await ctrl.dispatch({
        id: randomUUID(),
        name: 'answer',
        payload: {
          id: pending.id,
          revision: pending.revision,
          answer: 'reject',
        },
        sessionId: waitingSid,
      });
      assert.equal(answered.ok, true, answered.error);
      await until(
        () =>
          ctrl.snapshot().sessions.find((row: any) => row.id === waitingSid)
            ?.state === 'idle',
        '拒绝审批结束',
      );
      const removed = await ctrl.dispatch({
        id: randomUUID(),
        name: 'remove-workspace',
        payload: { workspaceId: wsId, confirmed: true },
      });
      assert.equal(removed.ok, true, removed.error);
      assert.ok(
        ctrl.snapshot().sessions.find((row: any) => row.id === waitingSid)
          ?.archivedAt,
      );
      assert.equal(isFolderTrusted(loadSettings(home), ws), false);
      assert.equal(existsSync(join(ws, 'blocked.txt')), false);
    } finally {
      await ctrl.close();
      await rm(root, { recursive: true, force: true });
    }
  }
});

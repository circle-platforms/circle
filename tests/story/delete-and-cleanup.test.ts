// 删除与清理故事测试：覆盖删除会话、联动产物与任务、命令日志、终端标签、清理失败重试、空会话与草稿保护、工作树清理、不可读目标、/memory 删行、定时任务删除与 /logout 保留历史。
// 对应 delete-and-cleanup.json 中的 73 条旧测试选取；其中 193、200 两个纯浏览器弹窗脚本仅验证其真实后端行为，界面弹窗归 workbench / circle-design 测试。
import assert from 'node:assert/strict';
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import {
  access,
  mkdir,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PNG } from 'pngjs';
import { ChromeBrowser } from '../../src/browser/chrome.js';
import {
  browserTools,
  runtimeBrowserOptions,
  type BrowserPort,
} from '../../src/browser/tools.js';
import { CheckpointStore } from '../../src/checkpoint_store.js';
import { ContextManager } from '../../src/context_middleware.js';
import { stripAnsi } from '../../src/ink/string_width.js';
import { JobRegistry } from '../../src/jobs.js';
import { discardOutput, endedRuns } from '../../src/job_output.js';
import { makeAttachment } from '../../src/media.js';
import { memoryEntries, memoryTargetFor } from '../../src/memory_write.js';
import { OpenCodeLists } from '../../src/opencode.js';
import { schedulesRoot } from '../../src/paths.js';
import { PLAN_FOLDER } from '../../src/plan_file.js';
import { defaultRunOptions, type RunOptions } from '../../src/run_options.js';
import { AgentRuntime, type RuntimeOptions } from '../../src/runtime.js';
import { Sandbox } from '../../src/sandbox.js';
import { getSchedule } from '../../src/schedule.js';
import { toSessionBundle } from '../../src/session_export.js';
import {
  AutomationRefused,
  newGoal,
  PAUSE_REASONS,
  pausedGoal,
} from '../../src/session_goal.js';
import {
  SessionOccupiedError,
  sessionOccupied,
} from '../../src/session_lock.js';
import { SessionRuntimeManager } from '../../src/session_manager.js';
import {
  defaultSettings,
  loadCredentials,
  loadSettings,
  saveCredentials,
  saveSettings,
  trustFolder,
} from '../../src/settings.js';
import { automationText } from '../../src/session_automation_text.js';
import {
  CONSOLE_RECORDS_FOLDER,
  ConsoleRecords,
} from '../../src/terminal/console_records.js';
import { ScriptedModel } from '../../src/testing.js';
import {
  automationStatus,
  automationWords,
} from '../../src/tui/automation_line.js';
import { SessionApp } from '../../src/tui/session_app.js';
import {
  emptyUsage,
  type Message,
  type ModelRequest,
  type ModelResponse,
} from '../../src/types.js';
import {
  cancellationFixture,
  cleanup,
  gate,
  instructionCeilingFor,
  isolatedRuntimeOptions,
  isolatedUserHome,
  scratch,
  startedDaysAgo,
  until,
} from '../helpers.js';
import { mcpStub } from '../mcp-stub.js';

const exec = promisify(execFile);
const DAY = 86_400_000;
const GONE_PID = 2_147_483_646;
const RESULT_FOLDERS = ['large_tool_results', 'conversation_history'] as const;
const signal = new AbortController().signal;
const unixOnly = { skip: process.platform === 'win32' };

const desktopModule = (rel: string): Promise<any> =>
  import(pathToFileURL(join(process.cwd(), 'apps/desktop/src', rel)).href);

const assistant = (
  content: string,
  tool_calls?: Message['tool_calls'],
): ModelResponse => ({
  message: {
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    ...(tool_calls?.length ? { tool_calls } : {}),
  },
  usage: emptyUsage(),
});

function png(width = 4, height = 3): Buffer {
  const image = new PNG({ width, height });
  image.data.fill(0xff);
  return PNG.sync.write(image);
}

function listProjectFiles(project: string): string[] {
  return RESULT_FOLDERS.flatMap((folder) =>
    existsSync(join(project, folder))
      ? readdirSync(join(project, folder)).map((name) => `${folder}/${name}`)
      : [],
  ).sort();
}

function heldReply(text: string) {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    ready,
    release,
    reply: async (request: ModelRequest): Promise<ModelResponse> => {
      entered();
      request.token(text);
      await Promise.race([
        waiting,
        new Promise<never>((_, reject) =>
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true },
          ),
        ),
      ]);
      request.signal.throwIfAborted();
      return assistant(text);
    },
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function gitAsync(path: string, ...args: string[]): Promise<string> {
  return (
    await exec('git', ['-C', path, ...args], { encoding: 'utf8' })
  ).stdout.trim();
}

function gitSync(path: string, ...args: string[]): string {
  return execFileSync('git', ['-C', path, ...args], {
    encoding: 'utf8',
  }).trim();
}

async function initGitRepo(path: string): Promise<string> {
  await gitAsync(path, 'init', '--initial-branch=main');
  await gitAsync(path, 'config', '--local', 'core.autocrlf', 'false');
  await writeFile(join(path, 'same.txt'), 'baseline\n');
  await gitAsync(path, 'add', 'same.txt');
  await gitAsync(
    path,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-m',
    'Create fixture',
  );
  return gitAsync(path, 'rev-parse', 'HEAD');
}

function ledgerRecords(data: string): Record<string, string[]> {
  const db = new DatabaseSync(join(data, 'collaboration.sqlite'));
  try {
    return Object.fromEntries(
      ['tasks', 'attempts', 'operations', 'artifacts', 'events'].map(
        (table) => [
          table,
          db
            .prepare(`SELECT record FROM ${table}`)
            .all()
            .map((row) => String(row.record)),
        ],
      ),
    );
  } finally {
    db.close();
  }
}

async function filesHolding(folder: string, text: string): Promise<string[]> {
  const found: string[] = [];
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    },
  );
  for (const entry of entries) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) found.push(...(await filesHolding(path, text)));
    else if (!entry.name.startsWith('circle.sqlite')) {
      const data = await readFile(path).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return undefined;
          throw error;
        },
      );
      if (data?.includes(text)) found.push(path);
    }
  }
  return found;
}

async function createApp(
  t: TestContext,
  replies: ConstructorParameters<typeof ScriptedModel>[0],
  options: {
    home?: string;
    workspace?: string;
    settings?: ReturnType<typeof defaultSettings>;
  } = {},
) {
  const home = options.home ?? scratch(t);
  const workspace = options.workspace ?? scratch(t);
  const settings = options.settings ?? defaultSettings();
  const model = new ScriptedModel(replies);
  const app = new SessionApp(workspace, home, settings);
  const ui = app as any;
  ui.screen.render = () => {};
  app.terminal = {
    platform: process.platform,
    write: () => {},
    input: () => {},
    kill: () => {},
  };
  await app.attach({ workspace, home, settings, model, headless: true });
  cleanup(t, () => app.close());
  const key = (name: string, char = '') =>
    ui.handle({ type: 'key', key: name, char });
  const choose = async (id: string) => {
    const picker = app.state.picker!;
    picker.focus = picker.matches().findIndex((item) => item.key === id);
    assert.ok(picker.focus >= 0, `应在列表中找到会话 ${id}`);
    key('enter');
    await until(() => app.runtime?.session.id === id);
  };
  return { app, ui, home, workspace, model, key, choose };
}

async function startVisionServer(t: TestContext) {
  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body) as {
        messages?: Array<{ content?: Array<{ text?: string }> }>;
      };
      const prompt = (parsed.messages?.[0]?.content?.[0]?.text ?? '').trim();
      const content = prompt.includes('web page')
        ? 'a login form'
        : 'a terminal with tests';
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content },
              finish_reason: 'stop',
            },
          ],
        }),
      );
    },
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}/v1`;
}

// ── D01 ──
test('D01-删除会话清理自有产物，保留分叉、导入、他处引用、未保存隔离与他会话授权', async (t) => {
  const home = scratch(t);
  const workspace = scratch(t);
  const summary: Message = {
    id: 'summary',
    role: 'assistant',
    content: 'done so far',
  };
  const model = new ScriptedModel(
    Array.from({ length: 16 }, () => ({
      message: { ...summary },
      usage: emptyUsage(),
    })),
  );
  const open = (
    session?: string,
    run?: RunOptions,
    extra: Partial<RuntimeOptions> = {},
  ) => {
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        ...(session ? { session } : {}),
        ...(run ? { run } : {}),
        settings: defaultSettings(),
        model,
        headless: true,
        ...extra,
      }),
    );
    cleanup(t, () => runtime.close());
    return runtime;
  };
  const printed = (id: string) => `${id} printed\n`.padEnd(100).repeat(850);
  const populate = async (runtime: AgentRuntime, id = runtime.session.id) => {
    const call = `call-${id}`;
    const context = new ContextManager(
      runtime.store,
      runtime.sandbox.offloadRoot!,
      {
        contextWindow: 30_000,
      },
    );
    runtime.store.append(id, [
      { id: `first-${id}`, role: 'user', content: 'first' },
      { id: `did-${id}`, role: 'assistant', content: 'did it. '.repeat(3000) },
      { id: `go-${id}`, role: 'user', content: 'go' },
      {
        id: `ask-${id}`,
        role: 'assistant',
        content: '',
        tool_calls: [{ id: call, name: 'execute', args: {} }],
      },
      {
        id: `result-${id}`,
        role: 'tool',
        name: 'execute',
        tool_call_id: call,
        content: printed(id),
      },
    ]);
    await context.prepare(id, model, '', [], signal);
    await context.compact(id, model, signal);
  };
  const failCompact = async (runtime: AgentRuntime) => {
    runtime.store.append(runtime.session.id, [
      { id: 'again', role: 'user', content: 'again' },
      { id: 'did', role: 'assistant', content: 'did it. '.repeat(3000) },
      { id: 'more', role: 'user', content: 'more' },
      { id: 'did more', role: 'assistant', content: 'did it' },
    ]);
    const context = new ContextManager(
      runtime.store,
      runtime.sandbox.offloadRoot!,
      {
        contextWindow: 30_000,
      },
    );
    await assert.rejects(
      context.compact(runtime.session.id, new ScriptedModel([]), signal),
    );
  };

  // 1) 长工具结果、摘要替换历史、子代理与跨项目目录一起删除，不影响其他会话 (279)
  const kept = open();
  await populate(kept);
  const project = kept.sandbox.offloadRoot!;
  const keptFiles = listProjectFiles(project);
  assert.equal(keptFiles.length, 2, '对照会话应产生 2 个产物文件');
  const owner = open();
  const sub = owner.store.create(
    workspace,
    'm',
    'sub',
    undefined,
    owner.session.id,
  );
  await populate(owner);
  await populate(owner, sub.id);
  (owner.store as unknown as { db: DatabaseSync }).db
    .prepare('DELETE FROM compaction_operations WHERE session_id = ?')
    .run(sub.id);
  await failCompact(owner);
  const prevProject = join(dirname(project), 'before-project');
  await new ContextManager(owner.store, prevProject).prepare(
    owner.session.id,
    model,
    '',
    [],
    signal,
  );
  assert.equal(listProjectFiles(prevProject).length, 2);
  await owner.deleteSession();
  assert.deepEqual(
    listProjectFiles(project),
    keptFiles,
    '删掉目标会话后应只保留对照会话文件',
  );
  assert.deepEqual(
    listProjectFiles(prevProject),
    [],
    '旧项目目录中的产物也应一并删掉',
  );

  // 2) 分叉共享文件与子代理记录：先删任意一侧都保留，删掉最后一侧才删除 (280, 505)
  for (const order of ['original', 'copy'] as const) {
    const src = open();
    const srcSub = src.store.create(
      workspace,
      'm',
      'sub-fork',
      undefined,
      src.session.id,
    );
    src.store.append(srcSub.id, [
      { id: 'ci', role: 'user', content: 'child-input' },
      { id: 'cr', role: 'assistant', content: 'child-report' },
    ]);
    await populate(src);
    await populate(src, srcSub.id);
    src.store.setContextState(src.session.id, {
      ...src.store.contextState(src.session.id),
      subagentSessionIds: [srcSub.id],
    });
    const beforeFiles = listProjectFiles(project);
    const forkSession = src.store.fork(src.session.id, workspace);
    const forkSub = src.store.children(forkSession.id)[0]!;
    assert.notEqual(forkSub.id, srcSub.id);
    const copy = open(forkSession.id);
    const [first, last] = order === 'original' ? [src, copy] : [copy, src];
    await first.deleteSession();
    assert.deepEqual(
      listProjectFiles(project),
      beforeFiles,
      `先删 ${order} 时共享文件应保留`,
    );
    if (order === 'original') {
      assert.ok(copy.store.get(forkSub.id), '删掉原会话后分叉子代理记录应仍在');
      assert.ok(
        copy.store
          .messages(forkSub.id)
          .some((message) => message.content === 'child-report'),
        '分叉子代理的报告内容应保留',
      );
    }
    await last.deleteSession();
    assert.deepEqual(
      listProjectFiles(project),
      keptFiles,
      `删掉最后一份(${order})后共享文件应清理`,
    );
  }

  // 3) 导入导出会话独立保留摘要文件，删导入不影响原会话 (281)
  const expSrc = open();
  expSrc.store.append(expSrc.session.id, [
    {
      id: 'rules',
      role: 'user',
      internal: 'instructions',
      content: 'Write tests first.',
    },
  ]);
  await populate(expSrc);
  const beforeImport = listProjectFiles(project);
  const bundle = toSessionBundle(expSrc.store, expSrc.session.id);
  const imported = open();
  await imported.importSession(bundle);
  assert.equal((await imported.harness.run('go on')).answer, 'done so far');
  assert.equal(listProjectFiles(project).length, beforeImport.length + 1);
  await imported.deleteSession();
  assert.deepEqual(
    listProjectFiles(project),
    beforeImport,
    '删导入会话后原会话文件不要变化',
  );
  await expSrc.deleteSession();

  // 4) 他会话长历史引用、贴图归属区分、待发队列/目标与并发出队竞态 (282, 283, 284, 285, 286, 400)
  const refA = open();
  const refB = open();
  await populate(refA);
  const [replacedA, resultA] = listProjectFiles(project).filter(
    (f) => !keptFiles.includes(f),
  );
  assert.ok(replacedA && resultA);
  refB.store.append(
    refB.session.id,
    Array.from({ length: 1200 }, (_, i) => ({
      id: `hist-${i}`,
      role: 'user' as const,
      content: i % 400 === 0 ? 'img'.repeat(20_000) : 'more',
    })),
  );
  refB.store.append(refB.session.id, [
    {
      id: 'ref-ask',
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'ref-call', name: 'mcp__lab__read', args: {} }],
    },
    {
      id: 'ref-ans',
      role: 'tool',
      tool_call_id: 'ref-call',
      name: 'mcp__lab__read',
      content: `See also /${resultA}`,
    },
  ]);
  await refA.deleteSession();
  assert.ok(
    listProjectFiles(project).includes(resultA),
    '被他会话长历史引用的结果文件应保留',
  );
  assert.ok(
    !listProjectFiles(project).includes(replacedA),
    '未被他会话引用的摘要文件应删除',
  );
  await refB.deleteSession();

  const picAt = (folder: string, name: string) => {
    mkdirSync(join(project, folder), { recursive: true });
    const p = join(project, folder, name);
    writeFileSync(p, 'pic');
    return p;
  };
  const ts = '2026-12-24T13-52-02-90';
  const picSrc = open();
  const pasted = picAt('pasted_images', `${ts}1Z.png`);
  const listedOnly = picAt('pasted_images', `${ts}2Z.png`);
  const inlinedPic = picAt('pasted_images', `${ts}3Z.png`);
  const importedPic = picAt('pasted_images', `${ts}4Z.png`);
  const hookPic = picAt('pasted_images', `${ts}5Z.png`);
  const goalPic = picAt('pasted_images', `${ts}6Z.png`);
  const queuedPic = picAt('pasted_images', `${ts}7Z.png`);
  const racedPic = picAt('pasted_images', `${ts}8Z.png`);
  const typed = 'see @notes.md';
  const note = `<file path="notes.md">\n@${inlinedPic}\n</file>`;
  picSrc.store.append(picSrc.session.id, [
    { id: 'u-pasted', role: 'user', content: `look at @${pasted}` },
    {
      id: 'u-listed',
      role: 'user',
      content: `$ ls\n@${listedOnly}`,
      shell: { command: 'ls', output: `@${listedOnly}`, exit_code: 0 },
    },
    {
      id: 'u-inlined',
      role: 'user',
      content: `${typed}\n\n${note}`,
      inlined: {
        start: typed.length,
        end: typed.length + 2 + note.length,
        paths: ['notes.md'],
      },
    },
    { id: 'u-imported', role: 'user', content: `saved as ${importedPic}` },
    {
      id: 'u-hook',
      role: 'user',
      internal: 'hook_notice',
      content: `@${hookPic}`,
    },
    {
      id: 'u-goal',
      role: 'user',
      internal: 'goal',
      content: `like @${goalPic}`,
    },
    { id: 'u-queued', role: 'user', content: `@${queuedPic}` },
    { id: 'u-raced', role: 'user', content: `@${racedPic}` },
  ]);
  const picWatcher = open();
  picWatcher.store.setGoal(
    picWatcher.session.id,
    pausedGoal(newGoal(`keep @${queuedPic}`), 'user', PAUSE_REASONS.user),
  );
  const raceInput = picWatcher.store.inputs.enqueue(
    picWatcher.session.id,
    'now',
    'followUp',
    {
      text: `race @${racedPic}`,
      display: `race @${racedPic}`,
    },
  );
  const search = picSrc.store as unknown as {
    eachWith: (texts: readonly string[], ...more: unknown[]) => Promise<void>;
  };
  const origEach = search.eachWith.bind(search);
  let lastTable = '';
  search.eachWith = async (texts, ...more) => {
    if (
      lastTable &&
      lastTable !== 'checkpoints' &&
      picWatcher.store.inputs.list(picWatcher.session.id, 'queued').length
    ) {
      picWatcher.store.appendInput(picWatcher.session.id, raceInput.id, 'now', {
        id: raceInput.id,
        role: 'user',
        content: `race @${racedPic}`,
      });
    }
    await origEach(texts, ...more);
    lastTable = texts[0]!;
  };
  await picSrc.deleteSession();
  assert.equal(existsSync(pasted), false, '本会话贴图应删除');
  assert.equal(existsSync(goalPic), false, '本会话目标中引用的图片应删除');
  assert.equal(existsSync(listedOnly), true, '仅在命令列表里出现的图片应保留');
  assert.equal(existsSync(inlinedPic), true, '仅在内联文本里出现的图片应保留');
  assert.equal(existsSync(importedPic), true, '仅在导入文本里出现的图片应保留');
  assert.equal(existsSync(hookPic), true, 'hook 通知里的图片应保留');
  assert.equal(existsSync(queuedPic), true, '被另一会话目标引用的图片应保留');
  assert.equal(
    existsSync(racedPic),
    true,
    '查找期间从队列发出的消息引用的图片应保留',
  );
  await picWatcher.deleteSession();

  // 5) 历史无法检索时保留共享文件但删除各项目计划；未保存(no_session)不影响已保存会话 (287, 288, 426)
  const planOwner = open();
  await populate(planOwner);
  const planFilesBefore = listProjectFiles(project);
  const plans = [project, join(dirname(project), 'old-plan-proj')].map((p) =>
    join(p, PLAN_FOLDER, `${planOwner.session.id}.md`),
  );
  for (const plan of plans) {
    mkdirSync(dirname(plan), { recursive: true });
    writeFileSync(plan, '# Plan\n');
  }
  const otherPlan = join(project, PLAN_FOLDER, `${kept.session.id}.md`);
  mkdirSync(dirname(otherPlan), { recursive: true });
  writeFileSync(otherPlan, '# Kept plan\n');
  planOwner.store.namedFiles = () => Promise.reject(new Error('busy'));
  await planOwner.deleteSession();
  assert.deepEqual(
    listProjectFiles(project),
    planFilesBefore,
    '无法检索引用时共享文件应保留',
  );
  assert.deepEqual(
    plans.map(existsSync),
    [false, false],
    '各项目的计划文件仍应删除',
  );
  assert.equal(existsSync(otherPlan), true, '其他会话的计划文件应保留');

  const beforeMemory = listProjectFiles(project);
  const memorySession = open(undefined, {
    ...defaultRunOptions(),
    no_session: true,
  });
  await populate(memorySession);
  memorySession.store.append(memorySession.session.id, [
    { id: 'mem-read', role: 'user', content: `read /${keptFiles[1]}` },
  ]);
  await memorySession.deleteSession();
  assert.deepEqual(
    listProjectFiles(project),
    beforeMemory,
    '无会话模式删除不要动已保存会话文件',
  );

  // 6) MCP 大结果按会话各自保管，先删哪一个只删自己的 (379)
  const mcpHome = scratch(t);
  const mcpWorkspace = scratch(t);
  writeFileSync(
    join(mcpHome, 'approvals.json'),
    JSON.stringify({ rules: [{ tool: 'mcp__files__*', effect: 'allow' }] }),
  );
  const stub = await mcpStub(t, {
    tools: [{ name: 'big', inputSchema: { type: 'object', properties: {} } }],
    call: () => ({ content: [{ type: 'text', text: 'x'.repeat(60_000) }] }),
  });
  const mcpSettings = defaultSettings();
  mcpSettings.mcpServers = { files: { type: 'http', url: stub.url } };
  const makeMcp = (id: string) =>
    new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home: mcpHome,
        workspace: mcpWorkspace,
        userHome: join(mcpHome, 'user'),
        settings: mcpSettings,
        headless: true,
        integrations: true,
        model: new ScriptedModel([
          assistant('', [{ id, name: 'mcp__files__big', args: {} }]),
          assistant('done'),
        ]),
      }),
    );
  const mcpA = makeMcp('call-a');
  const mcpB = makeMcp('call-b');
  cleanup(t, () => mcpA.close());
  cleanup(t, () => mcpB.close());
  await mcpA.initialize();
  await mcpB.initialize();
  await mcpA.harness.run('get a');
  await mcpB.harness.run('get b');
  const savedMcp = (rt: AgentRuntime, id: string) => {
    const content = rt.harness.messages.find(
      (m) => m.tool_call_id === id,
    )!.content;
    return rt.sandbox.resolvePath(
      /\/large_tool_results\/[0-9a-f]+\.txt/.exec(content)![0],
    );
  };
  const mcpFiles = [savedMcp(mcpA, 'call-a'), savedMcp(mcpB, 'call-b')];
  assert.notEqual(mcpFiles[0], mcpFiles[1]);
  await mcpB.deleteSession();
  assert.deepEqual(
    mcpFiles.map(existsSync),
    [true, false],
    '只应删掉本会话的 MCP 大结果文件',
  );
  await mcpA.deleteSession();
  assert.deepEqual(mcpFiles.map(existsSync), [false, false]);

  // 7) 侧边视觉截图、浏览器截图与提示词贴图随会话删除 (601, 602, 603)
  const visionBase = await startVisionServer(t);
  const prevVision = {
    CIRCLE_VISION_BASE_URL: process.env.CIRCLE_VISION_BASE_URL,
    CIRCLE_VISION_KEY: process.env.CIRCLE_VISION_KEY,
    CIRCLE_VISION_MODEL: process.env.CIRCLE_VISION_MODEL,
  };
  process.env.CIRCLE_VISION_BASE_URL = visionBase;
  process.env.CIRCLE_VISION_KEY = 'vision-test-key';
  process.env.CIRCLE_VISION_MODEL = 'vlm-1';
  try {
    const visRoot = scratch(t);
    const visPic = png(5, 4);
    const browserPort: BrowserPort = {
      async request() {
        return { text: 'A page.', image: visPic.toString('base64') };
      },
    };
    const visModel = Object.assign(
      new ScriptedModel([
        assistant('shoot', [
          { id: 'shot-1', name: 'screenshot', args: {} },
          { id: 'shot-2', name: 'browser_screenshot', args: {} },
        ]),
        assistant('done'),
      ]),
      { imageInput: false },
    );
    let visRt!: AgentRuntime;
    visRt = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home: visRoot,
        workspace: visRoot,
        settings: defaultSettings(),
        model: visModel,
        headless: true,
        screenshot: {
          platform: 'darwin',
          env: {},
          run: async (command, args, opts) => {
            if (command === 'osascript') {
              return {
                code: 0,
                stdout: Buffer.from(
                  JSON.stringify({ window: null, apps: [], allowed: true }),
                ),
              };
            }
            if (command === 'powershell') {
              writeFileSync(opts.env!.CIRCLE_SCREENSHOT!, visPic);
              return { code: 0, stdout: Buffer.from('png\r\n') };
            }
            writeFileSync(args.at(-1)!, visPic);
            return { code: 0, stdout: Buffer.alloc(0) };
          },
        },
        extraTools: browserTools(
          browserPort,
          runtimeBrowserOptions(() => visRt),
        ),
      }),
    );
    cleanup(t, () => visRt.close());
    visRt.policy.setYolo(visRt.session.id, true);
    await visRt.harness.run('look', 'look', [
      makeAttachment(visPic, 'image/png', 'pasted.png'),
    ]);
    const userSent = visModel.requests[0]!.messages.find(
      (m) => m.role === 'user',
    )!.content;
    const toolReplies = visModel.requests[1]!.messages.filter(
      (m) => m.role === 'tool',
    );
    const savedPromptPic = /saved as files: (\S+\.png)\]/.exec(userSent)![1]!;
    const savedShot = /saved as (\S+\.png)/.exec(
      toolReplies.find((m) => m.tool_call_id === 'shot-1')!.content,
    )![1]!;
    const savedBrowserShot = /saved as (\S+\.png)/.exec(
      toolReplies.find((m) => m.tool_call_id === 'shot-2')!.content,
    )![1]!;
    for (const p of [savedPromptPic, savedShot, savedBrowserShot]) {
      assert.ok(existsSync(p), `图片应落盘: ${p}`);
    }
    await visRt.deleteSession();
    for (const p of [savedPromptPic, savedShot, savedBrowserShot]) {
      assert.equal(existsSync(p), false, `删除会话后图片应删除: ${p}`);
    }
  } finally {
    for (const [k, v] of Object.entries(prevVision)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  // 8) 迁移工作目录后的命令输出清理，以及只删除本会话和子代理的“总是允许”授权 (509, 511)
  const isoHome = scratch(t);
  const manager = new SessionRuntimeManager(
    (ws, s) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          workspace: ws,
          home: isoHome,
          session: s,
          settings: defaultSettings(),
          model: new ScriptedModel([]),
          headless: true,
        }),
      ),
  );
  cleanup(t, () => manager.close());
  const movedOwner = manager.create(scratch(t));
  const peer = manager.create(movedOwner.session.workspace);
  const child = movedOwner.store.create(
    movedOwner.session.workspace,
    'scripted',
    'child',
    undefined,
    movedOwner.session.id,
  );
  for (const id of [movedOwner.session.id, child.id, peer.session.id]) {
    movedOwner.policy.store.record(id, 'always', 'execute', 'echo *', 'test');
  }
  await movedOwner.userShells.run('echo first');
  const oldLog = join(movedOwner.jobs.folder, 'run-1.log');
  const movedWs = scratch(t);
  const movedRt = await manager.replace(
    movedOwner.session.id,
    movedWs,
    () => {
      const s = new CheckpointStore(isoHome);
      try {
        s.bindExecution(
          movedOwner.session.id,
          movedOwner.session.workspace,
          movedWs,
          movedWs,
        );
      } finally {
        s.close();
      }
    },
    () => assert.fail('允许迁移目录'),
  );
  await movedRt.userShells.run('echo second');
  const newLog = join(movedRt.jobs.folder, 'run-1.log');
  assert.deepEqual([oldLog, newLog].map(existsSync), [true, true]);
  await manager.delete(movedOwner.session.id);
  await until(() => !existsSync(oldLog) && !existsSync(newLog));
  assert.deepEqual(peer.policy.store.rules(movedOwner.session.id), []);
  assert.deepEqual(peer.policy.store.rules(child.id), []);
  assert.equal(
    peer.policy.store.rules(peer.session.id).length,
    1,
    '其他会话的授权应保留',
  );

  // 9) 工作流运行目录随会话删除，分叉共享的留到最后一份，他会话目录不动 (611)
  const wfHome = scratch(t);
  const wfWs = scratch(t);
  const wfModel = new ScriptedModel([
    assistant('', [
      {
        id: 'w1',
        name: 'workflow',
        args: {
          script: `export const meta = { name: 'w1', description: 'Run w1', phases: [] }\nreturn 1`,
        },
      },
    ]),
    assistant('started'),
    assistant('', [
      {
        id: 'w2',
        name: 'workflow',
        args: {
          script: `export const meta = { name: 'w2', description: 'Run w2', phases: [] }\nreturn 2`,
        },
      },
    ]),
    assistant('started'),
  ]);
  const makeWf = (session?: string) => {
    const rt = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home: wfHome,
        workspace: wfWs,
        userHome: join(wfHome, 'user'),
        localSkillsRoot: join(wfHome, 'packs'),
        settings: defaultSettings(),
        model: wfModel,
        ...(session ? { session } : {}),
      }),
    );
    cleanup(t, () => rt.close());
    rt.policy.setYolo(rt.session.id, true);
    return rt;
  };
  const wfSrc = makeWf();
  await wfSrc.initialize();
  await wfSrc.harness.run('go');
  const extractRun = (rt: AgentRuntime, callId: string) => {
    const text =
      rt.store.messages(rt.session.id).find((m) => m.tool_call_id === callId)
        ?.content ?? '';
    const run = /as run (w[0-9a-f]{8})/.exec(text)?.[1];
    const job = /In background: (j\d+) /.exec(text)?.[1];
    assert.ok(run && job, text);
    return { run, job };
  };
  const w1 = extractRun(wfSrc, 'w1');
  await until(() => wfSrc.jobs.get(w1.job)?.status !== 'running', {
    timeout: 20_000,
  });
  const wfCopy = makeWf(wfSrc.store.fork(wfSrc.session.id, wfWs).id);
  await wfSrc.harness.run('and another');
  const w2 = extractRun(wfSrc, 'w2');
  await until(() => wfSrc.jobs.get(w2.job)?.status !== 'running', {
    timeout: 20_000,
  });
  const wfRoot = wfSrc.workflowRunsFolder;
  const wfBefore = join(wfRoot, '..', '..', 'before', 'workflow_runs');
  cpSync(join(wfRoot, w2.run), join(wfRoot, 'w0000cafe'), { recursive: true });
  cpSync(join(wfRoot, w2.run), join(wfBefore, 'w0000feed'), {
    recursive: true,
  });
  mkdirSync(join(wfRoot, 'w0000beef'));
  writeFileSync(
    join(wfRoot, 'w0000beef', 'run.json'),
    JSON.stringify({ id: 'w0000beef', sessionId: 'another' }),
  );
  await wfSrc.deleteSession();
  assert.deepEqual(readdirSync(wfRoot).sort(), [w1.run, 'w0000beef'].sort());
  assert.deepEqual(readdirSync(wfBefore), []);
  await wfCopy.deleteSession();
  assert.deepEqual(readdirSync(wfRoot), ['w0000beef']);
});

// ── D02 ──
test('D02-桌面端删除会话联动任务与协作账本，保留共享任务、用户介入会话与工作树改动', async (t) => {
  const { CollaborationScheduler, forgetClosedTasks } = await desktopModule(
    'workspace/collaboration.ts',
  );
  const { TaskStore } = await desktopModule('workspace/task-store.ts');
  const { TaskService } = await desktopModule('workspace/task-service.ts');
  const { OperationLedger } = await desktopModule(
    'workspace/operation-ledger.ts',
  );
  const { RuntimeController } = await desktopModule('runtime-controller.ts');

  const recording =
    (failing: ReadonlySet<string> = new Set()) =>
    async (task: any, context: any) => {
      const said = `said by ${task.spec.prompt}`;
      await writeFile(join(context.worktree, 'same.txt'), task.spec.prompt);
      const transcript = join(context.artifactDirectory, 'transcript.json');
      await writeFile(transcript, said);
      await context.artifact(transcript, 'transcript');
      await context.runOperation('step', {}, async () => said);
      context.emit('task.runtime', { said });
      return { passed: !failing.has(task.spec.id), result: { said } };
    };
  const spec = (
    id: string,
    workspace: string,
    fields: Record<string, unknown> = {},
  ) => ({
    id,
    workspace,
    prompt: `Execute ${id}`,
    access: 'write',
    acceptanceCriteria: ['fixture verified'],
    ...fields,
  });
  const makeDeletion = (
    used: string[] = [],
    extra: Record<string, unknown> = {},
  ) => ({
    gone: (id: string) => id === 'deleted',
    used: async (started: Map<string, string>) =>
      new Set(used.filter((id) => started.has(id))),
    stopped: () => false,
    ...extra,
  });

  // 1) 打开和关闭的任务目录删除会话任务，但保留共享/依赖/独立任务及工作树、分支与文件 (14)
  for (const opened of [true, false]) {
    const [repo, data] = [scratch(t), scratch(t)];
    await initGitRepo(repo);
    const failing = new Set(['waits']);
    const open = () => {
      const scheduler = new CollaborationScheduler({
        dataDir: data,
        executor: recording(failing),
      });
      cleanup(t, () => scheduler.close());
      return scheduler;
    };
    let scheduler = open();
    const task = (id: string, sessionId: string, fields = {}) =>
      spec(id, repo, { sessionId, prompt: `${sessionId} ${id}`, ...fields });
    await scheduler.enqueue(
      [
        task('gone', 'deleted'),
        task('first', 'deleted'),
        task('needed', 'deleted', { dependencies: ['first'] }),
        task('parent', 'deleted'),
        task('copied', 'deleted'),
      ],
      { operationId: 'deleted' },
    );
    await scheduler.enqueue(
      [
        task('own', 'kept', { parentId: 'parent' }),
        task('waits', 'kept', { dependencies: ['needed'] }),
        spec('nobody', repo),
      ],
      { operationId: 'kept' },
    );
    scheduler.start();
    await scheduler.waitForIdle();
    const { worktree, branch } = scheduler.get('gone')!;
    if (!opened) await scheduler.close();
    const deleted = makeDeletion(['copied', 'own']);
    await (opened
      ? scheduler.forget(deleted)
      : forgetClosedTasks(data, deleted, () => false));
    if (!opened) scheduler = open();
    const ids = () => scheduler.list().map((row: any) => row.spec.id);
    assert.deepEqual(ids(), [
      'first',
      'needed',
      'parent',
      'copied',
      'own',
      'waits',
      'nobody',
    ]);
    assert.equal(
      await readFile(join(worktree!, 'same.txt'), 'utf8'),
      'deleted gone',
      '任务改过的文件应保留',
    );
    assert.equal(
      await gitAsync(repo, 'branch', '--list', branch!),
      `+ ${branch}`,
      '分支应保留',
    );
    await assert.rejects(
      scheduler.enqueue([task('gone', 'kept')], { operationId: 'reuse' }),
      /removed/,
    );
    await scheduler.forget(makeDeletion());
    assert.deepEqual(ids(), [
      'first',
      'needed',
      'parent',
      'own',
      'waits',
      'nobody',
    ]);
    await scheduler.forget(
      makeDeletion([], { gone: () => true, used: async () => new Set() }),
    );
    assert.deepEqual(ids(), ['nobody']);
    assert.equal(
      await readFile(join(worktree!, 'same.txt'), 'utf8'),
      'deleted gone',
    );
  }

  // 2) 运行中或清理失败的任务暂留，排队的兄弟任务不要启动 (15)
  {
    const [repo, data] = [scratch(t), scratch(t)];
    await initGitRepo(repo);
    const [begun, release] = [gate(), gate()];
    let stuck = true;
    const started: string[] = [];
    const scheduler = new CollaborationScheduler({
      dataDir: data,
      limits: { agents: 1 },
      executor: async (task: any, context: any) => {
        started.push(task.spec.id);
        begun.resolve();
        context.onCleanup(() => {
          if (stuck) throw new Error('still open');
        });
        await release.promise;
        return recording()(task, context);
      },
    });
    cleanup(t, async () => {
      stuck = false;
      await scheduler.close();
    });
    await scheduler.enqueue(
      ['works', 'waits'].map((id) => spec(id, repo, { sessionId: 'deleted' })),
      { operationId: 'batch' },
    );
    scheduler.start();
    await begun.promise;
    const ids = () => scheduler.list().map((row: any) => row.spec.id);
    await scheduler.forget(makeDeletion());
    assert.deepEqual(ids(), ['works']);
    release.resolve();
    await scheduler.waitForIdle();
    await scheduler.forget(makeDeletion());
    assert.deepEqual(ids(), ['works'], '清理失败的任务应暂留');
    stuck = false;
    await scheduler.cancel('works');
    await scheduler.forget(makeDeletion());
    assert.deepEqual(ids(), []);
    assert.deepEqual(started, ['works'], '排队中的兄弟任务不要启动');
  }

  // 3) 中断的任务清理在下次启动补完，库文件与产物目录不留原文；关闭目录遵守锁保护 (16, 17)
  {
    const [repo, data] = [scratch(t), scratch(t)];
    await initGitRepo(repo);
    const scheduler = new CollaborationScheduler({
      dataDir: data,
      executor: recording(),
    });
    cleanup(t, () => scheduler.close());
    await scheduler.enqueue(
      ['one', 'two'].map((id) => spec(id, repo, { sessionId: 'deleted' })),
      { operationId: 'one' },
    );
    scheduler.start();
    await scheduler.waitForIdle();
    await scheduler.close();
    await forgetClosedTasks(
      data,
      makeDeletion([], { stopped: () => true }),
      () => false,
    );
    assert.equal(ledgerRecords(data).tasks!.length, 2);
    let asked = 0;
    await forgetClosedTasks(
      data,
      makeDeletion([], { stopped: () => ++asked > 3 }),
      () => false,
    );
    assert.equal(ledgerRecords(data).tasks!.length, 0);
    assert.equal((await readdir(join(data, 'artifacts'))).length, 1);
    await forgetClosedTasks(data, makeDeletion(), () => false);
    assert.equal((await readdir(join(data, 'artifacts'))).length, 0);
    const dbText = await readFile(join(data, 'collaboration.sqlite'), 'latin1');
    assert.equal(dbText.includes('said by'), false, '库文件中不应残存已删正文');

    // 锁保护：无待删不动、被其他运行打开时拒删、所有者进程已死时接手清理
    const nothing = join(data, 'nothing');
    await forgetClosedTasks(nothing, makeDeletion(), () => false);
    await assert.rejects(access(nothing));
    const lockDir = scratch(t);
    const locked = openOrReset(lockDir);
    async function openOrReset(dir: string) {
      const s = new CollaborationScheduler({
        dataDir: dir,
        executor: recording(),
      });
      cleanup(t, () => s.close());
      await s.enqueue([spec('lock-one', repo, { sessionId: 'deleted' })], {
        operationId: 'lock',
      });
      return s;
    }
    const active = await locked;
    await forgetClosedTasks(
      lockDir,
      makeDeletion([], { gone: () => false }),
      () => false,
    );
    await assert.rejects(
      forgetClosedTasks(lockDir, makeDeletion(), () => false),
      /open elsewhere/,
    );
    await active.close();
    await forgetClosedTasks(lockDir, makeDeletion(), () => true);
    assert.equal(ledgerRecords(lockDir).tasks!.length, 1);
    await writeFile(
      join(lockDir, 'collaboration.lock'),
      JSON.stringify({ pid: GONE_PID, at: Date.now() }),
    );
    await forgetClosedTasks(lockDir, makeDeletion(), () => false);
    assert.equal(ledgerRecords(lockDir).tasks!.length, 0);
  }

  // 4) RuntimeController：删除会话保留用户介入/分叉/跨会话等待/工具引用/他端打开/打开终端的任务，退出等待完成 (111, 114, 115, 116, 117, 118, 119, 141)
  {
    const root = realpathSync.native(scratch(t));
    const home = join(root, 'home');
    const data = join(root, 'data');
    const workspace = join(root, 'project');
    mkdirSync(home, { recursive: true });
    mkdirSync(data, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const tasksDir = join(
      data,
      'collaboration',
      createHash('sha256').update(workspace).digest('hex').slice(0, 24),
    );
    mkdirSync(tasksDir, { recursive: true });
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    const store = new CheckpointStore(home);
    const ledger = new TaskStore(join(tasksDir, 'collaboration.sqlite'));
    const say = (
      session: string,
      content: string,
      fields: Partial<Message> = {},
    ) =>
      store.append(session, [
        { id: randomUUID(), role: 'user', content, ...fields },
      ]);
    const mkSession = (title: string, path = workspace) =>
      store.create(path, 'm', title).id;
    const starter = mkSession('starter');
    say(starter, 'Do this');
    const secondOwner = mkSession('second-owner');
    const toolReader = mkSession('tool-reader');
    const standalone = mkSession('mine');
    say(standalone, 'User own conversation');
    const opening = (id: string) => `Task ${id}, attempt 1.\n\nDo it`;
    const addAttempt = (
      id: string,
      opts: {
        own?: string[];
        from?: string;
        waitsFor?: string[];
        keepFile?: string;
      } = {},
    ) => {
      const worktree = join(tasksDir, 'worktrees', `${id}-1`);
      mkdirSync(worktree, { recursive: true });
      if (opts.keepFile)
        writeFileSync(join(worktree, opts.keepFile), 'written by task');
      const worker = mkSession(`${id} 1`, worktree);
      const reviewer = mkSession(`review of ${id} 1`, worktree);
      for (const words of opts.own ?? [opening(id)]) say(worker, words);
      say(
        reviewer,
        'Independently review this candidate. You may inspect files',
      );
      const baseline = 'a'.repeat(40);
      const record = {
        spec: {
          id,
          workspace,
          sessionId: opts.from ?? starter,
          baseline,
          dependencies: opts.waitsFor ?? [],
          access: 'write',
          prompt: 'Do it',
          acceptanceCriteria: ['done'],
        },
        state: 'succeeded',
        runtimeState: 'succeeded',
        attempt: 1,
        worktree,
        runtimeSessionId: worker,
        reviewers: [
          {
            sessionId: reviewer,
            workspace: worktree,
            baseline,
            head: baseline,
            patchSha256: '',
            state: 'succeeded',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        createdAt: 1,
        updatedAt: 1,
      };
      ledger.put(record);
      return { worker, reviewer, record, worktree };
    };
    const plain = addAttempt('plain', { keepFile: 'artifact.txt' });
    const touched = addAttempt('spoken', {
      own: [opening('spoken'), 'And the licence?'],
    });
    const cmdTouched = addAttempt('command');
    say(cmdTouched.worker, 'ls', {
      shell: { command: 'ls', output: '', exit_code: 0 },
    });
    const deviceTouched = addAttempt('device');
    new ConsoleRecords(join(home, CONSOLE_RECORDS_FOLDER)).write(
      deviceTouched.worker,
      {
        count: 1,
        open: [],
        ended: [],
        person: true,
      },
    );
    const opTouched = addAttempt('quiet');
    const opLedger = await OperationLedger.open({
      directory: join(data, 'workspace-operations'),
      redactError: String,
    });
    const opId = randomUUID();
    await opLedger.run(
      {
        id: opId,
        sessionId: opTouched.worker,
        service: 'shell',
        method: 'run',
        paramsHash: createHash('sha256').update(opId).digest('hex'),
      },
      async () => ({}),
    );
    await opLedger.close();
    const forkShared = addAttempt('shared');
    store.append(starter, [
      {
        id: 'f-ask',
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'f-call', name: 'native_tasks_enqueue', args: {} }],
      },
      {
        id: 'f-ans',
        role: 'tool',
        tool_call_id: 'f-call',
        name: 'native_tasks_enqueue',
        content: JSON.stringify({ tasks: [forkShared.record] }),
      },
    ]);
    const copy = store.fork(starter, workspace);
    store.rename(copy.id, 'copy');
    const waited = addAttempt('first');
    addAttempt('waiting', { from: secondOwner, waitsFor: ['first'] });
    const referenced = addAttempt('referenced');
    store.append(toolReader, [
      {
        id: 'r-ask',
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'r-call', name: 'native_tasks_adopt_proposal', args: {} },
        ],
      },
      {
        id: 'r-ans',
        role: 'tool',
        tool_call_id: 'r-call',
        name: 'native_tasks_adopt_proposal',
        content: JSON.stringify({ tasks: [referenced.record] }),
      },
    ]);
    const elsewhere = addAttempt('elsewhere');
    const termKept = addAttempt('termkept');
    const foreignStore = new CheckpointStore(home);
    cleanup(t, () => foreignStore.close());
    foreignStore.claimSession(elsewhere.worker);
    store.close();
    ledger.close();

    let quitTargetId = '';
    const quitDeleteBegun = gate();
    const controller = new RuntimeController({
      home,
      dataFolder: data,
      workspace,
      userHome: home,
      model: new ScriptedModel([]),
      emit: () => {},
      beforeDelete: async (id: string) => {
        if (id === quitTargetId) quitDeleteBegun.resolve();
      },
    });
    cleanup(t, () => controller.close());
    const call = async (
      name: string,
      payload: Record<string, unknown>,
      sid = controller.snapshot().activeSessionId,
    ) => {
      const reply = await controller.dispatch({
        id: randomUUID(),
        name,
        payload,
        sessionId: sid,
      });
      assert.equal(reply.ok, true, reply.error);
      return reply.data;
    };
    const leftTitles = () =>
      controller
        .snapshot()
        .sessions.map((s: any) => s.title)
        .filter((title: string) => title !== 'new session')
        .sort();
    if (process.platform !== 'win32') {
      const { workspaceId } = controller
        .snapshot()
        .sessions.find((s: any) => s.id === termKept.worker)!;
      await call('trust', { workspaceId, enabled: true });
      await call(
        'workspace-service',
        { service: 'terminal', method: 'create', params: { shell: '/bin/sh' } },
        termKept.worker,
      );
    }
    await call('delete-session', { id: starter, confirmed: true });
    assert.equal(
      readFileSync(join(plain.worktree, 'artifact.txt'), 'utf8'),
      'written by task',
      '任务写入的文件应保留',
    );
    const afterParent = leftTitles();
    for (const gone of ['starter', 'plain 1', 'review of plain 1']) {
      assert.equal(afterParent.includes(gone), false, `${gone} 应已删除`);
    }
    for (const stay of [
      'copy',
      'mine',
      'spoken 1',
      'command 1',
      'device 1',
      'quiet 1',
      'shared 1',
      'first 1',
      'waiting 1',
      'referenced 1',
      'elsewhere 1',
      'second-owner',
      'tool-reader',
      ...(process.platform !== 'win32' ? ['termkept 1'] : []),
    ]) {
      assert.equal(afterParent.includes(stay), true, `${stay} 应保留`);
    }
    if (process.platform !== 'win32') {
      const tabs = await call(
        'workspace-service',
        { service: 'terminal', method: 'list', params: {} },
        termKept.worker,
      );
      assert.deepEqual(
        tabs.map((tab: any) => tab.status),
        ['running'],
      );
    }
    // 删掉分叉副本和等待者后，之前被共享/等待的任务会话才会删除
    await call('delete-session', { id: copy.id, confirmed: true });
    await call('delete-session', { id: secondOwner, confirmed: true });
    const afterLast = leftTitles();
    assert.equal(
      afterLast.includes('shared 1'),
      false,
      '最后一个分叉副本删后共享任务应删除',
    );
    assert.equal(
      afterLast.includes('first 1'),
      false,
      '等待方删后被等待任务应删除',
    );
    assert.equal(
      afterLast.includes('referenced 1'),
      true,
      '仍被其他会话工具结果引用的任务应保留',
    );
    await call('delete-session', { id: toolReader, confirmed: true });
    assert.equal(leftTitles().includes('referenced 1'), false);
    // 退出等待进行中的删除 (118)
    const quitTarget = await call('new-session', {});
    quitTargetId = (quitTarget as { sessionId: string }).sessionId;
    const pendingDel = call('delete-session', {
      id: quitTargetId,
      confirmed: true,
    });
    await quitDeleteBegun.promise;
    const closePromise = controller.close();
    await closePromise;
    await pendingDel;
    const verifyStore = new CheckpointStore(home);
    try {
      assert.equal(verifyStore.get(starter), undefined);
      assert.equal(verifyStore.get(quitTargetId), undefined);
    } finally {
      verifyStore.close();
    }
    void waited;
  }

  // 5) TaskService 删除所属会话仅取消其自身和嵌套任务运行时，另一会话任务继续运行 (147)
  {
    const ws = scratch(t);
    const dataDir = scratch(t);
    await initGitRepo(ws);
    const entered = new Set<string>();
    const closed = new Set<string>();
    const service = new TaskService({
      workspace: ws,
      dataDir,
      emit: () => {},
      onRuntimeClosed: (task: any) => {
        closed.add(task.spec.id);
      },
      createRuntime: async (record: any, ctx: any) => {
        const home = join(dataDir, 'homes', record.spec.id);
        await mkdir(home, { recursive: true });
        const model = new ScriptedModel([
          async (request) => {
            entered.add(`${record.spec.id}:${record.attempt}`);
            await new Promise<void>((_resolve, reject) => {
              request.signal.addEventListener(
                'abort',
                () => reject(request.signal.reason),
                { once: true },
              );
            });
            throw new Error('not reached');
          },
        ]);
        return new AgentRuntime({
          workspace: ctx.worktree,
          home,
          userHome: home,
          model,
          settings: trustFolder(defaultSettings(), ctx.worktree),
          headless: true,
          bundledExtensions: false,
          screenshot: false,
        });
      },
    });
    cleanup(t, () => service.close());
    const serviceTask = (id: string) => ({
      id,
      prompt: `Execute ${id}`,
      access: 'write',
      acceptanceCriteria: ['fixture verified'],
    });
    await service.call('parent-a', 'enqueue', {
      operationId: 'a',
      tasks: [serviceTask('a')],
    });
    await service.call('parent-b', 'enqueue', {
      operationId: 'b',
      tasks: [serviceTask('b')],
    });
    await until(() => entered.size === 2);
    const childA = service.getTask('a')!.runtimeSessionId!;
    await service.call(childA, 'enqueue', {
      operationId: 'nested',
      tasks: [serviceTask('nested')],
    });
    await until(() => entered.size === 3);
    await service.cancelSession('parent-a');
    assert.equal(service.getTask('a')!.state, 'cancelled');
    assert.equal(service.getTask('nested')!.state, 'cancelled');
    assert.equal(closed.has('a'), true);
    assert.equal(
      service.getTask('b')!.state,
      'running',
      '另一会话的任务应继续运行',
    );
    assert.equal(closed.has('b'), false);
    await service.cancelSession('parent-b');
    await service.forget(
      makeDeletion([], { gone: (id: string) => id === 'parent-b' }),
    );
    assert.equal(service.getTask('b'), undefined);
  }
});

// ── D03 ──
test(
  'D03-桌面端删除会话清理命令日志与终端标签，保护活动进程、未落盘标签与其他实例日志',
  unixOnly,
  async (t) => {
    const { RuntimeController } = await desktopModule('runtime-controller.ts');
    const { WorkspaceEventStream } = await desktopModule(
      'workspace/event-stream.ts',
    );
    const { CommandLogs, LOG_KEPT_MS } = await desktopModule(
      'workspace/log-cleanup.ts',
    );
    const { TaskStore, taskArtifactDirectory } = await desktopModule(
      'workspace/task-store.ts',
    );

    const root = realpathSync.native(scratch(t));
    const home = join(root, 'home');
    const data = join(root, 'data');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(data, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    const startController = () => {
      const controller = new RuntimeController({
        home,
        dataFolder: data,
        workspace,
        userHome: home,
        model: new ScriptedModel([]),
        emit: () => {},
      });
      cleanup(t, () => controller.close());
      return controller;
    };
    let controller = startController();
    const call = (
      name: string,
      payload: Record<string, unknown> = {},
      sid = controller.snapshot().activeSessionId,
    ) =>
      controller.dispatch({ id: randomUUID(), name, payload, sessionId: sid });
    const service = (
      svc: string,
      method: string,
      params: Record<string, unknown> = {},
      sid?: string,
    ) => call('workspace-service', { service: svc, method, params }, sid);

    // 1) 归档拒删活动进程，未确认拒删，确认删除仅停自有 PTY (127)
    const firstId = controller.snapshot().activeSessionId;
    const ptyA = await service('terminal', 'create', {
      command: {
        file: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'],
      },
    });
    assert.equal(ptyA.ok, true, ptyA.error);
    const pidA = (ptyA.data as { pid: number }).pid;
    await call('new-session');
    const secondId = controller.snapshot().activeSessionId;
    const ptyB = await service('terminal', 'create', {
      command: {
        file: process.execPath,
        args: ['-e', 'setInterval(()=>{},1000)'],
      },
    });
    assert.equal(ptyB.ok, true, ptyB.error);
    const pidB = (ptyB.data as { pid: number }).pid;
    assert.equal(
      (await call('archive-session', { id: firstId, archived: true })).ok,
      false,
    );
    assert.equal((await call('delete-session', { id: firstId })).ok, false);
    assert.equal(alive(pidA), true, '未确认时不要停止进程');
    // 2) 命令输出与终端标签随删除清理，归档不删，另一会话保留 (90)
    for (const [sid, tag] of [
      [firstId, 'PRINTED_FIRST'],
      [secondId, 'PRINTED_SECOND'],
    ] as const) {
      assert.equal((await call('select-session', { id: sid })).ok, true);
      const r = await call(
        'shell',
        { command: `printf '%s\\n' ${tag}`, quiet: false },
        sid,
      );
      assert.equal(r.ok, true, r.error);
    }
    await until(
      async () =>
        (await filesHolding(data, 'PRINTED_FIRST')).length +
          (await filesHolding(home, 'PRINTED_FIRST')).length >
        0,
      { label: '命令输出落盘' },
    );
    const del = await call(
      'delete-session',
      { id: firstId, confirmed: true },
      secondId,
    );
    assert.equal(del.ok, true, del.error);
    await until(() => !alive(pidA));
    assert.equal(alive(pidB), true, '其他会话的进程应继续运行');
    await until(
      async () =>
        (await filesHolding(data, 'PRINTED_FIRST')).length +
          (await filesHolding(home, 'PRINTED_FIRST')).length ===
        0,
      { label: '已删会话命令输出清理' },
    );
    assert.ok(
      (await filesHolding(data, 'PRINTED_SECOND')).length +
        (await filesHolding(home, 'PRINTED_SECOND')).length >
        0,
    );
    assert.equal(
      (
        await service(
          'terminal',
          'close',
          { id: (ptyB.data as { id: string }).id },
          secondId,
        )
      ).ok,
      true,
    );
    await until(() => !alive(pidB));

    // 中断清理与未落盘打开标签保护 (90)
    const closedTab = await service(
      'terminal',
      'create',
      { shell: '/bin/sh' },
      secondId,
    );
    const closedTabId = (closedTab.data as { id: string }).id;
    await service('terminal', 'close', { id: closedTabId }, secondId);
    await service('terminal', 'hide', { id: closedTabId }, secondId);
    const wsHash = createHash('sha256').update(workspace).digest('hex');
    const terminalsDir = join(
      data,
      'workspace-services',
      'workspaces',
      wsHash,
      'terminals',
    );
    const cleaner = (controller as any).commandLogs;
    const { store } = controller as any;
    const origGet = store.get.bind(store);
    store.get = () => undefined;
    try {
      await writeFile(
        join(data, 'workspace-services', 'missing-conversations.json'),
        JSON.stringify({ [secondId]: 0 }),
      );
      await cleaner.sweep();
      assert.ok(
        existsSync(join(terminalsDir, closedTabId)),
        '当前打开但暂未落盘的会话标签应保留',
      );
    } finally {
      store.get = origGet;
    }
    await controller.close();
    controller = startController();
    await controller.initialize();
    await rm(join(data, 'workspace-services', 'missing-conversations.json'), {
      force: true,
    });

    // 3) 运行日志跨 runtime 重启续写、跨实例拒绝、下次启动清空，以及 CommandLogs 清理关闭目录任务与输出 (172, 178, 181)
    const streamRoot = scratch(t);
    const journal = join(streamRoot, 'events.jsonl');
    const ev = (text: string) => ({
      workspaceId: 'w',
      sessionId: 's',
      service: 'terminal' as const,
      resourceId: 'r',
      data: { text },
    });
    const s1 = await WorkspaceEventStream.open(journal, { run: 'run-a' });
    const { cursor } = await s1.append(ev('before restart'));
    await s1.close();
    const s2 = await WorkspaceEventStream.open(journal, { run: 'run-a' });
    await s2.append(ev('after restart'));
    assert.deepEqual(
      (await s2.replay(cursor)).events.map((e: any) => e.data.text),
      ['after restart'],
    );
    await assert.rejects(
      WorkspaceEventStream.open(journal, { run: 'run-b' }),
      /active writer/,
    );
    await s2.close();
    const s3 = await WorkspaceEventStream.open(journal, { run: 'run-b' });
    assert.equal(
      (await readFile(journal)).length,
      0,
      '新一轮启动应清空旧运行日志',
    );
    await s3.close();

    const logRoot = scratch(t);
    const projects = join(logRoot, 'projects');
    const svcDir = join(logRoot, 'services');
    const taskDir = join(logRoot, 'tasks');
    const closedTaskDir = join(taskDir, 'closed');
    mkdirSync(closedTaskDir, { recursive: true });
    const bgDir = join(
      projects,
      'a',
      'background_jobs',
      `${GONE_PID}-${Date.now()}-aa`,
    );
    mkdirSync(bgDir, { recursive: true });
    await writeFile(join(bgDir, 'owners'), '1 deleted\n2 kept\n3 kept\n');
    await writeFile(join(bgDir, 'run-1.log'), 'del');
    await writeFile(join(bgDir, 'run-2.log'), 'keep');
    await writeFile(join(bgDir, 'run-3.log'), 'expired');
    const oldTime = new Date(Date.now() - LOG_KEPT_MS - 60_000);
    await utimes(join(bgDir, 'run-3.log'), oldTime, oldTime);
    const ts = new TaskStore(join(closedTaskDir, 'collaboration.sqlite'));
    for (const id of ['deleted', 'copied', 'kept']) {
      ts.put({
        spec: {
          id: `${id} task`,
          sessionId: id === 'copied' ? 'deleted' : id,
          workspace: logRoot,
          baseline: '',
          dependencies: [],
          access: 'readonly',
          prompt: id,
          acceptanceCriteria: [id],
        },
        state: 'succeeded',
        attempt: 1,
        createdAt: 1,
        updatedAt: 1,
      });
      mkdirSync(taskArtifactDirectory(closedTaskDir, `${id} task`, 1), {
        recursive: true,
      });
    }
    ts.close();
    const wsDir = join(
      svcDir,
      'workspaces',
      createHash('sha256').update('closed-ws').digest('hex'),
    );
    mkdirSync(wsDir, { recursive: true });
    const closedJournal = join(wsDir, 'events.jsonl');
    const prevStream = await WorkspaceEventStream.open(closedJournal, {
      run: 'old-run',
    });
    await prevStream.append(ev('OLD_PRINTED'));
    await prevStream.close();
    const forgotten: string[] = [];
    const failures: unknown[] = [];
    const logs = new CommandLogs({
      dataDir: svcDir,
      run: 'cur-run',
      open: () => [],
      conversation: (id: string) => id === 'kept',
      projects,
      ledger: () =>
        Promise.resolve({
          sessions: () => ['kept', 'deleted'],
          forget: async (ids: Iterable<string>) => {
            forgotten.push(...ids);
          },
          dropCommandOutput: async () => {},
        }),
      tasks: {
        directory: taskDir,
        open: () => [],
        used: async () => new Set(['copied task']),
      },
      failed: (error: unknown) => {
        failures.push(error);
      },
    });
    await writeFile(
      join(svcDir, 'missing-conversations.json'),
      JSON.stringify({ deleted: 0 }),
    );
    await logs.sweep();
    assert.deepEqual(failures, [], '清理不应产生错误');
    assert.deepEqual(forgotten, ['deleted'], '应只清理已删会话的操作记录');
    assert.deepEqual((await readdir(bgDir)).sort(), ['owners', 'run-2.log']);
    assert.equal(
      await readFile(closedJournal, 'utf8'),
      '',
      '关闭目录中上一轮日志应清空',
    );
    const verifyTs = new TaskStore(join(closedTaskDir, 'collaboration.sqlite'));
    try {
      assert.deepEqual(
        verifyTs.list().map((r: any) => r.spec.id),
        ['copied task', 'kept task'],
      );
    } finally {
      verifyTs.close();
    }
    // 其他运行正持有的关闭目录日志不要动
    const held = await WorkspaceEventStream.open(closedJournal, {
      run: 'foreign-run',
    });
    try {
      await held.append(ev('FOREIGN_KEEP'));
      await logs.sweep();
      assert.match(await readFile(closedJournal, 'utf8'), /FOREIGN_KEEP/);
    } finally {
      await held.close();
    }
  },
);

// ── D04 ──
test('D04-清理失败保留历史、拒绝数据目录当工作区、跨终端隔离与输出保护', async (t) => {
  const { RuntimeController } = await desktopModule('runtime-controller.ts');

  // 1) 拒绝把数据目录、其子目录、父目录或符号链接设为默认工作区 (131)
  {
    const root = realpathSync.native(scratch(t));
    const data = join(root, 'Circle');
    const home = join(data, 'runtime-home');
    mkdirSync(join(data, 'updates', 'projects'), { recursive: true });
    mkdirSync(join(root, 'elsewhere'), { recursive: true });
    mkdirSync(home, { recursive: true });
    saveSettings(defaultSettings(), home);
    const controller = new RuntimeController({
      home,
      dataFolder: data,
      userHome: home,
      model: new ScriptedModel([]),
      emit: () => {},
    });
    cleanup(t, () => controller.close());
    const setDefault = (path: string) =>
      controller.dispatch({
        id: randomUUID(),
        name: 'set-default-workspace',
        payload: { path },
        sessionId: controller.snapshot().activeSessionId,
      });
    for (const bad of [data, join(data, 'updates', 'projects'), root]) {
      const r = await setDefault(bad);
      assert.equal(r.ok, false, `应拒绝 ${bad}`);
      assert.match(String(r.error), /data folder/);
    }
    const mixed = await controller.dispatch({
      id: randomUUID(),
      name: 'save-settings',
      payload: {
        settings: { theme: 'dark', workspaceFolder: join(root, 'elsewhere') },
      },
      sessionId: controller.snapshot().activeSessionId,
    });
    assert.equal(mixed.ok, false);
    assert.equal(loadSettings(home).theme, 'auto');
    assert.equal(loadSettings(home).workspace_folder, '');
    if (process.platform !== 'win32') {
      const link = join(root, 'linked-home');
      symlinkSync(home, link, 'dir');
      const linked = new RuntimeController({
        home: link,
        userHome: home,
        model: new ScriptedModel([]),
        emit: () => {},
      });
      try {
        const res = await linked.dispatch({
          id: randomUUID(),
          name: 'set-default-workspace',
          payload: { path: home },
          sessionId: linked.snapshot().activeSessionId,
        });
        assert.equal(res.ok, false, '经符号链接指向数据目录时也应拒绝');
      } finally {
        await linked.close();
      }
    }
    assert.equal((await setDefault(join(root, 'elsewhere'))).ok, true);
  }

  // 2) 桌面清理失败时回传原因并保留历史与 deletionFailed（193 的后端契约），重试可完成 (130)
  {
    const home = scratch(t);
    const workspace = scratch(t);
    saveSettings(trustFolder(defaultSettings(), workspace), home);
    let fail = true;
    const updates: any[] = [];
    const controller = new RuntimeController({
      home,
      workspace,
      userHome: home,
      model: new ScriptedModel([assistant('noted')]),
      emit: (u: any) => updates.push(u),
      beforeDelete: async () => {
        if (fail) throw new Error('cleanup failed');
      },
    });
    cleanup(t, () => controller.close());
    await controller.dispatch({
      id: randomUUID(),
      name: 'prompt',
      payload: { text: 'keep me' },
      sessionId: controller.snapshot().activeSessionId,
    });
    await until(() => {
      const row = controller
        .snapshot()
        .sessions.find(
          (s: any) => s.id === controller.snapshot().activeSessionId,
        );
      return (
        row?.state === 'idle' &&
        row.messages?.some((m: any) => m.text === 'noted')
      );
    });
    const id = controller.snapshot().activeSessionId;
    const failed = await controller.dispatch({
      id: randomUUID(),
      name: 'delete-session',
      payload: { id, confirmed: true },
      sessionId: id,
    });
    assert.equal(failed.ok, false);
    assert.match(String(failed.error), /cleanup failed/);
    const shown = updates
      .at(-1)
      ?.snapshot.sessions.find((s: any) => s.id === id);
    assert.equal(shown?.lifecycle, 'deleting');
    assert.match(shown?.deletionFailed ?? '', /cleanup failed/);
    const reader = new CheckpointStore(home);
    try {
      assert.ok(reader.get(id), '清理失败后数据库历史应保留');
    } finally {
      reader.close();
    }
    fail = false;
    assert.equal(
      (
        await controller.dispatch({
          id: randomUUID(),
          name: 'delete-session',
          payload: { id, confirmed: true },
          sessionId: id,
        })
      ).ok,
      true,
    );
  }

  // 3) 浏览器强制终止失败、慢扩展清理失败、退出中删除、关联会话原子回滚 (237, 297, 507, 508)
  {
    const home = scratch(t);
    const workspace = scratch(t);
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      stdio: 'ignore',
    });
    const realExit = new Promise<void>((resolve) =>
      child.once('close', () => resolve()),
    );
    cleanup(t, async () => {
      if (child.pid !== undefined) {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {}
      }
      await realExit;
    });
    const browser = new ChromeBrowser({
      executable: process.execPath,
      closeTimeout: 40,
    });
    const state = browser as any;
    state.child = child;
    state.cdp = { send: async () => {}, close: () => {} };
    let refuseForce = true;
    state.stopProcess = async (_c: ChildProcess, force: boolean) => {
      if (!force) throw new Error('graceful refused');
      if (refuseForce) throw new Error('forced termination refused');
      (child as unknown as { exitCode: number | null }).exitCode = 1;
      child.emit('exit', 1, null);
    };
    const rt = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings: defaultSettings(),
        model: new ScriptedModel([assistant('saved answer')]),
        headless: true,
        beforeDelete: () => browser.close(),
      }),
    );
    const mgr = new SessionRuntimeManager(() => {
      throw new Error('unexpected');
    });
    mgr.register(rt);
    cleanup(t, () => mgr.close());
    await rt.harness.run('keep until browser stops');
    await assert.rejects(
      mgr.delete(rt.session.id, { confirmed: true }),
      /forced termination refused/,
    );
    assert.ok(rt.store.get(rt.session.id));
    refuseForce = false;
    await mgr.delete(rt.session.id, { confirmed: true });
    assert.equal(mgr.lifecycle(rt.session.id), 'deleted');
  }

  {
    const home = scratch(t);
    const workspace = scratch(t);
    const extDir = join(home, 'extensions', 'slow-delete');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      join(extDir, 'extension.mjs'),
      `import {existsSync,writeFileSync} from 'node:fs';
       import {join} from 'node:path';
       import {setTimeout as delay} from 'node:timers/promises';
       export function register(api) {
         api.background((async () => {
           await new Promise(r => api.signal.addEventListener('abort', r, {once:true}));
           writeFileSync(join(api.workspace, 'cleaning'), 'started');
           while (existsSync(api.workspace) && !existsSync(join(api.workspace, 'gate'))) await delay(20);
           writeFileSync(join(api.workspace, 'cleanup'), 'finished');
         })());
       }`,
    );
    cleanup(t, () => writeFileSync(join(workspace, 'gate'), ''));
    const rt = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings: defaultSettings(),
        model: new ScriptedModel(),
        headless: true,
        integrations: true,
        bundledExtensions: false,
        localContext: false,
      }),
    );
    cleanup(t, () => rt.close());
    await rt.initialize();
    await assert.rejects(rt.deleteSession(), /cleanup is still running/);
    assert.ok(rt.store.get(rt.session.id));
    assert.equal(sessionOccupied(home, rt.session.id), true);
    writeFileSync(join(workspace, 'gate'), '');
    await until(() => existsSync(join(workspace, 'cleanup')));
    await rt.deleteSession();
    assert.equal(sessionOccupied(home, rt.session.id), false);
  }

  {
    const [home, workspace] = [scratch(t), scratch(t)];
    let deleting!: AgentRuntime;
    let peers: string[] = [];
    const manager = new SessionRuntimeManager(
      (folder, session) =>
        new AgentRuntime(
          isolatedRuntimeOptions(t, {
            workspace: folder,
            home,
            session,
            settings: defaultSettings(),
            model: new ScriptedModel(),
            headless: true,
            beforeDelete: async () => {
              for (const p of peers) await manager.join(deleting.session.id, p);
              return peers;
            },
          }),
        ),
    );
    cleanup(t, () => manager.close());
    const store = new CheckpointStore(home);
    cleanup(t, () => store.close());
    const closedPeer = store.create(workspace, 'm', 'two').id;
    const subPeer = store.create(
      workspace,
      'm',
      'its',
      undefined,
      closedPeer,
    ).id;
    const stays = store.create(workspace, 'm', 'three').id;
    peers = [closedPeer];
    deleting = manager.create(workspace);
    const elsewhere = new CheckpointStore(home);
    cleanup(t, () => elsewhere.close());
    elsewhere.claimSession(closedPeer);
    await assert.rejects(
      manager.delete(deleting.session.id),
      SessionOccupiedError,
    );
    assert.ok(
      store.get(deleting.session.id) &&
        store.get(closedPeer) &&
        store.get(subPeer),
      '被占时整批不要删',
    );
    elsewhere.releaseSession(closedPeer);
    const db = new DatabaseSync(join(home, 'circle.sqlite'));
    cleanup(t, () => db.close());
    db.exec(
      `CREATE TRIGGER refuse BEFORE DELETE ON sessions WHEN OLD.id = '${subPeer}' BEGIN SELECT RAISE(ABORT, 'disk full'); END`,
    );
    await assert.rejects(manager.delete(deleting.session.id), /disk full/);
    assert.ok(
      store.get(deleting.session.id) &&
        store.get(closedPeer) &&
        store.get(subPeer),
      '写库失败应整批回滚',
    );
    db.exec('DROP TRIGGER refuse');
    await manager.delete(deleting.session.id);
    assert.equal(store.get(deleting.session.id), undefined);
    assert.equal(store.get(closedPeer), undefined);
    assert.ok(store.get(stays), '无关会话应保留');
    // 关闭途中拒绝删除 (507)
    const closingRt = manager.create(workspace);
    const closing = manager.close();
    await assert.rejects(
      manager.delete(closingRt.session.id),
      /manager is closing/,
    );
    await closing;
    assert.ok(store.get(closingRt.session.id));
  }

  // 4) 另一进程占用会话时拒绝打开、写入、切换与删除 (510)
  {
    const home = scratch(t);
    const workspace = scratch(t);
    const modUrl = (name: string) =>
      JSON.stringify(
        pathToFileURL(join(process.cwd(), 'src', name + '.ts')).href,
      );
    const worker = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `
        import { AgentRuntime } from ${modUrl('runtime')};
        import { defaultSettings } from ${modUrl('settings')};
        import { ScriptedModel } from ${modUrl('testing')};
        const rt = new AgentRuntime({ workspace: process.env.TEST_WORKSPACE, home: process.env.TEST_HOME, userHome: ${JSON.stringify(isolatedUserHome(t))}, instructionCeiling: ${JSON.stringify(instructionCeilingFor(workspace))}, settings: defaultSettings(), model: new ScriptedModel(), headless: true });
        process.send({ id: rt.session.id });
        process.on('message', async () => { await rt.close(); process.send({ closed: true }); process.disconnect(); });
        `,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          CIRCLE_HOME: home,
          TEST_HOME: home,
          TEST_WORKSPACE: workspace,
        },
        stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      },
    );
    cleanup(t, async () => {
      if (worker.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, 'exit');
        worker.kill('SIGKILL');
        await exited;
      }
    });
    const [{ id }] = (await once(worker, 'message')) as [{ id: string }];
    const reader = new CheckpointStore(home);
    cleanup(t, () => reader.close());
    assert.throws(() => reader.delete(id), SessionOccupiedError);
    assert.throws(
      () => reader.append(id, [{ id: 'x', role: 'user', content: 'no' }]),
      SessionOccupiedError,
    );
    assert.throws(() => reader.select(id, null), SessionOccupiedError);
    const done = once(worker, 'exit');
    worker.send('stop');
    await done;
    reader.delete(id);
    assert.equal(reader.get(id), undefined);
  }

  // 5) 命令输出按会话删除，并保护运行中、刚结束、未读通知与活跃进程目录 (343, 344, 345)
  {
    const folder = scratch(t);
    const data = join(folder, 'data');
    startedDaysAgo(t, 365);
    const jobs = new JobRegistry(new Sandbox(folder, data));
    cleanup(t, () => jobs.close().then(() => {}));
    const script = join(folder, 'echo.cjs');
    writeFileSync(script, "console.log('printed')");
    const echo = `"${process.execPath}" "${script}"`;
    const leave = (pid: number, began: number, owners: string[]) => {
      const name = `${pid}-${began}-abcdef01`;
      mkdirSync(join(data, 'background_jobs', name), { recursive: true });
      mkdirSync(join(data, 'scratch', name), { recursive: true });
      owners.forEach((_, i) =>
        writeFileSync(
          join(data, 'background_jobs', name, `run-${i + 1}.log`),
          'p',
        ),
      );
      writeFileSync(
        join(data, 'background_jobs', name, 'owners'),
        owners.map((id, i) => `${i + 1} ${id}\n`).join(''),
      );
      writeFileSync(join(data, 'scratch', name, 'w'), 'x');
      return name;
    };
    const alone = leave(GONE_PID, Date.now() - 1000, ['deleted']);
    const live = leave(process.ppid, Date.now() - 2000, ['deleted']);
    assert.equal(
      endedRuns(data).includes(live),
      false,
      '活着的进程目录不要判为已结束',
    );
    await jobs.execute(echo, { sessionId: 'deleted' }, signal);
    await jobs.execute(echo, { sessionId: 'kept' }, signal);
    const quiet = await jobs.startShell(
      `"${process.execPath}" -e "console.log('hi');process.stdin.resume();setInterval(()=>{},1000)"`,
      { sessionId: 'one' },
    );
    await until(
      () =>
        existsSync(quiet.outputPath) &&
        readFileSync(quiet.outputPath, 'utf8').length > 0,
    );
    const old = new Date(Date.now() - 8 * DAY);
    utimesSync(quiet.outputPath, old, old);
    await discardOutput(data, (id) => id === 'deleted');
    assert.equal(existsSync(join(data, 'background_jobs', alone)), false);
    assert.equal(existsSync(join(data, 'scratch', alone)), false);
    assert.equal(
      existsSync(join(data, 'background_jobs', live)),
      true,
      '活着的实例输出应保留',
    );
    assert.equal(existsSync(quiet.outputPath), true, '运行中的输出应保留');
    await jobs.stop(quiet.id, 'user');
    jobs.takeNotices('one');
    await discardOutput(data, (_, ended) => ended < Date.now() - 7 * DAY);
    assert.equal(existsSync(quiet.outputPath), true, '刚结束的输出应保留');
    const untold = await jobs.startShell(echo, { sessionId: 'one' });
    await jobs.wait([untold.id], 5, signal);
    utimesSync(untold.outputPath, old, old);
    await discardOutput(data, (_, ended) => ended < Date.now() - 7 * DAY);
    assert.match(
      jobs.takeNotices('one')[0]!.content,
      /printed/,
      '未读通知输出应保留',
    );
    await discardOutput(data, (_, ended) => ended < Date.now() - 7 * DAY);
    assert.equal(existsSync(untold.outputPath), false);
  }
});

// ── D05 ──
test('D05-终端 /resume 删除与切换：取消保留、后台审批取消、进程收割、失败重试、并发删除与退出等待', async (t) => {
  // 1) esc 取消保留；enter 确认只停选中运行会话并切到最新未占用会话；跳过他端打开的会话 (341, 532, 573, 576)
  {
    const running = heldReply('still running');
    const { app, ui, home, workspace, model, key } = await createApp(t, [
      assistant('answer one'),
      running.reply,
    ]);
    const previous = app.runtime!;
    await app.submit('question one');
    await app.command('new', '');
    const deleted = app.runtime!;
    const deletedId = deleted.session.id;
    const turn = app.submit('running session');
    await until(() => model.requests.length === 2);
    const foreign = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings: defaultSettings(),
        model: new ScriptedModel([]),
        headless: true,
      }),
    );
    cleanup(t, () => foreign.close());
    await app.command('resume', '');
    const picker = app.state.picker!;
    picker.focus = picker.matches().findIndex((item) => item.key === deletedId);
    key('ctrl+k');
    await until(() => Boolean(picker.asking));
    assert.equal(deleted.busy, true, '询问期间不要停止会话');
    key('escape');
    assert.ok(previous.store.get(deletedId), 'esc 取消后会话应保留');
    key('ctrl+k');
    await until(() => Boolean(picker.asking));
    key('enter');
    await until(() => app.runtime === previous);
    await turn;
    assert.equal(previous.store.get(deletedId), undefined);
    assert.equal(ui.sessions.lifecycle(deletedId), 'deleted');
    assert.notEqual(
      app.runtime!.session.id,
      foreign.session.id,
      '应跳过其他终端打开的会话',
    );
    assert.equal(foreign.isClosing, false);
    await assert.rejects(ui.changeSession(deletedId), /delet/);
  }

  // 2) 删除等待审批的后台会话取消真实写入，并先收割真实子进程 (574, 575)
  {
    let release!: () => void;
    const gateWrite = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bReply = heldReply('B alive');
    const { app, ui, workspace, model } = await createApp(t, [
      async () => {
        await gateWrite;
        return assistant('', [
          {
            id: 'late-write',
            name: 'write_file',
            args: { file_path: 'never.txt', content: 'should not exist' },
          },
        ]);
      },
      bReply.reply,
    ]);
    const a = app.runtime!;
    const fixture = await cancellationFixture(t, workspace);
    const job = await a.jobs.startShell(fixture.command, {
      sessionId: a.session.id,
      startedBy: 'user',
    });
    await fixture.ready();
    const turnA = app.submit('A waits');
    await until(() => model.requests.length === 1);
    await app.command('new', '');
    const b = app.runtime!;
    const turnB = app.submit('B works');
    await until(() => model.requests.length === 2);
    release();
    await until(() => ui.views.get(a).interactions.pendingCount === 1);
    await ui.deleteSession(a.session.id);
    await turnA;
    assert.equal(await fixture.release(), 'closed', '子进程应在删除完成前退出');
    assert.equal(a.jobs.get(job.id)?.status, 'stopped');
    assert.equal(
      existsSync(join(workspace, 'never.txt')),
      false,
      '待审批写入不要落盘',
    );
    assert.equal(app.runtime, b);
    bReply.release();
    await turnB;
    assert.equal(b.store.get(a.session.id), undefined);
  }

  // 3) 清理失败保留历史并支持确认重试 (577)
  {
    const { app, ui, key } = await createApp(t, [
      assistant('keep history'),
      assistant('other history'),
    ]);
    const runtime = app.runtime!;
    const id = runtime.session.id;
    await app.submit('must survive');
    await app.command('new', '');
    const other = app.runtime!;
    await app.submit('the other');
    await ui.changeSession(id);
    const origBefore = runtime.options.beforeDelete;
    runtime.options.beforeDelete = async () => {
      throw new Error('browser cleanup failed');
    };
    await app.command('resume', '');
    key('ctrl+k');
    await until(() => Boolean(app.state.picker?.asking));
    key('enter');
    await until(() =>
      app.state.notices.some((n) => n.includes('browser cleanup failed')),
    );
    assert.ok(runtime.store.get(id));
    assert.equal(ui.sessions.lifecycle(id), 'deleting');
    runtime.options.beforeDelete = origBefore;
    await app.command('resume', '');
    const picker = app.state.picker!;
    picker.focus = picker.matches().findIndex((item) => item.key === id);
    key('ctrl+k');
    await until(() => Boolean(picker.asking));
    key('enter');
    await until(() => other.store.get(id) === undefined);
    assert.equal(app.runtime, other);
  }

  // 4) 并发删除两个会话落在保留会话上，以及删除途中退出不报错 (578, 579)
  {
    const { app, ui, key } = await createApp(t, [
      assistant('one'),
      assistant('two'),
      assistant('three'),
    ]);
    const stays = app.runtime!;
    await app.submit('stays');
    await app.command('new', '');
    const second = app.runtime!;
    await app.submit('second');
    await app.command('new', '');
    const first = app.runtime!;
    await app.submit('first');
    const held = gate();
    first.options.beforeDelete = () => held.promise;
    const removeViaPicker = async (id: string, targetState: string) => {
      await app.command('resume', '');
      const picker = app.state.picker!;
      picker.focus = picker.matches().findIndex((item) => item.key === id);
      key('ctrl+k');
      await until(() => Boolean(picker.asking));
      key('enter');
      await until(() => ui.sessions.lifecycle(id) === targetState);
    };
    await removeViaPicker(first.session.id, 'deleting');
    await removeViaPicker(second.session.id, 'deleted');
    held.resolve();
    await until(() => app.runtime === stays);
    assert.equal(ui.sessions.lifecycle(first.session.id), 'deleted');
  }

  {
    const { app, ui, key } = await createApp(t, [
      assistant('one'),
      assistant('two'),
    ]);
    const id = app.runtime!.session.id;
    const held = gate();
    app.runtime!.options.beforeDelete = () => held.promise;
    await app.submit('to delete');
    await app.command('new', '');
    await app.submit('other');
    await app.command('resume', '');
    const picker = app.state.picker!;
    picker.focus = picker.matches().findIndex((item) => item.key === id);
    key('ctrl+k');
    await until(() => Boolean(picker.asking));
    key('enter');
    await until(() => ui.sessions.lifecycle(id) === 'deleting');
    const closing = app.close();
    held.resolve();
    await closing;
    assert.equal(ui.sessions.lifecycle(id), 'deleted');
  }

  // 5) 删除当前会话后下一会话启动期继续按 ctrl+k 和输入不崩溃不误删 (580)
  {
    const { app, ui, key } = await createApp(t, [
      assistant('one'),
      assistant('two'),
      assistant('three'),
      assistant('four'),
    ]);
    await app.submit('first');
    await app.command('new', '');
    const next = app.runtime!;
    await app.submit('second');
    const origInit = next.initialize.bind(next);
    await app.command('new', '');
    const gone = app.runtime!;
    await app.submit('gone');
    const started = gate();
    next.initialize = async () => {
      await started.promise;
      await origInit();
    };
    await app.command('resume', '');
    key('ctrl+k');
    await until(() => Boolean(app.state.picker?.asking));
    key('enter');
    await until(() => ui.sessions.lifecycle(gone.session.id) === 'deleted');
    await until(() => app.runtime === next);
    key('ctrl+k');
    ui.composer.paste('typed meanwhile');
    key('enter');
    started.resolve();
    await until(
      () => next.store.messages(next.session.id).at(-1)?.content === 'four',
    );
    assert.equal(
      next.store.messages(next.session.id).at(-2)?.content,
      'typed meanwhile',
    );
  }
});

// ── D06 ──
test('D06-草稿与空会话保护、工作树失败清理、不可读目标、/memory 删行、定时任务删除与 /logout 保留会话', async (t) => {
  const { RuntimeController } = await desktopModule('runtime-controller.ts');

  // 1) 只设目标或延迟入队首条消息的会话不被空会话清理删掉；真正空的会被清掉 (293, 501)
  {
    const home = scratch(t);
    const workspace = scratch(t);
    let store = new CheckpointStore(home);
    const withGoal = store.create(workspace, 'scripted').id;
    const trulyEmpty = store.create(workspace, 'scripted').id;
    const deferred = store.create(
      workspace,
      'model',
      '',
      'deferred-queued',
      null,
      true,
    );
    store.setGoal(withGoal, newGoal('keep goal session'));
    const queued = store.inputs.enqueue(
      deferred.id,
      'epoch-1',
      'followUp',
      { text: 'queued first', display: 'queued first' },
      'stable-first',
    );
    store.purgeEmptySessions();
    assert.ok(store.get(withGoal), '设了目标的会话应保留');
    assert.ok(store.get(deferred.id), '有首条待发消息的会话应保留');
    assert.equal(store.get(trulyEmpty), undefined, '真正空的会话应清理');
    store.close();
    store = new CheckpointStore(home);
    try {
      store.inputs.recover(deferred.id, 'epoch-2');
      store.purgeEmptySessions();
      assert.equal(
        store.inputs.recoverable(deferred.id).items[0]?.id,
        queued.id,
        '重启后消息仍在且不自动重放',
      );
      assert.deepEqual(store.messages(deferred.id), []);
    } finally {
      store.close();
    }
  }

  // 2) 无消息会话中已完成文件保存并复核后不被当空会话复用，重启不重放 (121)
  {
    const root = scratch(t);
    const home = join(root, 'home');
    const ws = join(root, 'ws');
    mkdirSync(home, { recursive: true });
    mkdirSync(ws, { recursive: true });
    saveSettings(trustFolder(defaultSettings(), ws), home);
    const openCtrl = () =>
      new RuntimeController({
        home,
        workspace: ws,
        userHome: home,
        model: new ScriptedModel(),
        emit: () => {},
      });
    let ctrl = openCtrl();
    try {
      const owner = ctrl.snapshot().activeSessionId;
      await writeFile(join(ws, 'value.txt'), 'before');
      const readRes = await ctrl.dispatch({
        id: randomUUID(),
        name: 'workspace-service',
        payload: {
          service: 'documents',
          method: 'read',
          params: { path: 'value.txt' },
        },
        sessionId: owner,
      });
      const saveRes = await ctrl.dispatch({
        id: randomUUID(),
        name: 'workspace-service',
        payload: {
          service: 'documents',
          method: 'save',
          params: {
            path: 'value.txt',
            content: 'saved once',
            expectedRevision: readRes.data.revision,
          },
        },
        sessionId: owner,
      });
      assert.equal(saveRes.ok, true, saveRes.error);
      const next = await ctrl.dispatch({
        id: randomUUID(),
        name: 'new-session',
        payload: {},
        sessionId: owner,
      });
      assert.notEqual(
        next.data.sessionId,
        owner,
        '有操作记录的会话不要当空会话复用',
      );
      await ctrl.close();
      ctrl = openCtrl();
      assert.equal(await readFile(join(ws, 'value.txt'), 'utf8'), 'saved once');
    } finally {
      await ctrl.close();
    }
  }

  // 3) 终端队列关闭即丢且不留已消费/已丢弃载荷；恢复草稿丢弃同时清空载荷和回执 (200 的后端契约, 556, 557)
  {
    const home = scratch(t);
    const ws = scratch(t);
    const clearedPayload = '{"text":"","display":""}';
    const openRt = (sessionId?: string, preserveQueuedInputs = false) =>
      new AgentRuntime(
        isolatedRuntimeOptions(t, {
          home,
          userHome: home,
          workspace: ws,
          sessionId,
          model: new ScriptedModel([assistant('one'), assistant('two')]),
          settings: defaultSettings(),
          headless: true,
          bundledExtensions: false,
          screenshot: false,
          preserveQueuedInputs,
        }),
      );
    let rt = openRt();
    const id = rt.session.id;
    await rt.harness.run('first');
    rt.harness.queue('read by model', 'followUp');
    await rt.harness.run();
    rt.harness.queue('removed one');
    rt.harness.removeQueued('steer', 0, 'removed one');
    rt.harness.queue('cleared one');
    rt.harness.clearQueue();
    rt.harness.queue('left on quit', 'followUp');
    await rt.close();
    rt = openRt(id);
    try {
      assert.deepEqual(rt.harness.recoverableInputs.items, []);
      const db = (rt.store as unknown as { db: DatabaseSync }).db;
      const rows = db
        .prepare('SELECT state, payload FROM input_outbox WHERE session_id = ?')
        .all(id) as {
        state: string;
        payload: string;
      }[];
      for (const row of rows) {
        assert.notEqual(row.state, 'queued');
        assert.equal(row.payload, clearedPayload);
      }
      assert.ok(rt.harness.messages.some((m) => m.content === 'read by model'));
    } finally {
      await rt.close();
    }

    let draftRt = openRt(undefined, true);
    const draftId = draftRt.session.id;
    draftRt.harness.queue('secret draft text');
    await draftRt.close();
    draftRt = openRt(draftId, true);
    try {
      const recovery = draftRt.harness.recoverableInputs;
      const item = recovery.items[0]!;
      draftRt.harness.resolveInputs({
        ids: [item.id],
        expectedVersion: recovery.version,
        operationId: 'drop-1',
        action: 'discard',
      });
      const db = (draftRt.store as unknown as { db: DatabaseSync }).db;
      const row = db
        .prepare('SELECT payload FROM input_outbox WHERE session_id = ?')
        .get(draftId) as { payload: string };
      assert.equal(row.payload, clearedPayload);
      const receipt = db
        .prepare(
          'SELECT result FROM input_outbox_operations WHERE session_id = ?',
        )
        .get(draftId) as {
        result: string;
      };
      assert.equal(
        receipt.result.includes('secret draft text'),
        false,
        '回执中也不要留草稿原文',
      );
    } finally {
      await draftRt.close();
    }
  }

  // 4) 首次提交失败清掉干净工作树与分支；钩子改过的工作树保留并披露路径 (89)
  {
    const home = scratch(t);
    const ws = realpathSync.native(scratch(t));
    await initGitRepo(ws);
    saveSettings(trustFolder(defaultSettings(), ws), home);
    const ctrl = new RuntimeController({
      home,
      workspace: ws,
      userHome: home,
      model: new ScriptedModel([]),
      emit: () => {},
    });
    cleanup(t, () => ctrl.close());
    const wsId = ctrl.snapshot().workspaces[0]!.id;
    const before = gitSync(ws, 'worktree', 'list', '--porcelain');
    const badMode = await ctrl.dispatch({
      id: randomUUID(),
      name: 'begin-session',
      payload: {
        workspaceId: wsId,
        worktreeBase: 'main',
        text: 'bad',
        mode: 'incorrect',
      },
      sessionId: ctrl.snapshot().activeSessionId,
    });
    assert.equal(badMode.ok, false);
    assert.equal(gitSync(ws, 'worktree', 'list', '--porcelain'), before);
    assert.equal(gitSync(ws, 'branch', '--list', 'circle-*'), '');

    const hook = join(ws, '.git', 'hooks', 'post-checkout');
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const cleanFail = await ctrl.dispatch({
      id: randomUUID(),
      name: 'begin-session',
      payload: { workspaceId: wsId, worktreeBase: 'main', text: 'first' },
      sessionId: ctrl.snapshot().activeSessionId,
    });
    assert.equal(cleanFail.ok, false);
    assert.equal(gitSync(ws, 'worktree', 'list', '--porcelain'), before);

    await writeFile(
      hook,
      '#!/bin/sh\nprintf "saved by hook" > retained.txt\nexit 1\n',
      { mode: 0o755 },
    );
    const dirtyFail = await ctrl.dispatch({
      id: randomUUID(),
      name: 'begin-session',
      payload: { workspaceId: wsId, worktreeBase: 'main', text: 'first' },
      sessionId: ctrl.snapshot().activeSessionId,
    });
    assert.equal(dirtyFail.ok, false);
    const listed = await ctrl.dispatch({
      id: randomUUID(),
      name: 'checkouts',
      payload: { workspaceId: wsId },
      sessionId: ctrl.snapshot().activeSessionId,
    });
    const [retained] = (
      listed.data as { current: boolean; path: string }[]
    ).filter((c) => !c.current);
    assert.ok(retained);
    assert.ok(String(dirtyFail.error).includes(retained.path));
    assert.equal(
      await readFile(join(retained.path, 'retained.txt'), 'utf8'),
      'saved by hook',
    );
  }

  // 5) 不可读目标不被 /goal set 或 /new 覆盖，只有 /goal clear 可删 (595)
  {
    const home = scratch(t);
    const ws = scratch(t);
    const settings = trustFolder(defaultSettings(), ws);
    const init = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace: ws,
        settings,
        model: new ScriptedModel([]),
      }),
    );
    await init.initialize();
    const sid = init.session.id;
    await init.close();
    const broken = '{"objective":';
    const patchStore = new CheckpointStore(home);
    try {
      (patchStore as unknown as { db: DatabaseSync }).db
        .prepare(
          'INSERT OR REPLACE INTO session_goals (session_id, goal) VALUES (?, ?)',
        )
        .run(sid, broken);
    } finally {
      patchStore.close();
    }
    const rt = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace: ws,
        settings,
        model: new ScriptedModel([]),
        sessionId: sid,
      }),
    );
    cleanup(t, () => rt.close());
    await rt.initialize();
    const view = rt.automationView();
    assert.match(stripAnsi(automationStatus(view, 120)), /goal unreadable/);
    assert.match(
      stripAnsi(automationWords(view, 120)),
      /goal unreadable.*\/goal clear/,
    );
    assert.throws(
      () => rt.sessionAutomation('goal', 'overwrite'),
      AutomationRefused,
    );
    const gone = (rt as any).automation.discard();
    assert.equal(gone[0]?.event, 'unread');
    const cleared = rt.sessionAutomation('goal', 'clear');
    assert.match(automationText(cleared), /^unreadable goal cleared/);
    assert.equal(rt.automationView().unreadableGoal, undefined);
  }

  // 6) /memory 保留手写内容、按当前行号删单行，并在 Circle 自建文件删空时删除文件 (403, 533)
  {
    const home = scratch(t);
    const ws = scratch(t);
    const settings = trustFolder(defaultSettings(), ws);
    settings.initialized = true;
    saveSettings(settings, home);
    writeFileSync(join(ws, 'MEMORY.md'), '# Notes\n\nPrefer pnpm here.\n');
    const { app } = await createApp(t, [], {
      home,
      workspace: ws,
      settings: loadSettings(home),
    });
    await app.submit('/memory add first line');
    await app.submit('/memory add account box note');
    assert.equal(
      memoryEntries(memoryTargetFor('project', ws, home)).length,
      1,
      '只列 Circle 写入的行',
    );
    assert.match(
      readFileSync(join(ws, 'MEMORY.md'), 'utf8'),
      /Prefer pnpm here\./,
    );
    await app.submit('/memory remove 1');
    assert.match(
      readFileSync(join(ws, 'MEMORY.md'), 'utf8'),
      /Prefer pnpm here\./,
      '手写内容应保留',
    );
    assert.equal(
      readFileSync(join(ws, 'MEMORY.md'), 'utf8').includes('first line'),
      false,
    );
    await app.submit('/memory remove 1');
    assert.equal(
      existsSync(join(home, 'MEMORY.md')),
      false,
      'Circle 自建文件删空后应删除',
    );
  }

  // 7) 定时任务端到端：新增、运行、启停、只删目标任务 (480)
  {
    const home = scratch(t);
    const ws = scratch(t);
    const server = createServer(async (req, res) => {
      for await (const _ of req) void _;
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'gateway' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'all done' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup(t, async () => {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    let settings = defaultSettings();
    settings.initialized = true;
    settings.auth.base_url = `http://127.0.0.1:${addr.port}/v1`;
    settings.auth.model = 'gateway';
    settings = trustFolder(settings, ws);
    saveSettings(settings, home);
    saveCredentials({ api_key: 'test-key' }, home);
    const tsxLoader = pathToFileURL(
      join(process.cwd(), 'node_modules', 'tsx', 'dist', 'loader.mjs'),
    ).href;
    const cli = join(process.cwd(), 'src', 'cli.ts');
    const runCli = (args: string[]) =>
      new Promise<{ code: number | null; out: string; err: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            ['--import', tsxLoader, cli, ...args],
            {
              cwd: process.cwd(),
              env: {
                ...process.env,
                CIRCLE_HOME: home,
                CIRCLE_NO_TUI: '1',
                CIRCLE_NO_MODELS_REFRESH: '1',
                CIRCLE_JOB_WAIT: '0',
                CIRCLE_NO_UPDATE_CHECK: '1',
              },
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: true,
            },
          );
          let out = '';
          let err = '';
          child.stdout.setEncoding('utf8');
          child.stderr.setEncoding('utf8');
          child.stdout.on('data', (c) => (out += c));
          child.stderr.on('data', (c) => (err += c));
          child.once('error', reject);
          child.once('close', (code) => resolve({ code, out, err }));
        },
      );
    assert.equal(
      (
        await runCli([
          'schedule',
          'add',
          'notes',
          'summarize',
          '--daily',
          '09:30',
          '-w',
          ws,
        ])
      ).code,
      0,
    );
    assert.equal(
      (
        await runCli([
          'schedule',
          'add',
          'keep-me',
          'still here',
          '--daily',
          '10:00',
          '-w',
          ws,
        ])
      ).code,
      0,
    );
    const runRes = await runCli(['schedule', 'run', 'notes']);
    assert.equal(runRes.code, 0, runRes.out + runRes.err);
    const rec = getSchedule('notes', home);
    assert.match(
      readFileSync(
        join(schedulesRoot(home), 'notes', rec.last_run!.log),
        'utf8',
      ),
      /all done/,
    );
    assert.equal((await runCli(['schedule', 'start'])).code, 0);
    assert.equal((await runCli(['schedule', 'stop'])).code, 0);
    assert.equal((await runCli(['schedule', 'remove', 'notes'])).code, 0);
    assert.throws(() => getSchedule('notes', home));
    assert.equal(
      getSchedule('keep-me', home).name,
      'keep-me',
      '未删的定时任务应保留',
    );
  }

  // 8) /logout：运行中先拒绝并保持 /skill 可用，停下后清掉密钥、连接和缓存模型列表但保留其他设置与当前会话 (420, 423, 531)
  {
    const home = scratch(t);
    const ws = scratch(t);
    mkdirSync(join(home, 'skills', 'demo'), { recursive: true });
    writeFileSync(
      join(home, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: demo skill\n---\nReply briefly.\n',
    );
    const cacheServer = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'm1' }] }));
    });
    await new Promise<void>((r) => cacheServer.listen(0, '127.0.0.1', r));
    cleanup(t, async () => {
      cacheServer.closeAllConnections();
      await new Promise<void>((r) => cacheServer.close(() => r()));
    });
    const addr = cacheServer.address();
    assert.ok(addr && typeof addr === 'object');
    const settings = trustFolder(defaultSettings(), ws);
    settings.initialized = true;
    settings.auth.base_url = `http://127.0.0.1:${addr.port}/v1`;
    settings.auth.model = 'm1';
    settings.theme = 'dark';
    saveSettings(settings, home);
    saveCredentials({ api_key: 'sk-live' }, home);
    await new OpenCodeLists(home)
      .read(`http://127.0.0.1:${addr.port}`, 'sk-live')
      .catch(() => {});
    const cacheFile = join(home, 'cache', 'opencode-models.json');
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(
      cacheFile,
      JSON.stringify({ fetchedAt: Date.now(), rows: [] }),
    );
    const blocked = heldReply('wait');
    const { app, ui, model } = await createApp(t, [blocked.reply], {
      home,
      workspace: ws,
      settings: structuredClone(settings),
    });
    const turn = app.runtime!.harness.run('work').catch(() => {});
    try {
      await until(() => model.requests.length === 1);
      await app.command('logout', '');
      assert.equal(
        loadCredentials(home).api_key,
        'sk-live',
        '运行中不要清除密钥',
      );
      await app.command('skill', '');
      assert.ok(
        app.state.notices.some(
          (n) => n.startsWith('Skills:') && n.includes('demo'),
        ),
        '/skill 仍应可用',
      );
    } finally {
      blocked.release();
      await turn;
    }
    await app.submit('/logout');
    assert.deepEqual(loadCredentials(home), {});
    assert.equal(existsSync(cacheFile), false, '退出登录应删掉缓存的模型列表');
    const after = loadSettings(home);
    assert.equal(after.initialized, false);
    assert.equal(after.auth.base_url, '');
    assert.equal(after.theme, 'dark', '其他设置应保留');
    assert.equal(ui.ended, false, '当前会话应保持打开');
  }
});

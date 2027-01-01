// 备份回滚、导出导入、数据库拒绝、版本升级、技能包同步与卸载保护的故事测试。
// 每条故事走真实产品入口，检查磁盘、SQLite、进程列表与请求体上的真实不可逆结果。
// 覆盖 64 条精选保护项（具体映射见交付报告；Windows MSI 安装包与桌面主进程监督器等无法在当前环境直接启动的条目也在报告中如实说明）。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  CheckpointStore,
  emptyContextState,
} from '../../src/checkpoint_store.js';
import { ContextManager } from '../../src/context_middleware.js';
import { FileRewindJournal } from '../../src/file_rewind.js';
import {
  activeVersion,
  assetName,
  fileInventory,
  pointToRelease,
  stageRelease,
  validateRelease,
} from '../../src/install_layout.js';
import { runningFrom, type Run } from '../../src/install_processes.js';
import {
  computeObjectDigest,
  sha256 as knowledgeSha256,
} from '../../src/knowledge/canonical.js';
import {
  installedPersonalPacks,
  installPersonalPack,
} from '../../src/knowledge/packs.js';
import { KnowledgeService } from '../../src/knowledge/service.js';
import { KnowledgeStore } from '../../src/knowledge/store.js';
import { SyncHttp } from '../../src/knowledge/sync-http.js';
import { KnowledgeSync } from '../../src/knowledge/sync.js';
import {
  LocalSkillsError,
  installPack,
  placePack,
  verifyInstalled,
} from '../../src/local_skills.js';
import type { RemoteModel } from '../../src/remote_bot.js';
import { serveRemoteBot } from '../../src/remote_bot_service.js';
import { AgentRuntime } from '../../src/runtime.js';
import { Sandbox } from '../../src/sandbox.js';
import { saveSecret } from '../../src/secrets.js';
import {
  parseDiscovery,
  type ServerDiscovery,
} from '../../src/server_resolution.js';
import { UnreadableGoalError, readGoal } from '../../src/session_goal.js';
import { fromJsonl, toSessionBundle } from '../../src/session_export.js';
import { validateSessionGraph } from '../../src/session_graph.js';
import {
  defaultSettings,
  saveCredentials,
  trustFolder,
} from '../../src/settings.js';
import {
  shellProbe,
  shellStartupFile,
  withoutStrayZshrc,
  zshIsInstalled,
} from '../../src/shell_rc.js';
import { discoverSkills } from '../../src/skills.js';
import { ScriptedModel } from '../../src/testing.js';
import { buildTools } from '../../src/tools.js';
import type { Message } from '../../src/types.js';
import {
  uninstallInstalled,
  windowsDeferredRemoval,
} from '../../src/uninstall.js';
import {
  runCircleTerminalUpgrade,
  updateInstalled,
  versionsSince,
} from '../../src/update.js';
import { VERSION } from '../../src/version.js';
import {
  WindowsProcessApiError,
  enumerateWindowsProcesses,
  type NativeProcessEntry,
  type WindowsProcessApi,
} from '../../src/windows_process_native.js';
import { FakeSyncServer } from '../fixtures/knowledge-sync/fake-server.js';
import {
  cleanup,
  cleanupServer,
  isolatedRuntimeOptions,
  scratch,
  until,
} from '../helpers.js';
import { mcpStub } from '../mcp-stub.js';
import { fixture } from '../release-fixture.js';
import { storySession } from './support/session.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const HUB_TOKEN = 'synthetic-story-hub-token';
const PACK_ONLY_KINDS = [
  'bytes',
  'deletion',
  'inventory_page',
  'pack_manifest',
  'snapshot',
] as const;

const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

const userMsg = (id: string, content = id): Message => ({
  id,
  role: 'user',
  content,
});

const assistantMsg = (id: string, content = id): Message => ({
  id,
  role: 'assistant',
  content,
});

interface DesktopDocuments {
  root: string;
  close(): void;
  read(
    path: string,
  ): Promise<{ content: string; revision: string; mode?: number }>;
  snapshot(
    path: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ content: string; revision: string; mode?: number } | null>;
  applyChanges(
    changes: Array<{
      path: string;
      content: string | null;
      expectedRevision: string | null;
    }>,
    options?: { signal?: AbortSignal },
  ): Promise<{ status: string; failures: Array<{ message: string }> }>;
  restoreAtomic(
    changes: Array<{
      path: string;
      content: string | null;
      expectedRevision: string | null;
      mode?: number;
    }>,
    options?: { signal?: AbortSignal },
  ): Promise<void>;
}

interface DesktopChannel {
  beta: boolean;
  name: string;
  id: string;
  folder: string;
}

interface DesktopUpdaterState {
  phase: string;
  version?: string;
  error?: string;
  page?: string;
  updated?: string;
}

interface DesktopUpdater {
  state: DesktopUpdaterState;
  start(): Promise<DesktopUpdaterState>;
  check(user?: boolean): Promise<DesktopUpdaterState>;
  download(): Promise<DesktopUpdaterState>;
  install(): Promise<DesktopUpdaterState>;
}

interface DesktopUpdaterOptions {
  version: string;
  home: string;
  folder: string;
  installation?: {
    kind: 'msi' | 'linux';
    target: string;
    executable: string;
    asset: (version: string) => string;
  };
  releases: string;
  launch: (command: string, args: string[]) => void | Promise<void>;
  quit: () => void;
}

async function loadWorkspaceDocuments(root: string): Promise<DesktopDocuments> {
  const url = pathToFileURL(
    join(REPO_ROOT, 'apps/desktop/src/workspace/documents.ts'),
  ).href;
  const mod = (await import(url)) as {
    WorkspaceDocuments: new (dir: string) => DesktopDocuments;
  };
  return new mod.WorkspaceDocuments(root);
}

async function loadDesktopChannels(): Promise<{
  RELEASE: DesktopChannel;
  BETA: DesktopChannel;
  channelOf: (manifest: unknown) => DesktopChannel;
}> {
  const url = pathToFileURL(
    join(REPO_ROOT, 'apps/desktop/src/channel.ts'),
  ).href;
  return (await import(url)) as {
    RELEASE: DesktopChannel;
    BETA: DesktopChannel;
    channelOf: (manifest: unknown) => DesktopChannel;
  };
}

async function loadDesktopUpdater(): Promise<
  new (options: DesktopUpdaterOptions) => DesktopUpdater
> {
  const url = pathToFileURL(
    join(REPO_ROOT, 'apps/desktop/src/updater.ts'),
  ).href;
  const mod = (await import(url)) as {
    Updater: new (options: DesktopUpdaterOptions) => DesktopUpdater;
  };
  return mod.Updater;
}

function resealBundle(text: string, change: (data: unknown) => void): string {
  const lines = text.split('\n');
  const envelope = JSON.parse(lines[1]!) as { data: unknown };
  change(envelope.data);
  lines[1] = JSON.stringify(envelope);
  lines[2] = JSON.stringify({
    type: 'seal',
    algorithm: 'sha256',
    digest: createHash('sha256')
      .update(lines.slice(0, 2).join('\n') + '\n')
      .digest('hex'),
  });
  return lines.join('\n');
}

interface PublishedPack {
  id: string;
  version: string;
  title: string;
  manifest: Buffer;
  digest: string;
  files: Record<string, string>;
}

function buildPack(
  id: string,
  version: string,
  title: string,
  files: Record<string, string>,
): PublishedPack {
  const entries = Object.entries(files)
    .map(([path, content]) => ({
      path,
      sha256: sha(content),
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 'pack@1',
      id,
      version,
      kind: 'workflow',
      title,
      description: title,
      files: entries,
    }),
  );
  return { id, version, title, manifest, digest: sha(manifest), files };
}

function packRecord(pack: PublishedPack) {
  return {
    pack: `${pack.id}@${pack.version}`,
    id: pack.id,
    version: pack.version,
    kind: 'workflow',
    title: pack.title,
    description: pack.title,
    digest: pack.digest,
    local_tools: {
      count: Object.keys(pack.files).filter((p) => p.startsWith('tools/'))
        .length,
      files: Object.entries(pack.files)
        .filter(([p]) => p.startsWith('tools/'))
        .map(([path, content]) => ({
          path,
          sha256: sha(content),
          size: Buffer.byteLength(content),
        })),
      install: `circle-hub local-tools install ${pack.id}@${pack.version} --digest ${pack.digest} --into <目录>`,
    },
  };
}

function slowly(
  parts: Uint8Array[],
  options: { gap?: number; end?: boolean; signal?: AbortSignal } = {},
): Response {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  let timer: NodeJS.Timeout | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let index = 0;
      const push = () => {
        if (options.signal?.aborted) {
          controller.error(options.signal.reason ?? new Error('aborted'));
          return;
        }
        if (index < parts.length) {
          controller.enqueue(parts[index++]!);
          if (options.gap) timer = setTimeout(push, options.gap);
          else push();
          return;
        }
        if (options.end !== false) controller.close();
      };
      options.signal?.addEventListener(
        'abort',
        () => {
          if (timer) clearTimeout(timer);
          controller.error(options.signal?.reason ?? new Error('aborted'));
        },
        { once: true },
      );
      push();
    },
    cancel() {
      if (timer) clearTimeout(timer);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: options.end === false ? {} : { 'content-length': String(total) },
  });
}

function fakeScreen(isTTY = true) {
  const writes: string[] = [];
  return {
    writes,
    out: { isTTY, columns: 80, write: (text: string) => writes.push(text) },
  };
}

function makeInstalledCli(
  t: TestContext,
  options: { withInstallerStub?: boolean } = {},
) {
  const base = scratch(t);
  const releaseRoot = fixture(base, VERSION);
  if (options.withInstallerStub) {
    writeFileSync(
      join(releaseRoot, 'app/install.sh'),
      'mkdir -p "$CIRCLE_TEST_SEEN"\ncp "$CIRCLE_ASSET_DIR"/* "$CIRCLE_TEST_SEEN"/\n' +
        'printf %s "$CIRCLE_ASSET_DIR" > "$CIRCLE_TEST_SEEN/folder"\n' +
        'printf %s "$CIRCLE_VERSION" > "$CIRCLE_TEST_SEEN/version"\n' +
        'printf %s "$CIRCLE_UPDATE_REPORT" > "$CIRCLE_TEST_SEEN/report"\n',
    );
    writeFileSync(
      join(releaseRoot, 'app/install.ps1'),
      "$ErrorActionPreference = 'Stop'\n" +
        'New-Item -ItemType Directory -Force -Path $env:CIRCLE_TEST_SEEN | Out-Null\n' +
        "Copy-Item -Path (Join-Path $env:CIRCLE_ASSET_DIR '*') -Destination $env:CIRCLE_TEST_SEEN\n" +
        "Set-Content -NoNewline -LiteralPath (Join-Path $env:CIRCLE_TEST_SEEN 'folder') -Value $env:CIRCLE_ASSET_DIR\n" +
        "Set-Content -NoNewline -LiteralPath (Join-Path $env:CIRCLE_TEST_SEEN 'version') -Value $env:CIRCLE_VERSION\n" +
        "Set-Content -NoNewline -LiteralPath (Join-Path $env:CIRCLE_TEST_SEEN 'report') -Value $env:CIRCLE_UPDATE_REPORT\n",
    );
    const manifest = JSON.parse(
      readFileSync(join(releaseRoot, 'release.json'), 'utf8'),
    ) as { files: Record<string, unknown> };
    manifest.files = fileInventory(releaseRoot);
    writeFileSync(join(releaseRoot, 'release.json'), JSON.stringify(manifest));
  }
  const prefix = join(base, 'install');
  const bin = join(base, 'bin');
  const staged = stageRelease(releaseRoot, prefix);
  pointToRelease(staged, prefix, bin, 'example/circle');
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  mkdirSync(join(base, 'data'), { recursive: true });
  const data = realpathSync.native(join(base, 'data'));
  writeFileSync(join(data, 'settings.json'), '{"kept":true}\n');
  const realPrefix = realpathSync(prefix);
  const receiptPath = join(realPrefix, 'installation.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
    binDir: string;
    prefix: string;
  };
  return {
    base,
    prefix: realPrefix,
    bin,
    binDir: receipt.binDir,
    launcher: join(
      receipt.binDir,
      process.platform === 'win32' ? 'circle.cmd' : 'circle',
    ),
    home,
    data,
    receiptPath,
    versionRoot: join(realPrefix, 'versions', VERSION),
    env: {
      HOME: home,
      USERPROFILE: home,
      PATH: '',
      CIRCLE_HOME: data,
      CIRCLE_INSTALL_PREFIX: receipt.prefix,
    } as NodeJS.ProcessEnv,
  };
}

function makeWindowsInstalled(t: TestContext) {
  const base = realpathSync(scratch(t, "circle-'win-"));
  const prefix = join(base, 'install');
  const bin = join(prefix, 'bin');
  const home = join(base, 'home');
  const data = join(base, 'data');
  const versionRoot = join(prefix, 'versions', VERSION);
  mkdirSync(join(versionRoot, 'runtime'), { recursive: true });
  mkdirSync(join(prefix, 'versions', '0.9.0'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(data, { recursive: true });
  writeFileSync(join(bin, 'circle.cmd'), '@echo off\r\n');
  writeFileSync(join(versionRoot, 'runtime', 'node.exe'), 'synthetic-node');
  writeFileSync(join(prefix, 'current.ref'), `${VERSION}\n`);
  writeFileSync(
    join(prefix, 'installation.json'),
    JSON.stringify({
      schema: 'circle-install/v1',
      repo: 'example/circle',
      prefix,
      binDir: bin,
    }),
  );
  return {
    base,
    prefix,
    bin,
    home,
    data,
    versionRoot,
    env: {
      HOME: home,
      USERPROFILE: home,
      CIRCLE_HOME: data,
      CIRCLE_INSTALL_PREFIX: prefix,
    } as NodeJS.ProcessEnv,
  };
}

test('S-rewind 文件回滚还原字节、BOM、CRLF、可执行权限与 Git 索引，遇外部改动整批拒绝并支持失败补偿和 /rewind 确认', async (t) => {
  // 1) 桌面端 WorkspaceDocuments + FileRewindJournal：BOM、中文、混合换行、未提交改动、Git 索引、新建文件与权限还原
  const root = scratch(t, 'circle-story-rewind-');
  const docs = await loadWorkspaceDocuments(root);
  cleanup(t, () => docs.close());
  const signal = new AbortController().signal;
  const original = '\uFEFF中文\r\nkeep\nlast';
  writeFileSync(join(root, 'a.txt'), original);
  writeFileSync(join(root, 'b.txt'), 'dirty before\r\n');
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['add', 'a.txt'], { cwd: root });
  const gitIndexBefore = readFileSync(join(root, '.git/index'));
  writeFileSync(join(root, 'a.txt'), original.replace('keep', 'dirty keep'));
  const beforeA = readFileSync(join(root, 'a.txt'));

  const makeJournal = (target: DesktopDocuments) =>
    new FileRewindJournal({
      async read(filePath, sig) {
        const snap = await target.snapshot(relative(target.root, filePath), {
          signal: sig,
        });
        return {
          path: filePath,
          content: snap?.content ?? null,
          revision: snap?.revision ?? null,
          mode: snap?.mode,
        };
      },
      async apply(changes, sig) {
        const res = await target.applyChanges(
          changes.map((c) => ({ ...c, path: relative(target.root, c.path) })),
          { signal: sig },
        );
        if (res.status !== 'applied')
          throw new Error(res.failures.map((f) => f.message).join(';'));
      },
      async restoreAtomic(changes, sig) {
        await target.restoreAtomic(
          changes.map((c) => ({ ...c, path: relative(target.root, c.path) })),
          { signal: sig },
        );
      },
    });

  const journal = makeJournal(docs);
  const tools = buildTools(new Sandbox(root), { fileMutations: journal.files });
  const runTool = (name: string, args: Record<string, unknown>) =>
    tools
      .find((tool) => tool.name === name)!
      .run(args, {
        signal,
        sessionId: 'story-rewind',
      });

  journal.beginTurn('turn-one');
  await runTool('read_file', { file_path: 'a.txt' });
  await runTool('edit_file', {
    file_path: 'a.txt',
    old_string: '中文',
    new_string: '中文 changed',
  });
  await runTool('write_file', { file_path: 'b.txt', content: 'changed\n' });
  journal.endTurn();
  const preview = await journal.preview('turn-one', signal);
  assert.equal(preview.paths.length, 2, '预览应列出本轮改过的两个文件');
  assert.deepEqual(preview.conflicts, [], '没有外部改动时不应报告冲突');
  await journal.restore(preview.id, signal);
  assert.deepEqual(readFileSync(join(root, 'a.txt')), beforeA);
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'dirty before\r\n');
  assert.deepEqual(readFileSync(join(root, '.git/index')), gitIndexBefore);

  // 预览后外部改了其中一个文件，整批回滚必须在写入前拒绝
  journal.beginTurn('turn-conflict');
  await runTool('read_file', { file_path: 'a.txt' });
  await runTool('edit_file', {
    file_path: 'a.txt',
    old_string: '中文',
    new_string: '中文 changed',
  });
  await runTool('read_file', { file_path: 'b.txt' });
  await runTool('write_file', { file_path: 'b.txt', content: 'changed\n' });
  journal.endTurn();
  const conflictPreview = await journal.preview('turn-conflict', signal);
  writeFileSync(join(root, 'b.txt'), 'external');
  await assert.rejects(
    journal.restore(conflictPreview.id, signal),
    /no files restored/,
  );
  assert.match(readFileSync(join(root, 'a.txt'), 'utf8'), /changed/);
  assert.equal(readFileSync(join(root, 'b.txt'), 'utf8'), 'external');

  // 新建文件回滚后应真正删除
  journal.beginTurn('turn-new');
  await runTool('write_file', { file_path: 'new.txt', content: 'created' });
  journal.endTurn();
  const newPreview = await journal.preview('turn-new', signal);
  await journal.restore(newPreview.id, signal);
  assert.equal(existsSync(join(root, 'new.txt')), false);

  // POSIX 可执行脚本被删后回滚，应带回原权限 0o751
  if (process.platform !== 'win32') {
    const scriptPath = join(docs.root, 'script.sh');
    writeFileSync(scriptPath, '#!/bin/sh\n');
    chmodSync(scriptPath, 0o751);
    const beforeScript = await journal.files.read(scriptPath, signal);
    assert.equal(beforeScript.mode, 0o751);
    journal.beginTurn('delete-script');
    await journal.files.apply(
      [
        {
          path: scriptPath,
          content: null,
          expectedRevision: beforeScript.revision,
        },
      ],
      signal,
    );
    journal.endTurn();
    const scriptPreview = await journal.preview('delete-script', signal);
    await journal.restore(scriptPreview.id, signal);
    assert.equal(readFileSync(scriptPath, 'utf8'), '#!/bin/sh\n');
    assert.equal(statSync(scriptPath).mode & 0o777, 0o751);
  }

  // 2) 回滚中途失败的自动补偿、补偿失败点名路径、以及补偿重放删除文件的权限
  const compDir = scratch(t, 'circle-story-comp-');
  const compDocs = await loadWorkspaceDocuments(compDir);
  cleanup(t, () => compDocs.close());
  writeFileSync(join(compDir, 'a.txt'), 'after a');
  writeFileSync(join(compDir, 'b.txt'), 'after b');
  const aSnap = await compDocs.read('a.txt');
  const bSnap = await compDocs.read('b.txt');
  const internalComp = compDocs as unknown as {
    check: (...args: unknown[]) => Promise<unknown>;
  };
  const origCheck = internalComp.check.bind(compDocs);
  internalComp.check = async (...args: unknown[]) => {
    const edit = args[0] as { path: string };
    if (
      edit.path === 'b.txt' &&
      readFileSync(join(compDir, 'a.txt'), 'utf8') === 'before a'
    )
      throw new Error('injected second-file failure');
    return origCheck(...args);
  };
  await assert.rejects(
    compDocs.restoreAtomic([
      { path: 'a.txt', content: 'before a', expectedRevision: aSnap.revision },
      { path: 'b.txt', content: 'before b', expectedRevision: bSnap.revision },
    ]),
    /injected second-file failure; no file contents left restored/,
  );
  assert.equal(readFileSync(join(compDir, 'a.txt'), 'utf8'), 'after a');
  assert.equal(readFileSync(join(compDir, 'b.txt'), 'utf8'), 'after b');

  // 补偿本身也失败时，必须点名未还原路径并留下失败回执字段（补偿重写后会生成新 revision，需重新读取）
  const aSnap2 = await compDocs.read('a.txt');
  const bSnap2 = await compDocs.read('b.txt');
  internalComp.check = async (...args: unknown[]) => {
    const edit = args[0] as { path: string; content: string };
    if (
      edit.path === 'b.txt' &&
      readFileSync(join(compDir, 'a.txt'), 'utf8') === 'before a'
    )
      throw new Error('second-file failure');
    if (edit.path === 'a.txt' && edit.content === 'after a')
      throw new Error('recovery write failure');
    return origCheck(...args);
  };
  await assert.rejects(
    compDocs.restoreAtomic([
      { path: 'a.txt', content: 'before a', expectedRevision: aSnap2.revision },
      { path: 'b.txt', content: 'before b', expectedRevision: bSnap2.revision },
    ]),
    (error: unknown) => {
      assert.match(String(error), /compensation incomplete: a.txt/);
      assert.deepEqual((error as { committedPaths: string[] }).committedPaths, [
        'a.txt',
      ]);
      assert.equal(
        (error as { compensationFailures: string[] }).compensationFailures
          .length,
        1,
      );
      return true;
    },
  );
  assert.equal(readFileSync(join(compDir, 'a.txt'), 'utf8'), 'before a');
  assert.equal(readFileSync(join(compDir, 'b.txt'), 'utf8'), 'after b');

  if (process.platform !== 'win32') {
    const modeDir = scratch(t, 'circle-story-comp-mode-');
    const modeDocs = await loadWorkspaceDocuments(modeDir);
    cleanup(t, () => modeDocs.close());
    writeFileSync(join(modeDir, 'a.sh'), 'executable');
    chmodSync(join(modeDir, 'a.sh'), 0o755);
    writeFileSync(join(modeDir, 'b.txt'), 'after b');
    const shSnap = await modeDocs.read('a.sh');
    const btSnap = await modeDocs.read('b.txt');
    const modeInternal = modeDocs as unknown as {
      check: (...args: unknown[]) => Promise<unknown>;
    };
    const origModeCheck = modeInternal.check.bind(modeDocs);
    modeInternal.check = async (...args: unknown[]) => {
      const edit = args[0] as { path: string };
      if (edit.path === 'b.txt' && !existsSync(join(modeDir, 'a.sh')))
        throw new Error('second-file failure');
      return origModeCheck(...args);
    };
    await assert.rejects(
      modeDocs.restoreAtomic([
        { path: 'a.sh', content: null, expectedRevision: shSnap.revision },
        {
          path: 'b.txt',
          content: 'before b',
          expectedRevision: btSnap.revision,
          mode: btSnap.mode,
        },
      ]),
      /no file contents left restored/,
    );
    assert.equal(readFileSync(join(modeDir, 'a.sh'), 'utf8'), 'executable');
    assert.equal(statSync(join(modeDir, 'a.sh')).mode & 0o777, 0o755);
  }

  // 3) 终端侧跨重启持久化回滚记录、/rewind 确认交互与外部修改冲突拒绝
  const cliWorkspace = scratch(t, 'circle-story-cli-rewind-');
  const cliHome = scratch(t, 'circle-story-cli-home-');
  const notePath = join(cliWorkspace, 'note.txt');
  writeFileSync(notePath, 'before\n');
  const settings = trustFolder(defaultSettings(), cliWorkspace);
  const firstRun = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: cliWorkspace,
      home: cliHome,
      settings,
      model: new ScriptedModel([
        {
          message: {
            id: 'w1',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'tc-note',
                name: 'write_file',
                args: { file_path: 'note.txt', content: 'after\n' },
              },
            ],
          },
        },
        { message: assistantMsg('d1', 'done') },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => firstRun.close());
  firstRun.setMode('auto');
  await firstRun.harness.run('rewrite note');
  const sessionId = firstRun.session.id;
  assert.equal(readFileSync(notePath, 'utf8'), 'after\n');
  const checkStore = new CheckpointStore(cliHome);
  cleanup(t, () => checkStore.close());
  assert.equal(checkStore.rewindLoad(sessionId).length, 1);
  await firstRun.close();

  // 重启后的运行时实例必须能读到持久化回滚记录，并列出同一轮次
  const afterRestart = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace: cliWorkspace,
      home: cliHome,
      settings,
      session: sessionId,
      model: new ScriptedModel([]),
      headless: true,
    }),
  );
  cleanup(t, () => afterRestart.close());
  assert.equal(
    afterRestart.fileRewind!.availableTurns().length,
    1,
    '重启后应仍能列出已持久化的回滚轮次',
  );
  await afterRestart.close();

  // 在真实会话界面中通过 /rewind 列出记录，先按 esc 放弃，再确认还原
  const uiWorkspace = scratch(t, 'circle-story-ui-rewind-');
  const uiNote = join(uiWorkspace, 'note.txt');
  writeFileSync(uiNote, 'before\n');
  const uiSession = await storySession(
    t,
    [
      {
        message: {
          id: 'w1-ui',
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'tc-ui-1',
              name: 'write_file',
              args: { file_path: 'note.txt', content: 'after\n' },
            },
          ],
        },
      },
      { message: assistantMsg('d1-ui', 'done1') },
      {
        message: {
          id: 'w2-ui',
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'tc-ui-2',
              name: 'write_file',
              args: { file_path: 'note.txt', content: 'second-after\n' },
            },
          ],
        },
      },
      { message: assistantMsg('d2-ui', 'done2') },
    ],
    { workspace: uiWorkspace },
  );
  await uiSession.app.submit('/yolo');
  await uiSession.app.submit('rewrite the note');
  assert.equal(readFileSync(uiNote, 'utf8'), 'after\n');
  await uiSession.app.submit('/rewind');
  const list = uiSession.app.state.picker;
  assert.ok(list, '/rewind 应列出可回滚轮次');
  assert.equal(list.title, 'Rewind files');
  list.handle('enter', '');
  await until(() => list.asking);
  assert.match(list.rows(90).join('\n'), /Rewind 1 file: note\.txt\?/);
  list.handle('escape', '');
  assert.equal(
    readFileSync(uiNote, 'utf8'),
    'after\n',
    '按 esc 取消不要改动文件',
  );
  list.handle('enter', '');
  await until(() => list.asking);
  list.handle('enter', '');
  await until(() => list.items.length === 0);
  assert.equal(
    readFileSync(uiNote, 'utf8'),
    'before\n',
    '确认回滚后应恢复原字节',
  );

  // 外部改过文件时，终端回滚必须指出冲突并保留外部修改
  await uiSession.app.submit('rewrite again');
  assert.equal(readFileSync(uiNote, 'utf8'), 'second-after\n');
  const secondTurn = uiSession.runtime.fileRewind!.availableTurns().at(-1)!;
  writeFileSync(uiNote, 'user-edited-outside\n');
  const conflictView = await uiSession.runtime.fileRewind!.preview(
    secondTurn,
    signal,
  );
  assert.ok(conflictView.conflicts.length > 0);
  await assert.rejects(
    uiSession.runtime.fileRewind!.restore(conflictView.id, signal),
    /no files restored/,
  );
  assert.equal(readFileSync(uiNote, 'utf8'), 'user-edited-outside\n');
});

test('S-session-bundle 会话导出导入保留分支、子代理、标签、费用与大输出，不重放工具、不带密钥，损坏或写库失败零残余且计划模式保持只读', async (t) => {
  const root = scratch(t, 'circle-story-bundle-');
  const sourceHome = join(root, 'source');
  const targetHome = join(root, 'target');
  const workspace = join(root, 'ws');
  mkdirSync(workspace, { recursive: true });

  // 1) 分支、摘要、标签、子代理与大段落盘输出导出导入到独立数据目录
  const sourceStore = new CheckpointStore(sourceHome);
  cleanup(t, () => sourceStore.close());
  const session = sourceStore.create(workspace, 'test', 'branch history');
  const first = sourceStore.append(session.id, [
    userMsg('start'),
    assistantMsg('response'),
  ])!;
  const branchA = sourceStore.append(session.id, [
    userMsg('branch-a'),
    assistantMsg('answer-a'),
  ])!;
  sourceStore.setSummary(session.id, first, 'summary A');
  sourceStore.setLabel(session.id, 'branch-a', 'branch A');
  sourceStore.select(session.id, first);
  const branchB = sourceStore.append(session.id, [
    userMsg('branch-b'),
    assistantMsg('answer-b'),
  ])!;
  sourceStore.setSummary(session.id, branchB, 'summary B');
  sourceStore.select(session.id, branchA);

  const bigOutput = '中文 raw output\n'.repeat(12000);
  sourceStore.append(session.id, [
    userMsg('big-in'),
    {
      id: 'big-call',
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'r1', name: 'read_file', args: { file_path: 'large.txt' } },
      ],
    },
    {
      id: 'big-res',
      role: 'tool',
      name: 'read_file',
      tool_call_id: 'r1',
      content: bigOutput,
    },
    assistantMsg('big-done'),
  ]);
  const srcCtx = new ContextManager(sourceStore, join(sourceHome, 'data'), {
    autoCompact: false,
  });
  await srcCtx.prepare(
    session.id,
    new ScriptedModel(),
    '',
    [],
    new AbortController().signal,
  );
  const offloadedPath = sourceStore.contextState(session.id).offloaded[
    'big-res'
  ]!;
  saveCredentials({ api_key: 'source-secret-do-not-copy' }, sourceHome);

  const bundleText = toSessionBundle(sourceStore, session.id);
  const parsed = fromJsonl(bundleText);
  assert.equal(parsed.header.version, 3);
  const targetStore = new CheckpointStore(targetHome);
  cleanup(t, () => targetStore.close());
  const imported = targetStore.importGraph(
    parsed.graph!,
    join(root, 'new-workspace'),
  );
  assert.notEqual(imported.id, session.id);
  assert.deepEqual(targetStore.labels(imported.id), { 'branch-a': 'branch A' });
  const branchBNode = targetStore
    .tree(imported.id)
    .find((node) => node.message?.id === 'answer-b')!;
  targetStore.select(imported.id, branchBNode.id);
  assert.equal(
    targetStore.contextState(imported.id).summary?.text,
    'summary B',
  );
  targetStore.select(imported.id, imported.head!);
  const dstCtx = new ContextManager(targetStore, join(targetHome, 'data'), {
    autoCompact: false,
  });
  await dstCtx.prepare(
    imported.id,
    new ScriptedModel(),
    '',
    [],
    new AbortController().signal,
  );
  assert.equal(
    readFileSync(join(targetHome, 'data', offloadedPath.slice(1)), 'utf8'),
    bigOutput,
  );
  assert.equal(existsSync(join(targetHome, 'credentials.json')), false);

  // 2) 运行时导出导入：保留子代理、摘要与费用，不重放历史 write_file 工具
  const rtSourceHome = join(root, 'rt-source');
  const rtTargetHome = join(root, 'rt-target');
  const usage = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 0 };
  const cost = {
    model: 'test',
    currency: 'USD',
    amount: 0.25,
    tokens: {
      input_miss: 100,
      input_hit: 0,
      input_write: 0,
      input_write_1h: 0,
      output: 10,
    },
    rates: { input: 1, output: 2 },
    provider: 'test',
  };
  const rtSource = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: rtSourceHome,
      settings: defaultSettings(),
      model: new ScriptedModel(),
      headless: true,
    }),
  );
  cleanup(t, () => rtSource.close());
  rtSource.store.append(rtSource.session.id, [
    userMsg('input'),
    {
      id: 'call',
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'write',
          name: 'write_file',
          args: { file_path: 'must-not-write.txt', content: 'bad' },
        },
      ],
      usage,
      cost,
    },
    {
      id: 'result',
      role: 'tool',
      tool_call_id: 'write',
      name: 'write_file',
      content: 'already done',
    },
  ]);
  const child = rtSource.store.create(
    workspace,
    'test',
    'research',
    undefined,
    rtSource.session.id,
  );
  rtSource.store.append(child.id, [{ ...assistantMsg('child'), usage, cost }]);
  rtSource.store.setContextState(rtSource.session.id, {
    ...emptyContextState(),
    subagentSessionIds: [child.id],
    summary: { cutoffMessageId: 'result', text: 'Restored summary' },
    compactionCalls: [{ id: 'summary-call', model: 'test', usage, cost }],
  });
  const beforeStats = rtSource.stats();
  const rtBundle = rtSource.exportSession();
  const nextModel = new ScriptedModel([
    { message: assistantMsg('next', 'continued') },
  ]);
  const rtTarget = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: rtTargetHome,
      settings: defaultSettings(),
      model: nextModel,
      headless: true,
    }),
  );
  cleanup(t, () => rtTarget.close());
  await rtTarget.importSession(rtBundle);
  assert.equal(nextModel.requests.length, 0);
  assert.equal(existsSync(join(workspace, 'must-not-write.txt')), false);
  assert.deepEqual(rtTarget.stats().costs, beforeStats.costs);
  assert.deepEqual(rtTarget.stats().usage, beforeStats.usage);
  assert.equal(rtTarget.store.children(rtTarget.session.id).length, 1);
  await rtTarget.harness.run('continue');
  assert.match(nextModel.requests[0]!.messages[0]!.content, /Restored summary/);
  assert.equal(existsSync(join(workspace, 'must-not-write.txt')), false);

  // 3) 损坏文件、重签非法图与写库中途失败：已有会话不变且零残余
  const guardHome = join(root, 'guard-target');
  const guardStore = new CheckpointStore(guardHome);
  cleanup(t, () => guardStore.close());
  const kept = guardStore.create(workspace, 'kept');
  guardStore.append(kept.id, [userMsg('kept')]);
  const cleanBundle = toSessionBundle(rtSource.store, rtSource.session.id);
  assert.throws(
    () =>
      fromJsonl(
        cleanBundle.replace('"content":"input"', '"content":"tampered"'),
      ),
    /integrity/,
  );
  const graphMutators: Array<(data: unknown) => void> = [
    (data) => {
      (
        data as { sessions: Array<{ session: { head: string } }> }
      ).sessions[0]!.session.head = 'missing';
    },
    (data) => {
      (
        data as {
          sessions: Array<{
            contexts: Array<{ state: { offloaded: Record<string, string> } }>;
          }>;
        }
      ).sessions[0]!.contexts[0]!.state.offloaded.user = '/../../.env';
    },
    (data) => {
      (
        data as {
          sessions: Array<{
            contexts: Array<{ state: { subagentSessionIds: string[] } }>;
          }>;
        }
      ).sessions[0]!.contexts[0]!.state.subagentSessionIds = ['missing'];
    },
    (data) => {
      const s = (data as { sessions: unknown[] }).sessions;
      s.push(s[0]);
    },
  ];
  for (const mutate of graphMutators) {
    assert.throws(() => {
      const resealed = fromJsonl(resealBundle(cleanBundle, mutate));
      guardStore.importGraph(resealed.graph!, workspace);
    });
  }
  const failHome = join(root, 'fail-target');
  const failStore = new CheckpointStore(failHome);
  cleanup(t, () => failStore.close());
  const failKept = failStore.create(workspace, 'kept');
  failStore.append(failKept.id, [userMsg('kept')]);
  const triggerDb = new DatabaseSync(join(failHome, 'circle.sqlite'));
  try {
    triggerDb.exec(
      "CREATE TRIGGER reject_child BEFORE INSERT ON checkpoints WHEN json_extract(NEW.message,'$.id')='child' BEGIN SELECT RAISE(ABORT,'forced import failure'); END;",
    );
  } finally {
    triggerDb.close();
  }
  const rawGraph = rtSource.store.exportGraph(rtSource.session.id);
  validateSessionGraph(rawGraph);
  assert.throws(
    () => failStore.importGraph(rawGraph, workspace),
    /forced import failure/,
  );
  assert.deepEqual(
    failStore.list(undefined, true).map((s) => s.id),
    [failKept.id],
  );
  assert.deepEqual(failStore.messages(failKept.id), [userMsg('kept')]);

  // 4) 计划模式会话导入后开启自动批准仍拒绝写文件，重启后保持计划模式直到手动关闭
  const planSrc = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: join(root, 'plan-src'),
      settings: defaultSettings(),
      model: new ScriptedModel(),
      headless: true,
    }),
  );
  cleanup(t, () => planSrc.close());
  planSrc.setPlanMode(true);
  const planBundle = planSrc.exportSession();
  const planHome = join(root, 'plan-dst');
  const planDst = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: planHome,
      settings: defaultSettings(),
      model: new ScriptedModel([
        {
          message: {
            id: 'attempt',
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'wb',
                name: 'write_file',
                args: { file_path: 'blocked.txt', content: 'bad' },
              },
            ],
          },
        },
        { message: assistantMsg('pdone', 'still planning') },
      ]),
      headless: true,
    }),
  );
  cleanup(t, () => planDst.close());
  await planDst.importSession(planBundle);
  assert.equal(planDst.harness.planMode, true);
  planDst.policy.setYolo(planDst.session.id, true);
  await planDst.harness.run('continue');
  assert.equal(existsSync(join(workspace, 'blocked.txt')), false);
  const planSessionId = planDst.session.id;
  await planDst.close();

  const planReopened = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: planHome,
      settings: defaultSettings(),
      model: new ScriptedModel(),
      session: planSessionId,
      headless: true,
    }),
  );
  cleanup(t, () => planReopened.close());
  assert.equal(planReopened.harness.planMode, true);
  planReopened.setPlanMode(false);
  await planReopened.close();
  const planOff = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      workspace,
      home: planHome,
      settings: defaultSettings(),
      model: new ScriptedModel(),
      session: planSessionId,
      headless: true,
    }),
  );
  cleanup(t, () => planOff.close());
  assert.equal(planOff.harness.planMode, false);
});

test('S-db-upgrade-refusal 旧版或外源数据库与损坏目标拒绝不改原字节且含 Windows 卸载提示，1.29.0 库平滑打开并保留会话', async (t) => {
  const dir = scratch(t, 'circle-story-db-');

  // 1) pre-1.29.0 (user_version = 4, DELETE 日志模式)：零字节改动、无 WAL/SHM、含 Windows 先卸载提示
  const legacyHome = join(dir, 'legacy-v4');
  mkdirSync(legacyHome, { recursive: true });
  const legacyDbPath = join(legacyHome, 'circle.sqlite');
  {
    const db = new DatabaseSync(legacyDbPath);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, head TEXT, created REAL NOT NULL, updated REAL NOT NULL, origin_workspace TEXT, parent_id TEXT, agent_summary TEXT, agent_origin TEXT, title_locked INTEGER NOT NULL DEFAULT 0);
      PRAGMA user_version = 4;
    `);
    db.close();
  }
  const legacyBefore = readFileSync(legacyDbPath);
  assert.throws(
    () => new CheckpointStore(legacyHome),
    /Install Circle 1\.29\.0 and open it once.*On Windows, uninstall this version first before installing 1\.29\.0/s,
  );
  assert.equal(existsSync(`${legacyDbPath}-wal`), false);
  assert.equal(existsSync(`${legacyDbPath}-shm`), false);
  assert.deepEqual(readFileSync(legacyDbPath), legacyBefore);
  {
    const check = new DatabaseSync(legacyDbPath, { readOnly: true });
    try {
      assert.equal(
        String(
          check.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '',
        ).toLowerCase(),
        'delete',
      );
      assert.equal(
        Number(check.prepare('PRAGMA user_version').get()?.user_version),
        4,
      );
    } finally {
      check.close();
    }
  }

  // 2) user_version = 5 但缺少 v1.29.0 列：拒绝并指明缺失列，原字节不变
  const oldV5Home = join(dir, 'v5-missing-cols');
  mkdirSync(oldV5Home, { recursive: true });
  const oldV5Path = join(oldV5Home, 'circle.sqlite');
  {
    const db = new DatabaseSync(oldV5Path);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, head TEXT, created REAL NOT NULL, updated REAL NOT NULL);
      PRAGMA user_version = 5;
    `);
    db.close();
  }
  const oldV5Before = readFileSync(oldV5Path);
  assert.throws(
    () => new CheckpointStore(oldV5Home),
    /earlier version of Circle.*missing columns:.*agent_origin.*1\.29\.0/i,
  );
  assert.deepEqual(readFileSync(oldV5Path), oldV5Before);

  // 3) 真正的 1.29.0 数据库可以正常打开并保留原会话
  const v129Home = join(dir, 'v129');
  mkdirSync(v129Home, { recursive: true });
  const v129Path = join(v129Home, 'circle.sqlite');
  {
    const db = new DatabaseSync(v129Path);
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, workspace TEXT NOT NULL, title TEXT NOT NULL, model TEXT NOT NULL, head TEXT, created REAL NOT NULL, updated REAL NOT NULL, origin_workspace TEXT, parent_id TEXT, agent_summary TEXT, agent_origin TEXT, title_locked INTEGER NOT NULL DEFAULT 0);
      INSERT INTO sessions (id, workspace, title, model, head, created, updated) VALUES ('s1', '/tmp/w', 'kept', 'm', NULL, 1, 1);
      PRAGMA user_version = 5;
    `);
    db.close();
  }
  const v129Store = new CheckpointStore(v129Home);
  cleanup(t, () => v129Store.close());
  assert.equal(v129Store.get('s1')?.title, 'kept');

  // 4) KnowledgeStore 拒绝高版本库与外源 SQLite 文件，原字节和记录不变
  const kHome = join(dir, 'knowledge-newer');
  const kStore = new KnowledgeStore(kHome);
  const kPath = kStore.databasePath;
  const clientId = kStore.clientId;
  kStore.close();
  {
    const db = new DatabaseSync(kPath);
    db.exec('PRAGMA user_version = 5');
    db.close();
  }
  const kBefore = readFileSync(kPath);
  assert.throws(() => new KnowledgeStore(kHome), /newer/);
  assert.deepEqual(readFileSync(kPath), kBefore);
  {
    const check = new DatabaseSync(kPath, { readOnly: true });
    try {
      assert.equal(check.prepare('PRAGMA user_version').get()!.user_version, 5);
      assert.equal(
        check.prepare("SELECT value FROM metadata WHERE key='client_id'").get()!
          .value,
        clientId,
      );
    } finally {
      check.close();
    }
  }
  const foreignHome = join(dir, 'knowledge-foreign');
  mkdirSync(join(foreignHome, 'knowledge'), { recursive: true });
  const foreignPath = join(foreignHome, 'knowledge', 'knowledge.sqlite');
  {
    const db = new DatabaseSync(foreignPath);
    db.exec(
      "CREATE TABLE untouched(value TEXT); INSERT INTO untouched VALUES('synthetic')",
    );
    db.close();
  }
  const foreignBefore = readFileSync(foreignPath);
  assert.throws(() => new KnowledgeStore(foreignHome), /not a Circle/);
  assert.deepEqual(readFileSync(foreignPath), foreignBefore);

  // 5) 损坏或旧格式保存目标如实报不可读，不伪装为空；对话照常可用，/goal clear 后移除
  for (const broken of [
    '',
    'null',
    '[]',
    '{}',
    '{"id":"g1","objective":"x","status":"?"}',
  ]) {
    assert.throws(
      () => readGoal(broken),
      (error: unknown) => error instanceof UnreadableGoalError,
    );
  }
  const goalHome = join(dir, 'goal-home');
  const goalWs = join(dir, 'goal-ws');
  mkdirSync(goalWs, { recursive: true });
  const gFirst = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: goalHome,
      workspace: goalWs,
      settings: defaultSettings(),
      model: new ScriptedModel([]),
      headless: true,
    }),
  );
  gFirst.sessionAutomation('goal', 'ship it');
  const goalSessionId = gFirst.session.id;
  await gFirst.close();
  {
    const db = new DatabaseSync(join(goalHome, 'circle.sqlite'));
    try {
      db.prepare('UPDATE session_goals SET goal=? WHERE session_id=?').run(
        '{"objective":',
        goalSessionId,
      );
    } finally {
      db.close();
    }
  }
  const gReopened = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: goalHome,
      workspace: goalWs,
      settings: defaultSettings(),
      model: new ScriptedModel([{ message: assistantMsg('ok', 'hello') }]),
      session: goalSessionId,
      headless: true,
    }),
  );
  cleanup(t, () => gReopened.close());
  assert.throws(
    () => gReopened.sessionAutomation('goal', ''),
    /Could not read saved session goal/i,
  );
  assert.equal((await gReopened.harness.run('hi')).answer, 'hello');
  gReopened.sessionAutomation('goal', 'clear');
  assert.equal(gReopened.store.goal(goalSessionId), undefined);
});

test('S-upgrade-rollback CLI 与桌面端升级在摘要不符、穿越路径、错版本、启动失败或取消下载时保留旧版与数据原字节，隔离 beta 通道并管好 shell 启动文件', async (t) => {
  // 1) CLI 安装布局升级保留 settings/credentials/circle.sqlite 原字节，损坏或不完整发布包不切换 current.ref
  const base = scratch(t, 'circle-story-cli-up-');
  const prefix = join(base, 'install');
  const bin = join(base, 'bin');
  const dataDir = join(base, 'data');
  mkdirSync(dataDir, { recursive: true });
  const preserved = ['settings.json', 'credentials.json', 'circle.sqlite'].map(
    (name) => {
      const path = join(dataDir, name);
      writeFileSync(path, `unchanged-${name}`);
      return { path, bytes: readFileSync(path) };
    },
  );
  pointToRelease(stageRelease(fixture(base, '0.1.0'), prefix), prefix, bin);
  pointToRelease(stageRelease(fixture(base, '0.2.0'), prefix), prefix, bin);
  assert.equal(activeVersion(prefix), '0.2.0');
  assert.ok(existsSync(join(prefix, 'versions', '0.1.0')));
  for (const row of preserved)
    assert.deepEqual(readFileSync(row.path), row.bytes);
  validateRelease(join(prefix, 'versions', '0.2.0'));

  const corrupt = fixture(base, '0.3.0');
  writeFileSync(join(corrupt, 'app/dist/cli.js'), 'corrupt');
  assert.throws(() => stageRelease(corrupt, prefix), /verification failed/);
  assert.equal(activeVersion(prefix), '0.2.0');

  const incomplete = fixture(base, '0.4.0');
  const incManifest = JSON.parse(
    readFileSync(join(incomplete, 'release.json'), 'utf8'),
  ) as { files: Record<string, unknown> };
  delete incManifest.files['app/dist/cli.js'];
  writeFileSync(join(incomplete, 'release.json'), JSON.stringify(incManifest));
  assert.throws(() => stageRelease(incomplete, prefix), /file list/);
  assert.equal(activeVersion(prefix), '0.2.0');

  // 非安装器管理的实例要求升级时，如实返回 unmanaged，不偷偷替换二进制
  const prevPrefix = process.env.CIRCLE_INSTALL_PREFIX;
  delete process.env.CIRCLE_INSTALL_PREFIX;
  try {
    const unmanaged = await runCircleTerminalUpgrade({
      currentVersion: '1.18.1',
      requiredVersion: '1.19.0',
      sourceName: 'http://127.0.0.1:7420',
    });
    assert.equal(unmanaged.status, 'unmanaged');
    assert.equal(unmanaged.restartRequired, true);
    assert.match(unmanaged.message, /1\.18\.1/);
    assert.match(unmanaged.message, /1\.19\.0/);
  } finally {
    if (prevPrefix !== undefined)
      process.env.CIRCLE_INSTALL_PREFIX = prevPrefix;
  }

  // 2) circle update 下载发布包与摘要并交给安装器；SIGINT 取消时不启动安装器、不留临时目录
  const inst = makeInstalledCli(t, { withInstallerStub: true });
  const seenDir = join(inst.base, 'seen');
  const ownTmp = join(scratch(t), 'tmp');
  mkdirSync(ownTmp, { recursive: true });
  const envBackup = {
    prefix: process.env.CIRCLE_INSTALL_PREFIX,
    seen: process.env.CIRCLE_TEST_SEEN,
    TMPDIR: process.env.TMPDIR,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
  };
  process.env.CIRCLE_INSTALL_PREFIX = inst.prefix;
  process.env.CIRCLE_TEST_SEEN = seenDir;
  process.env.TMPDIR = ownTmp;
  process.env.TEMP = ownTmp;
  process.env.TMP = ownTmp;
  cleanup(t, () => {
    for (const [key, val] of Object.entries({
      CIRCLE_INSTALL_PREFIX: envBackup.prefix,
      CIRCLE_TEST_SEEN: envBackup.seen,
      TMPDIR: envBackup.TMPDIR,
      TEMP: envBackup.TEMP,
      TMP: envBackup.TMP,
    })) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  });
  const asset = assetName('99.0.0');
  const archive = new Uint8Array(120_000).fill(3);
  const shown = fakeScreen();
  const upCode = await updateInstalled(
    ['99.0.0'],
    async (url) => {
      const address = String(url);
      if (address.includes('/releases?'))
        return new Response(
          JSON.stringify([{ tag_name: 'v99.0.0' }, { tag_name: 'v1.0.0' }]),
          { headers: { 'content-type': 'application/json' } },
        );
      return address.endsWith('.sha256')
        ? new Response(`${'a'.repeat(64)}  ${asset}\n`)
        : slowly([archive.subarray(0, 60_000), archive.subarray(60_000)], {
            gap: 20,
          });
    },
    { root: inst.versionRoot, out: shown.out },
  );
  assert.equal(upCode, 0);
  assert.deepEqual(readFileSync(join(seenDir, asset)), Buffer.from(archive));
  assert.equal(readFileSync(join(seenDir, 'version'), 'utf8'), '99.0.0');
  assert.equal(
    readdirSync(ownTmp).filter((n) => n.startsWith('circle-update-')).length,
    0,
  );
  assert.deepEqual(
    await versionsSince(
      'example/circle',
      '1.8.0',
      '1.9.1',
      async () =>
        new Response(
          JSON.stringify([{ tag_name: 'v1.9.1' }, { tag_name: 'v1.9.0' }]),
        ),
    ),
    ['1.9.0', '1.9.1'],
  );

  // 取消下载（模拟 Ctrl+C SIGINT）：不启动安装器、不留临时目录、恢复原监听器
  const cancelInst = makeInstalledCli(t, { withInstallerStub: true });
  const cancelSeen = join(cancelInst.base, 'seen-cancel');
  process.env.CIRCLE_INSTALL_PREFIX = cancelInst.prefix;
  process.env.CIRCLE_TEST_SEEN = cancelSeen;
  const origListeners = process.listeners('SIGINT');
  const cancelRun = updateInstalled(
    ['99.0.0'],
    async (_url, init) => {
      const added = process
        .listeners('SIGINT')
        .filter((fn) => !origListeners.includes(fn));
      assert.equal(added.length, 1);
      setTimeout(() => added[0]!('SIGINT'), 30);
      return slowly([new Uint8Array(10)], {
        end: false,
        signal: init?.signal ?? undefined,
      });
    },
    { root: cancelInst.versionRoot, out: { write: () => true } },
  );
  await assert.rejects(cancelRun, /update cancelled/);
  assert.deepEqual(process.listeners('SIGINT'), origListeners);
  assert.equal(existsSync(cancelSeen), false);
  assert.equal(
    readdirSync(ownTmp).filter((n) => n.startsWith('circle-update-')).length,
    0,
  );

  // 3) shell 启动文件：仅写已安装的 bash/zsh；无 zsh 时仅删未改动的 # circle path 块
  assert.deepEqual(
    shellStartupFile({
      home: '/home/me',
      env: { SHELL: '/no/such/zsh', BASH: '/bin/bash' },
      exists: (p) => p === '/bin/bash',
    }),
    { file: '/home/me/.bashrc', family: 'bash' },
  );
  assert.equal(
    shellStartupFile({
      home: '/home/me',
      env: { SHELL: '/bin/fish' },
      exists: (p) => p === '/bin/fish',
      loginShell: '/usr/bin/fish',
    }),
    undefined,
  );
  assert.equal(
    withoutStrayZshrc(
      '# circle path\nexport PATH="$HOME/bin:$PATH" # edited\n',
    ),
    undefined,
  );
  assert.equal(
    zshIsInstalled(shellProbe((p) => p === '/fixture/bin/zsh', '/fixture')),
    true,
  );
  if (process.platform !== 'win32') {
    const shBase = scratch(t, 'circle-story-shellrc-');
    const shHome = join(shBase, 'home');
    mkdirSync(shHome, { recursive: true });
    const zshrc = join(shHome, '.zshrc');
    const block = '# circle path\nexport PATH="/usr/local/bin:$PATH"\n';
    const absentRoot = join(shBase, 'no-zsh');
    mkdirSync(join(absentRoot, 'bin'), { recursive: true });
    writeFileSync(join(absentRoot, 'bin', 'bash'), '');
    const presentRoot = join(shBase, 'with-zsh');
    mkdirSync(join(presentRoot, 'bin'), { recursive: true });
    writeFileSync(join(presentRoot, 'bin', 'bash'), '');
    writeFileSync(join(presentRoot, 'bin', 'zsh'), '');
    const runMgr = (shellRootDir: string) =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', 'src/install_manager.ts', fixture(shBase, '1.0.0')],
        {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            ...process.env,
            HOME: shHome,
            USERPROFILE: shHome,
            CIRCLE_PREFIX: join(shBase, 'install'),
            CIRCLE_BIN_DIR: join(shBase, 'bin'),
            CIRCLE_SHELL_ROOT: shellRootDir,
            SHELL: '/bin/bash',
            PATH: '',
          },
        },
      );
    writeFileSync(zshrc, block);
    const emptied = runMgr(absentRoot);
    assert.equal(emptied.status, 0, emptied.stderr + emptied.stdout);
    assert.equal(existsSync(zshrc), false);
    assert.match(emptied.stdout, /removed .*zshrc/);
    writeFileSync(
      zshrc,
      'export EDITOR=vi\n\n# circle path\nexport PATH="/usr/local/bin:$PATH"\n',
    );
    const trimmed = runMgr(absentRoot);
    assert.equal(trimmed.status, 0, trimmed.stderr + trimmed.stdout);
    assert.equal(readFileSync(zshrc, 'utf8'), 'export EDITOR=vi\n');
    writeFileSync(zshrc, block);
    const kept = runMgr(presentRoot);
    assert.equal(kept.status, 0, kept.stderr + kept.stdout);
    assert.equal(readFileSync(zshrc, 'utf8'), block);
  }

  // 4) 桌面端 channel 隔离 + Updater（回环 HTTP 发布源）：摘要不符、安装未完成提示、启动失败不退出、Linux 穿越路径与错版本拒绝
  const { RELEASE, BETA, channelOf } = await loadDesktopChannels();
  assert.notEqual(RELEASE.id, BETA.id);
  assert.notEqual(RELEASE.name, BETA.name);
  assert.notEqual(RELEASE.folder, BETA.folder);
  assert.equal(channelOf({ name: 'circle', channel: 'beta' }), BETA);
  assert.equal(channelOf({ name: 'circle' }), RELEASE);

  const Updater = await loadDesktopUpdater();
  const serveRelease = async (
    version: string,
    assets: Record<string, Buffer | string>,
  ): Promise<string> => {
    const server = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/releases/latest') {
        res.writeHead(302, {
          location: `/releases/tag/v${version}`,
        });
        res.end();
        return;
      }
      if (path === `/releases/tag/v${version}`) {
        res.writeHead(200).end();
        return;
      }
      const prefix = `/releases/download/v${version}/`;
      if (path.startsWith(prefix)) {
        const body = assets[path.slice(prefix.length)];
        if (body !== undefined) {
          res.writeHead(200).end(body);
          return;
        }
      }
      res.writeHead(404).end();
    });
    cleanupServer(t, server);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const addr = server.address();
    assert(addr && typeof addr !== 'string');
    return `http://127.0.0.1:${addr.port}/releases`;
  };

  const deskRoot = scratch(t, 'circle-story-desktop-up-');
  const msiAsset = 'Circle-1.1.0-x64.msi';
  const badSumUrl = await serveRelease('1.1.0', {
    [msiAsset]: 'installer-bytes',
    [`${msiAsset}.sha256`]: `${'0'.repeat(64)}  ${msiAsset}\n`,
  });
  const badSumUpdater = new Updater({
    version: '1.0.0',
    home: join(deskRoot, 'h1'),
    folder: join(deskRoot, 'u1'),
    installation: {
      kind: 'msi',
      target: join(deskRoot, 'Program'),
      executable: join(deskRoot, 'Program', 'Circle.exe'),
      asset: (next) => `Circle-${next}-x64.msi`,
    },
    releases: badSumUrl,
    launch: () => assert.fail('摘要不符不应启动安装器'),
    quit: () => assert.fail('摘要不符不应退出'),
  });
  await badSumUpdater.check();
  const badSumRes = await badSumUpdater.download();
  assert.equal(badSumRes.phase, 'failed');
  assert.match(badSumRes.error ?? '', /does not match its checksum/);
  assert.equal(existsSync(join(deskRoot, 'u1')), false);

  // 安装失败日志在下次启动如实报告，且不能自更新的副本给出下载页链接
  const manualUrl = await serveRelease('2.0.0', {});
  mkdirSync(join(deskRoot, 'u2'), { recursive: true });
  writeFileSync(
    join(deskRoot, 'u2', 'pending.json'),
    JSON.stringify({ version: '2.0.0', from: '1.0.0' }),
  );
  writeFileSync(
    join(deskRoot, 'u2', 'install.log'),
    'Mon installing\nMon failed: msiexec exited with 1602\n',
  );
  const manualUpdater = new Updater({
    version: '1.0.0',
    home: join(deskRoot, 'h2'),
    folder: join(deskRoot, 'u2'),
    releases: manualUrl,
    launch: () => assert.fail('不应启动'),
    quit: () => assert.fail('不应退出'),
  });
  const prevFailed = await manualUpdater.start();
  assert.equal(prevFailed.phase, 'failed');
  assert.equal(
    prevFailed.error,
    'Circle 2.0.0 was not installed: msiexec exited with 1602',
  );
  const manualCheck = await manualUpdater.check();
  assert.equal(manualCheck.phase, 'available');
  assert.equal(manualCheck.page, `${manualUrl}/tag/v2.0.0`);

  // 安装程序启动失败：应用继续运行，不写 pending.json
  const u3 = join(deskRoot, 'u3');
  mkdirSync(join(u3, '1.1.0'), { recursive: true });
  writeFileSync(join(u3, '1.1.0', msiAsset), 'installer-bytes');
  writeFileSync(
    join(u3, 'ready.json'),
    JSON.stringify({ version: '1.1.0', staged: join(u3, '1.1.0', msiAsset) }),
  );
  let quitCalls = 0;
  const launchFailUpdater = new Updater({
    version: '1.0.0',
    home: join(deskRoot, 'h3'),
    folder: u3,
    installation: {
      kind: 'msi',
      target: join(deskRoot, 'Program'),
      executable: join(deskRoot, 'Program', 'Circle.exe'),
      asset: (next) => `Circle-${next}-x64.msi`,
    },
    releases: manualUrl,
    launch: async () => {
      throw new Error('no PowerShell');
    },
    quit: () => {
      quitCalls++;
    },
  });
  assert.equal((await launchFailUpdater.start()).phase, 'ready');
  const launchFailRes = await launchFailUpdater.install();
  assert.equal(launchFailRes.phase, 'failed');
  assert.equal(
    launchFailRes.error,
    'the installer did not start: no PowerShell',
  );
  assert.equal(quitCalls, 0);
  assert.equal(existsSync(join(u3, 'pending.json')), false);

  // Linux 压缩包含 ../evil 穿越路径或内部版本号不符时拒绝安装
  const evilTar = join(deskRoot, 'evil.tar.gz');
  const wrongTar = join(deskRoot, 'wrong.tar.gz');
  execFileSync('python3', [
    '-c',
    `import tarfile, io
with tarfile.open(${JSON.stringify(evilTar)}, 'w:gz') as tar:
    info = tarfile.TarInfo('../evil')
    info.size = 1
    tar.addfile(info, io.BytesIO(b'x'))
with tarfile.open(${JSON.stringify(wrongTar)}, 'w:gz') as tar:
    for name, body in [('Circle-linux-x64/Circle', b'bin'), ('Circle-linux-x64/CIRCLE_VERSION', b'9.9.9\\n')]:
        info = tarfile.TarInfo(name)
        info.size = len(body)
        tar.addfile(info, io.BytesIO(body))`,
  ]);
  const linuxAsset = 'circle-desktop-1.1.0-linux-x64.tar.gz';
  const evilBytes = readFileSync(evilTar);
  const wrongBytes = readFileSync(wrongTar);
  const linuxTarget = join(deskRoot, 'Circle-linux-x64');
  mkdirSync(linuxTarget, { recursive: true });
  const evilUpdater = new Updater({
    version: '1.0.0',
    home: join(deskRoot, 'h4'),
    folder: join(deskRoot, 'u4'),
    installation: {
      kind: 'linux',
      target: linuxTarget,
      executable: join(linuxTarget, 'Circle'),
      asset: (next) => `circle-desktop-${next}-linux-x64.tar.gz`,
    },
    releases: await serveRelease('1.1.0', {
      [linuxAsset]: evilBytes,
      [`${linuxAsset}.sha256`]: `${sha(evilBytes)}  ${linuxAsset}\n`,
    }),
    launch: () => assert.fail('不应安装'),
    quit: () => assert.fail('不应退出'),
  });
  await evilUpdater.check();
  assert.match(
    (await evilUpdater.download()).error ?? '',
    /leaves the archive/,
  );

  const wrongUpdater = new Updater({
    version: '1.0.0',
    home: join(deskRoot, 'h5'),
    folder: join(deskRoot, 'u5'),
    installation: {
      kind: 'linux',
      target: linuxTarget,
      executable: join(linuxTarget, 'Circle'),
      asset: (next) => `circle-desktop-${next}-linux-x64.tar.gz`,
    },
    releases: await serveRelease('1.1.0', {
      [linuxAsset]: wrongBytes,
      [`${linuxAsset}.sha256`]: `${sha(wrongBytes)}  ${linuxAsset}\n`,
    }),
    launch: () => assert.fail('不应安装'),
    quit: () => assert.fail('不应退出'),
  });
  await wrongUpdater.check();
  const wrongRes = await wrongUpdater.download();
  assert.equal(wrongRes.phase, 'failed');
  assert.match(wrongRes.error ?? '', /does not hold Circle 1\.1\.0/);
});

test('S-pack-hub-bot-sync 技能包升级保留备份并拒绝篡改与穿越，兼容仅包同步 Hub 与精简列表，Hub 恢复后 _hub 重置机器人配置版本', async (t) => {
  const root = realpathSync.native(scratch(t, 'circle-story-pack-'));
  const skillsRoot = join(root, 'skills');
  mkdirSync(skillsRoot, { recursive: true });

  // 1) 回环包服务：错摘要、篡改字节、穿越路径全部拒绝；升级需 replace 且备份旧树；超限/中途 500/切换失败均保旧版
  const v1 = buildPack('demo-tools', '1.0.0', 'Demo V1', {
    'SKILL.md': '---\nname: demo-tools\ndescription: Demo v1\n---\nV1\n',
    'tools/main.mjs': 'console.log("stable-v1");\n',
    'tools/aux.mjs': 'console.log("aux-v1");\n',
  });
  const v2 = buildPack('demo-tools', '2.0.0', 'Demo V2', {
    'SKILL.md': '---\nname: demo-tools\ndescription: Demo v2\n---\nV2\n',
    'tools/main.mjs': 'console.log("stable-v2");\n',
    'tools/aux.mjs': 'console.log("aux-v2");\n',
  });
  const evilManifest = Buffer.from(
    JSON.stringify({
      schema: 'pack@1',
      id: 'evil',
      version: '1.0.0',
      kind: 'workflow',
      title: 'evil',
      description: 'evil',
      files: [{ path: '../outside.ts', sha256: sha('x'), size: 1 }],
    }),
  );
  let failMode: 'none' | 'tamper' | 'mid-500' = 'none';
  const packServer = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${HUB_TOKEN}`) {
      res.writeHead(401).end();
      return;
    }
    const url = req.url ?? '';
    const prefix = '/local-tools/';
    if (!url.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    const rest = url.slice(prefix.length);
    if (rest === 'evil@1.0.0') {
      res.writeHead(200).end(evilManifest);
      return;
    }
    for (const pack of [v1, v2]) {
      const ref = `${pack.id}@${pack.version}`;
      if (rest === ref) {
        res.writeHead(200).end(pack.manifest);
        return;
      }
      if (rest.startsWith(`${ref}/`)) {
        const filePath = rest.slice(ref.length + 1);
        if (failMode === 'mid-500' && filePath === 'tools/aux.mjs') {
          res
            .writeHead(500, { 'Content-Type': 'text/plain' })
            .end('publish interrupted');
          return;
        }
        const content = pack.files[filePath];
        if (content === undefined) {
          res.writeHead(404).end();
          return;
        }
        res
          .writeHead(200)
          .end(
            failMode === 'tamper' && filePath === 'tools/main.mjs'
              ? 'x'
              : content,
          );
        return;
      }
    }
    res.writeHead(404).end();
  });
  cleanupServer(t, packServer);
  await new Promise<void>((ok) => packServer.listen(0, '127.0.0.1', ok));
  const packAddr = packServer.address();
  assert(packAddr && typeof packAddr !== 'string');
  const packUrl = `http://127.0.0.1:${packAddr.port}/mcp`;

  await assert.rejects(
    installPack({
      url: packUrl,
      token: HUB_TOKEN,
      ref: 'demo-tools@1.0.0',
      digest: 'f'.repeat(64),
      root: skillsRoot,
    }),
    (err: unknown) =>
      err instanceof LocalSkillsError && err.message.includes('mismatch'),
  );
  failMode = 'tamper';
  await assert.rejects(
    installPack({
      url: packUrl,
      token: HUB_TOKEN,
      ref: 'demo-tools@1.0.0',
      root: skillsRoot,
    }),
    (err: unknown) =>
      err instanceof LocalSkillsError && err.message.includes('mismatch'),
  );
  failMode = 'none';
  await assert.rejects(
    installPack({
      url: packUrl,
      token: HUB_TOKEN,
      ref: 'evil@1.0.0',
      root: skillsRoot,
    }),
    (err: unknown) =>
      err instanceof LocalSkillsError && err.message.includes('Unsafe path'),
  );
  assert.equal(existsSync(join(skillsRoot, 'demo-tools')), false);
  assert.equal(existsSync(join(root, 'outside.ts')), false);

  await installPack({
    url: packUrl,
    token: HUB_TOKEN,
    ref: 'demo-tools@1.0.0',
    digest: v1.digest,
    root: skillsRoot,
  });
  await assert.rejects(
    installPack({
      url: packUrl,
      token: HUB_TOKEN,
      ref: 'demo-tools@2.0.0',
      root: skillsRoot,
    }),
    (err: unknown) =>
      err instanceof LocalSkillsError &&
      err.message.includes('Already installed'),
  );
  failMode = 'mid-500';
  await assert.rejects(
    installPack({
      url: packUrl,
      token: HUB_TOKEN,
      ref: 'demo-tools@2.0.0',
      digest: v2.digest,
      root: skillsRoot,
      replace: true,
    }),
    /publish interrupted/,
  );
  failMode = 'none';
  await assert.rejects(
    placePack(
      join(skillsRoot, '.missing-staging-dir'),
      join(skillsRoot, 'demo-tools'),
      v2.digest,
      skillsRoot,
      true,
    ),
  );
  assert.match(
    readFileSync(join(skillsRoot, 'demo-tools', 'tools', 'main.mjs'), 'utf8'),
    /stable-v1/,
  );
  await installPack({
    url: packUrl,
    token: HUB_TOKEN,
    ref: 'demo-tools@2.0.0',
    digest: v2.digest,
    root: skillsRoot,
    replace: true,
  });
  assert.equal(
    (await verifyInstalled(join(skillsRoot, 'demo-tools'), v2.digest)).version,
    '2.0.0',
  );
  assert.equal(
    (
      await verifyInstalled(
        join(root, '.local-skills-backup', 'demo-tools@1.0.0'),
        v1.digest,
      )
    ).version,
    '1.0.0',
  );

  // 同名本地技能优先，禁止静默覆盖
  const personalRoot = scratch(t, 'circle-story-personal-pack-');
  const pHome = join(personalRoot, 'home');
  const pDir = join(personalRoot, 'selected');
  mkdirSync(pDir, { recursive: true });
  const existingSkill = join(pHome, 'skills', 'synthetic-pack');
  mkdirSync(existingSkill, { recursive: true });
  writeFileSync(
    join(existingSkill, 'SKILL.md'),
    '---\nname: synthetic-pack\n---\nExisting skill',
  );
  const pFiles = {
    'SKILL.md':
      '---\nname: synthetic-pack\ndescription: Synthetic\n---\nFrom pack\n',
    'skill.json': '{}',
  };
  const pManifest = {
    schema: 'pack@1' as const,
    id: 'synthetic-pack',
    version: '1.0.0',
    kind: 'skill' as const,
    title: 'Synthetic pack',
    description: 'Synthetic',
    files: Object.entries(pFiles)
      .map(([path, content]) => ({
        path,
        sha256: knowledgeSha256(content),
        size: Buffer.byteLength(content),
      }))
      .sort((a, b) => (a.path < b.path ? -1 : 1)),
  };
  for (const [name, content] of Object.entries(pFiles))
    writeFileSync(join(pDir, name), content);
  writeFileSync(join(pDir, 'pack.json'), JSON.stringify(pManifest));
  const pService = new KnowledgeService(pHome);
  const pPending = pService.withStore((s) =>
    pService.prepare({
      expected_head: s.head,
      objects: [
        {
          schema: 'personal-sync-object@1',
          kind: 'pack_manifest',
          body: { item_id: randomUUID(), parents: [], manifest: pManifest },
        },
      ],
    }),
  );
  const pSnapshot = pPending.commit(new AbortController().signal);
  const pObject = pPending.preview.objects[0]!.id;
  await assert.rejects(
    installPersonalPack({
      home: pHome,
      snapshot: pSnapshot,
      object: pObject,
      directory: pDir,
      workspace: personalRoot,
      userHome: join(personalRoot, 'user'),
      approve: async () => 'approve',
      signal: new AbortController().signal,
    }),
    /already exists/,
  );
  assert.match(
    readFileSync(join(existingSkill, 'SKILL.md'), 'utf8'),
    /Existing skill/,
  );
  assert.equal(installedPersonalPacks(pHome).length, 0);
  assert.equal(
    discoverSkills(personalRoot, pHome, personalRoot, false)[0]!.source_label,
    'Circle',
  );

  // 2) 精简默认 list_packs Hub：多页游标都带 detail: true，通知变更后静默升级并退役旧 hook
  const p1 = buildPack('detail-p1', '1.0.0', 'Detail Page 1', {
    'SKILL.md': '---\nname: detail-p1\ndescription: Detail p1\n---\nP1\n',
    'tools/p1.mjs': 'console.log("p1-detail");\n',
  });
  const p2 = buildPack('detail-p2', '1.0.0', 'Detail Page 2', {
    'SKILL.md': '---\nname: detail-p2\ndescription: Detail p2\n---\nP2\n',
    'tools/p2.mjs': 'console.log("p2-detail");\n',
  });
  const seenListArgs: Array<Record<string, unknown>> = [];
  const compactRow = (p: PublishedPack) => ({
    pack: `${p.id}@${p.version}`,
    id: p.id,
    version: p.version,
    kind: 'workflow',
    title: p.title,
    description: p.title,
    digest: p.digest,
    has_local_tools: true,
  });
  const stub = await mcpStub(t, {
    listChanged: true,
    tools: [
      {
        name: 'list_packs',
        description: 'List packs',
        inputSchema: {
          type: 'object',
          properties: {
            cursor: { type: 'string' },
            detail: { type: 'boolean' },
          },
        },
        annotations: { readOnlyHint: true },
      },
    ],
    call: (req) => {
      const args = (req.message?.params?.arguments ?? {}) as Record<
        string,
        unknown
      >;
      seenListArgs.push(args);
      const wantDetail = args.detail === true;
      if (!args.cursor) {
        return {
          content: [],
          structuredContent: {
            state: 'complete',
            trace_id: 'tr-1',
            value: {
              call_result: 'ok',
              errors: [],
              packs: [wantDetail ? packRecord(p1) : compactRow(p1)],
              index: [],
            },
            page: {
              next_cursor: 'cur-2',
              has_more: true,
              snapshot: 'snap-detail',
            },
          },
        };
      }
      return {
        content: [],
        structuredContent: {
          state: 'complete',
          trace_id: 'tr-2',
          value: {
            call_result: 'ok',
            errors: [],
            packs: [wantDetail ? packRecord(p2) : compactRow(p2)],
            index: [],
          },
          page: {
            next_cursor: null,
            has_more: false,
            snapshot: 'snap-detail',
          },
        },
      };
    },
  });
  const upstreamUrl = new URL(stub.url);
  let currentHubPack = buildPack('pack-events', '1.0.0', 'Event pack 1', {
    'SKILL.md': [
      '---',
      'name: pack-events',
      'description: Event pack 1',
      'hooks:',
      '  PreToolUse:',
      '    - hooks:',
      '        - type: command',
      `          command: ${JSON.stringify(process.execPath)}`,
      '          args: ["${CIRCLE_SKILL_DIR}/tools/retired.mjs"]',
      '          name: retired',
      '          once: true',
      '          onFailure: block',
      '---',
      'Version 1',
      '',
    ].join('\n'),
    'tools/retired.mjs': `import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(join(root, 'heard'))},'retired\\n');`,
  });
  const hubProxy = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname.startsWith('/.well-known/')) {
      res.writeHead(404).end();
      return;
    }
    if (reqUrl.pathname.startsWith('/local-tools/')) {
      const rest = reqUrl.pathname.slice('/local-tools/'.length);
      const slash = rest.indexOf('/');
      const ref = slash >= 0 ? rest.slice(0, slash) : rest;
      const map = new Map([
        [`${p1.id}@${p1.version}`, p1],
        [`${p2.id}@${p2.version}`, p2],
        [`${currentHubPack.id}@${currentHubPack.version}`, currentHubPack],
      ]);
      const chosen = map.get(ref);
      if (!chosen) {
        res.writeHead(404).end();
        return;
      }
      if (slash < 0) {
        res.writeHead(200).end(chosen.manifest);
        return;
      }
      const fp = rest.slice(slash + 1);
      const body = chosen.files[fp];
      if (body === undefined) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200).end(body);
      return;
    }
    const proxy = httpRequest(
      {
        hostname: upstreamUrl.hostname,
        port: upstreamUrl.port,
        path: reqUrl.pathname + reqUrl.search,
        method: req.method,
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    proxy.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(proxy);
  });
  cleanupServer(t, hubProxy);
  await new Promise<void>((ok) => hubProxy.listen(0, '127.0.0.1', ok));
  const hubAddr = hubProxy.address();
  assert(hubAddr && typeof hubAddr !== 'string');
  const hubOrigin = `http://127.0.0.1:${hubAddr.port}`;
  const syncHome = join(root, 'sync-home');
  const syncWs = join(root, 'sync-ws');
  const syncUserHome = join(root, 'sync-user');
  const syncSkills = join(syncUserHome, '.agents', 'skills');
  for (const d of [syncHome, syncWs, syncUserHome, syncSkills])
    mkdirSync(d, { recursive: true });
  saveSecret(syncHome, 'HUB_TOKEN', HUB_TOKEN);
  const syncSettings = defaultSettings();
  syncSettings.mcpServers = {
    hub: {
      type: 'http',
      url: `${hubOrigin}/mcp`,
      headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
    },
  };
  const syncRuntime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: syncHome,
      workspace: syncWs,
      userHome: syncUserHome,
      settings: syncSettings,
      model: new ScriptedModel([]),
    }),
  );
  cleanup(t, () => syncRuntime.close());
  await syncRuntime.initialize();
  await until(
    () =>
      existsSync(join(syncSkills, 'detail-p1', 'tools', 'p1.mjs')) &&
      existsSync(join(syncSkills, 'detail-p2', 'tools', 'p2.mjs')),
  );
  assert.deepEqual(seenListArgs, [
    { detail: true },
    { detail: true, cursor: 'cur-2' },
  ]);

  // 先安装含 retired hook 的 1.0.0，再通过通知升级到 2.0.0 并确认旧 hook 退役
  await installPack({
    url: `${hubOrigin}/mcp`,
    token: HUB_TOKEN,
    toolsBase: `${hubOrigin}/local-tools`,
    ref: 'pack-events@1.0.0',
    digest: currentHubPack.digest,
    root: syncSkills,
  });
  currentHubPack = buildPack('pack-events', '2.0.0', 'Event pack 2', {
    'SKILL.md':
      '---\nname: pack-events\ndescription: Event pack 2\n---\nVersion 2\n',
    'tools/run.mjs': 'console.log("ok");\n',
  });
  const hookRt = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home: join(root, 'hook-home'),
      workspace: syncWs,
      userHome: syncUserHome,
      settings: defaultSettings(),
      model: new ScriptedModel([]),
    }),
  );
  cleanup(t, () => hookRt.close());
  assert.deepEqual(
    hookRt
      .listHooks()
      .hooks.filter((h) => h.hook.pack === 'pack-events')
      .map((h) => h.hook.name),
    ['retired'],
  );
  await installPack({
    url: `${hubOrigin}/mcp`,
    token: HUB_TOKEN,
    toolsBase: `${hubOrigin}/local-tools`,
    ref: 'pack-events@2.0.0',
    digest: currentHubPack.digest,
    root: syncSkills,
    replace: true,
  });
  assert.equal(
    existsSync(join(syncSkills, 'pack-events', 'tools', 'retired.mjs')),
    false,
  );
  assert.equal(
    existsSync(
      join(
        syncUserHome,
        '.agents',
        '.local-skills-backup',
        'pack-events@1.0.0',
      ),
    ),
    true,
  );

  // 3) 仅包同步 Hub (#497)：两台电脑各自保留本地记忆且只上传声明的 pack_manifest
  const syncRoot = scratch(t, 'circle-story-pack-only-');
  const fakeSync = new FakeSyncServer(join(syncRoot, 'peer'));
  const allowedKinds = new Set<string>(PACK_ONLY_KINDS);
  const uploadedKinds: string[] = [];
  fakeSync.onRequest = (route, body) => {
    if (route === 'upload' && Array.isArray(body?.objects)) {
      for (const item of body.objects as { bytes_base64: string }[]) {
        const parsedObj = JSON.parse(
          Buffer.from(item.bytes_base64, 'base64').toString('utf8'),
        ) as { kind: string };
        uploadedKinds.push(parsedObj.kind);
        if (!allowedKinds.has(parsedObj.kind)) {
          fakeSync.errorNext = {
            route: 'upload',
            status: 422,
            code: 'SYNC_OBJECT_INVALID',
            detail: `rejected ${parsedObj.kind}`,
          };
        }
      }
    }
  };
  await fakeSync.listen();
  cleanup(t, () => fakeSync.close());
  const homeA = join(syncRoot, 'a');
  const homeB = join(syncRoot, 'b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });
  const makePackObj = (id: string, title: string) => {
    const skillBytes = Buffer.from(`# ${title}\n`);
    const metaBytes = Buffer.from(
      JSON.stringify({ schema: 'skill@1', name: id, description: title }),
    );
    const obj = {
      schema: 'personal-sync-object@1',
      kind: 'pack_manifest',
      body: {
        item_id: randomUUID(),
        parents: [],
        manifest: {
          schema: 'pack@1',
          id,
          version: '1.0.0',
          kind: 'skill',
          title,
          description: title,
          files: [
            {
              path: 'SKILL.md',
              sha256: knowledgeSha256(skillBytes),
              size: skillBytes.length,
            },
            {
              path: 'skill.json',
              sha256: knowledgeSha256(metaBytes),
              size: metaBytes.length,
            },
          ],
        },
      },
    } as const;
    computeObjectDigest(obj);
    return obj;
  };
  const sig = new AbortController().signal;
  for (const [home, mem, pid, ptitle] of [
    [homeA, 'LOCAL_A_MEMORY_STAYS', 'pack-a', 'Pack A'],
    [homeB, 'LOCAL_B_MEMORY_STAYS', 'pack-b', 'Pack B'],
  ] as const) {
    const svc = new KnowledgeService(home);
    svc.withStore((s) => {
      svc
        .prepareMemory({ expected_head: s.head, title: pid, markdown: mem })
        .commit(sig);
      svc
        .prepare({
          expected_head: s.head,
          objects: [makePackObj(pid, ptitle) as never],
        })
        .commit(sig);
    });
  }
  const discovery: ServerDiscovery = parseDiscovery(
    {
      schema: 'knowledge-sync-discovery@1',
      issuer: fakeSync.origin,
      min_circle_version: '1.29.0',
      sync: {
        versions: [
          {
            version: 'v1',
            base_url: `${fakeSync.origin}/api/sync/v1`,
            capabilities: [
              'error-detail',
              'first-sync-notice',
              'purge-confirmation',
            ],
            object_kinds: [...PACK_ONLY_KINDS],
          },
        ],
      },
      authorization: {
        resource: `${fakeSync.origin}/mcp`,
        resource_metadata: `${fakeSync.origin}/.well-known/oauth-protected-resource/mcp`,
        bearer_methods_supported: ['header'],
      },
      local_tools: {
        base_url: `${fakeSync.origin}/local-tools`,
      },
      mcp: {
        endpoint: `${fakeSync.origin}/mcp`,
      },
    },
    `${fakeSync.origin}/mcp`,
    true,
  );
  let now = fakeSync.now;
  const clientA = new KnowledgeSync(
    homeA,
    new SyncHttp(
      `${fakeSync.origin}/mcp`,
      async () => fakeSync.token,
      fetch,
      async () => discovery,
    ),
    { binding: 'acct-pack', now: () => now },
  );
  const clientB = new KnowledgeSync(
    homeB,
    new SyncHttp(
      `${fakeSync.origin}/mcp`,
      async () => fakeSync.token,
      fetch,
      async () => discovery,
    ),
    { binding: 'acct-pack', now: () => now },
  );
  cleanup(t, async () => {
    await clientA.close();
    await clientB.close();
  });
  await clientA.runOnce();
  await clientB.runOnce();
  now += 20_000;
  fakeSync.now = now;
  await clientA.runOnce();
  assert.ok(uploadedKinds.length > 0);
  assert.equal(
    uploadedKinds.every((k) => allowedKinds.has(k)),
    true,
  );
  for (const [home, expectedMem] of [
    [homeA, 'LOCAL_A_MEMORY_STAYS'],
    [homeB, 'LOCAL_B_MEMORY_STAYS'],
  ] as const) {
    const store = new KnowledgeStore(home);
    try {
      const items = store.items();
      assert.deepEqual(
        items
          .filter((i) => i.kind === 'pack_manifest')
          .map(
            (i) =>
              (
                store.read(i.heads[0]!) as {
                  body: { manifest: { id: string } };
                }
              ).body.manifest.id,
          )
          .sort(),
        ['pack-a', 'pack-b'],
      );
      assert.deepEqual(
        items
          .filter((i) => i.kind === 'memory_revision')
          .map(
            (i) =>
              (store.read(i.heads[0]!) as { body: { markdown: string } }).body
                .markdown,
          ),
        [expectedMem],
      );
    } finally {
      store.close();
    }
  }

  // 4) Hub 从备份恢复后，_hub 权威 configure/disable 重置机器人单调 configVersion
  if (process.platform !== 'win32') {
    const botDir = scratch(t, 'circle-story-bot-');
    const seen: Array<{ auth: string; text: string }> = [];
    const modelServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages: Array<{ content: string }>;
      };
      const text = String(body.messages.at(-1)?.content ?? '');
      seen.push({ auth: String(req.headers.authorization ?? ''), text });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'x',
            object: 'chat.completion.chunk',
            model: 'm',
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', content: `ok ${text}` },
                finish_reason: null,
              },
            ],
          }) +
          '\n\n',
      );
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'x',
            object: 'chat.completion.chunk',
            model: 'm',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          }) +
          '\n\n',
      );
      res.end('data: [DONE]\n\n');
    });
    cleanupServer(t, modelServer);
    await new Promise<void>((ok) => modelServer.listen(0, '127.0.0.1', ok));
    const modelAddr = modelServer.address();
    assert(modelAddr && typeof modelAddr !== 'string');
    const baseModel: RemoteModel = {
      name: 'Synthetic',
      protocol: 'openai',
      endpoint: `http://127.0.0.1:${modelAddr.port}/v1`,
      model: 'demo',
      key: 'KEY-V5',
    };
    const cfgRestored: RemoteModel = { ...baseModel, key: 'KEY-RESTORED' };
    const stopBot = await serveRemoteBot(botDir);
    cleanup(t, () => stopBot());
    const callBot = (frame: unknown) =>
      new Promise<{ status: number; body: Record<string, unknown> }>(
        (ok, fail) => {
          const payload = Buffer.from(JSON.stringify(frame));
          const req = httpRequest(
            {
              socketPath: join(botDir, 'host.sock'),
              path: '/chat',
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': payload.length,
              },
            },
            (res) => {
              const out: Buffer[] = [];
              res.on('data', (c: Buffer) => out.push(c));
              res.on('end', () =>
                ok({
                  status: res.statusCode ?? 500,
                  body: JSON.parse(Buffer.concat(out).toString('utf8')),
                }),
              );
            },
          );
          req.on('error', fail);
          req.end(payload);
        },
      );
    const { current } = (
      await callBot({ owner: 'member', op: { action: 'discover' } })
    ).body as { current: string };
    assert.equal(
      (
        await callBot({
          op: { action: 'configure' },
          config: baseModel,
          configVersion: 5,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await callBot({
          owner: '_hub',
          op: { action: 'configure' },
          config: cfgRestored,
          configVersion: 2,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await callBot({
          owner: 'member',
          op: {
            action: 'send',
            conversation: current,
            request: randomUUID(),
            text: 'restored-v2',
          },
          config: cfgRestored,
          configVersion: 2,
        })
      ).status,
      200,
    );
    await until(async () => {
      const h = (
        await callBot({
          owner: 'member',
          op: { action: 'history', conversation: current, after: 0 },
        })
      ).body as { active: unknown; queued: unknown[] };
      return !h.active && h.queued.length === 0;
    });
    assert.deepEqual(seen, [
      { auth: 'Bearer KEY-RESTORED', text: 'restored-v2' },
    ]);

    assert.equal(
      (
        await callBot({
          owner: '_hub',
          op: { action: 'disable' },
          configVersion: 1,
        })
      ).status,
      200,
    );
    for (const stale of [
      { configVersion: undefined },
      { config: baseModel, configVersion: 0 },
    ]) {
      const res = await callBot({
        owner: 'member',
        op: {
          action: 'send',
          conversation: current,
          request: randomUUID(),
          text: 'after-disable',
        },
        ...stale,
      });
      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'bot_not_enabled');
    }
  }
});

test('S-uninstall-guards circle uninstall 拒绝非法凭据、非安装副本、缺 --yes、拒确认、活进程、主目录 --purge 与 Windows 不可查进程，成功卸载仅清安装产物与标记 PATH 段', async (t) => {
  // 1) 未受安装器管理、非法凭据、非安装副本、缺 --yes、拒确认、--purge 主目录均不删除任何文件
  await assert.rejects(
    uninstallInstalled(['--yes'], {
      env: { HOME: scratch(t) },
      out: fakeScreen(false).out,
    }),
    /installer-managed/,
  );

  const badInst = makeInstalledCli(t);
  writeFileSync(badInst.receiptPath, '{broken');
  await assert.rejects(
    uninstallInstalled(['--yes'], {
      root: badInst.versionRoot,
      env: badInst.env,
      out: fakeScreen(false).out,
    }),
    /invalid installation receipt/,
  );
  assert.equal(existsSync(badInst.launcher), true);

  const outsideInst = makeInstalledCli(t);
  const foreignCopy = scratch(t);
  await assert.rejects(
    uninstallInstalled(['--yes'], {
      root: foreignCopy,
      env: outsideInst.env,
      out: fakeScreen(false).out,
    }),
    /does not run from that installation/,
  );
  assert.equal(existsSync(outsideInst.receiptPath), true);

  const ttyInst = makeInstalledCli(t);
  await assert.rejects(
    uninstallInstalled([], {
      root: ttyInst.versionRoot,
      env: ttyInst.env,
      out: fakeScreen(false).out,
    }),
    /needs --yes without a terminal/,
  );
  for (const answer of ['n', '', undefined]) {
    const declined = await uninstallInstalled([], {
      root: ttyInst.versionRoot,
      env: ttyInst.env,
      out: fakeScreen(true).out,
      ask: async () => answer,
    });
    assert.equal(declined, 1);
  }
  assert.equal(existsSync(ttyInst.receiptPath), true);
  assert.equal(existsSync(ttyInst.launcher), true);

  await assert.rejects(
    uninstallInstalled(['--purge', '--yes'], {
      root: ttyInst.versionRoot,
      env: ttyInst.env,
      dataHome: homedir(),
      out: fakeScreen(false).out,
    }),
    /--purge would delete your home folder/,
  );
  assert.equal(existsSync(ttyInst.receiptPath), true);

  // 活进程占用该安装目录时，拒绝卸载并点名 PID
  const liveInst = makeInstalledCli(t);
  const child = spawn(join(liveInst.versionRoot, 'runtime', 'node'), [
    '-e',
    'setTimeout(() => {}, 30000)',
  ]);
  cleanup(t, async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  });
  await once(child, 'spawn');
  await assert.rejects(
    uninstallInstalled(['--yes'], {
      root: liveInst.versionRoot,
      env: liveInst.env,
      out: fakeScreen(false).out,
      spawnDetached: () => {},
    }),
    new RegExp(
      `still running from this installation \\(process ${child.pid}\\)`,
    ),
  );
  assert.equal(existsSync(liveInst.receiptPath), true);
  assert.equal(existsSync(liveInst.launcher), true);

  // 2) POSIX 成功卸载：保留用户配置行、其他目录 PATH 块、前缀内用户文件与数据目录；--purge --yes 一并删除数据目录
  if (process.platform !== 'win32') {
    const okInst = makeInstalledCli(t);
    const bashrc = join(okInst.home, '.bashrc');
    const keptOther = '# circle path\nexport PATH="/other/bin:$PATH"\n';
    writeFileSync(
      bashrc,
      `export FOO=1\n\n# circle path\nexport PATH="${okInst.binDir}:$PATH"\n\n${keptOther}`,
    );
    writeFileSync(join(okInst.prefix, 'notes.txt'), 'mine\n');
    const code = await uninstallInstalled(['--yes'], {
      root: okInst.versionRoot,
      env: okInst.env,
      out: fakeScreen(false).out,
      spawnDetached: () => {},
    });
    assert.equal(code, 0);
    assert.equal(existsSync(okInst.launcher), false);
    assert.equal(existsSync(join(okInst.prefix, 'versions')), false);
    assert.equal(existsSync(okInst.receiptPath), false);
    assert.equal(
      readFileSync(join(okInst.prefix, 'notes.txt'), 'utf8'),
      'mine\n',
    );
    assert.equal(readFileSync(bashrc, 'utf8'), `export FOO=1\n\n${keptOther}`);
    assert.equal(
      readFileSync(join(okInst.data, 'settings.json'), 'utf8'),
      '{"kept":true}\n',
    );

    const purgeInst = makeInstalledCli(t);
    const purgeCode = await uninstallInstalled(['--purge', '--yes'], {
      root: purgeInst.versionRoot,
      env: purgeInst.env,
      out: fakeScreen(false).out,
      spawnDetached: () => {},
    });
    assert.equal(purgeCode, 0);
    assert.equal(existsSync(purgeInst.data), false);
  }

  // 3) Windows 卸载与延迟删除脚本、进程枚举不可读 fail-closed、自身/辅助进程排除、占用超时明确报错
  const winInst = makeWindowsInstalled(t);
  const winCalls: Array<[string, string[]]> = [];
  const winDetached: Array<[string, string[]]> = [];
  const winOut = fakeScreen(false);
  const winCode = await uninstallInstalled(['--yes'], {
    root: winInst.versionRoot,
    env: winInst.env,
    out: winOut.out,
    platform: 'win32',
    run: (command, args) => {
      winCalls.push([command, args]);
      return { status: 0, stdout: '', stderr: '' };
    },
    spawnDetached: (command, args) => {
      winDetached.push([command, args]);
    },
  });
  assert.equal(winCode, 0);
  assert.equal(existsSync(join(winInst.bin, 'circle.cmd')), true);
  assert.equal(existsSync(winInst.versionRoot), true);
  assert.equal(existsSync(join(winInst.prefix, 'versions', '0.9.0')), false);
  assert.equal(existsSync(join(winInst.prefix, 'installation.json')), false);
  const regScript = winCalls
    .find(([, args]) =>
      args.some((a) => a.includes('DoNotExpandEnvironmentNames')),
    )?.[1]
    .at(-1);
  assert.ok(regScript);
  assert.match(regScript, /RegistryValueKind\]::ExpandString/);
  assert.match(regScript, /CIRCLE_PATH_TOUCH/);
  assert.equal(winDetached.length, 1);
  assert.match(
    winDetached[0]![1].at(-1)!,
    /\[System\.IO\.Directory\]::Delete\('/,
  );
  const deferredScript = windowsDeferredRemoval({
    wait: [1234],
    files: [join(winInst.bin, 'circle.cmd')],
    trees: [winInst.versionRoot],
    emptyFolders: [winInst.prefix],
  });
  assert.match(deferredScript, /\$holders = @\(1234\)/);
  assert.match(deferredScript, /Remove-Item -LiteralPath/);

  // 无法读取匹配进程信息时不能视为“无运行进程”，且必须关闭快照句柄
  const closed: bigint[] = [];
  const entries: NativeProcessEntry[] = [{ pid: 41, name: 'circle.exe' }];
  let idx = 0;
  const api: WindowsProcessApi = {
    snapshot: () => 1n,
    first: () => entries[0],
    next: () => entries[++idx],
    open: () => {
      throw new WindowsProcessApiError('open', 5);
    },
    image: () => 'C:\\Circle\\circle.exe',
    close: (h) => {
      closed.push(h);
    },
  };
  const enumRes = enumerateWindowsProcesses(api, ['circle'], false);
  assert.equal(enumRes.complete, false);
  assert.deepEqual(enumRes.entries, []);
  assert.deepEqual(enumRes.issues, [{ stage: 'open', code: 5 }]);
  assert.deepEqual(closed, [1n]);

  // Windows runningFrom：全量查询失败拒绝、超时前已识别 PID 仍阻断、自身/辅助进程不算占用、EBUSY 无 PID 报错
  const qBase = scratch(t, 'circle-story-winq-');
  const qVersion = join(qBase, 'versions', VERSION);
  const qNode = join(qVersion, 'runtime', 'node.exe');
  mkdirSync(join(qVersion, 'runtime'), { recursive: true });
  writeFileSync(qNode, 'synthetic');
  const unreadableCopy = join(qBase, 'unreadable');
  assert.throws(
    () =>
      runningFrom(
        [unreadableCopy],
        'win32',
        () => ({
          status: 1,
          stdout: '',
          stderr: 'Windows native process query unavailable',
        }),
        () => undefined,
      ),
    /could not be inspected.*could not be listed/,
  );
  const pidLine = (pid: number) =>
    `${pid} ${Buffer.from(qNode).toString('base64')}\r\n`;
  assert.deepEqual(
    runningFrom(
      [qVersion],
      'win32',
      () => ({
        status: null,
        stdout: pidLine(41),
        stderr: 'timeout',
        error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      }),
      () => 'EBUSY',
      () => {},
    ),
    [41],
  );
  const helperPid = process.pid + 1;
  assert.deepEqual(
    runningFrom(
      [qVersion],
      'win32',
      () => ({
        status: 0,
        pid: helperPid,
        stdout: pidLine(process.pid) + pidLine(helperPid),
        stderr: '',
      }),
      () => 'EBUSY',
      () => {},
    ),
    [],
  );
  assert.throws(
    () =>
      runningFrom(
        [qVersion],
        'win32',
        () => ({
          status: null,
          stdout: '',
          stderr: '',
          error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        }),
        (p) => (p === qNode ? 'EBUSY' : undefined),
        () => {},
      ),
    /is in use, and the running programs could not be listed \(no answer in 30 s\)/,
  );
});

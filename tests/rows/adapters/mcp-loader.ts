// Shared adapter for MCP, local skills, script_runs, and knowledge rows.
// All servers, runtimes, jobs, KnowledgeStore, KnowledgeSync handles, and
// scratch folders are closed/deleted in finally blocks.
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { JobRegistry } from '../../../src/jobs.js';
import {
  computeObjectDigest,
  sha256,
} from '../../../src/knowledge/canonical.js';
import { KnowledgeService } from '../../../src/knowledge/service.js';
import { KnowledgeStore } from '../../../src/knowledge/store.js';
import { KnowledgeSync } from '../../../src/knowledge/sync.js';
import { SyncHttp } from '../../../src/knowledge/sync-http.js';
import {
  installPack,
  LocalSkillsError,
  syncServerLocalTools,
  verifyInstalled,
} from '../../../src/local_skills.js';
import { HUB_SERVER, hubEntry } from '../../../src/hub_connection.js';
import { McpManager, UNDECLARED_STRUCTURE } from '../../../src/mcp_loader.js';
import { AgentRuntime } from '../../../src/runtime.js';
import { Sandbox } from '../../../src/sandbox.js';
import { runScript } from '../../../src/script_runs.js';
import { saveSecret } from '../../../src/secrets.js';
import { defaultSettings, saveSettings } from '../../../src/settings.js';
import { ScriptedModel } from '../../../src/testing.js';
import type { Message, ModelResponse } from '../../../src/types.js';
import { FakeSyncServer } from '../../fixtures/knowledge-sync/fake-server.js';
import { fakeHub } from '../../story/support/fake-hub.js';

const TOKEN = 'synthetic-hub-token';
const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

function makeRoot(prefix = 'circle-row-mcp-'): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

function instructionCeilingFor(workspace: string): string {
  const target = resolve(workspace);
  const root = realpathSync.native(tmpdir());
  const rel = relative(root, target);
  if (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  ) {
    const first = rel.split(sep)[0];
    if (first && first !== '..') return join(root, first);
  }
  return target;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((done) => server.close(() => done()));
}

async function listenServer(
  server: Server,
): Promise<{ origin: string; port: number }> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') {
    await closeServer(server);
    throw new Error('server failed to bind');
  }
  return { origin: `http://127.0.0.1:${address.port}`, port: address.port };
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
    await new Promise((done) => setTimeout(done, 15));
  }
}

function makePack(
  id: string,
  version: string,
  files: Record<string, string>,
  title = 'Demo',
) {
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
  return {
    id,
    version,
    ref: `${id}@${version}`,
    manifest,
    digest: sha(manifest),
    entries,
    files,
  };
}

interface MiniMcpOptions {
  name?: string;
  tools?: Array<Record<string, unknown>>;
  pages?: Array<Array<Record<string, unknown>>>;
  call?: (
    method: string,
    params: Record<string, unknown>,
  ) => unknown | Promise<unknown>;
  hold?: (method: string) => Promise<unknown> | undefined;
  drop?: (method: string) => boolean;
}

async function startMiniMcp(options: MiniMcpOptions) {
  const methods: string[] = [];
  const server = createServer(
    async (request: IncomingMessage, response: ServerResponse) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      if (request.method === 'GET') {
        response.writeHead(405).end();
        return;
      }
      if (request.method === 'DELETE') {
        response.writeHead(200).end();
        return;
      }
      const message = body
        ? (JSON.parse(body) as {
            id?: number | string;
            method?: string;
            params?: Record<string, unknown>;
          })
        : {};
      const method = message.method ?? '';
      methods.push(method);
      if (options.drop?.(method)) {
        request.socket.destroy();
        return;
      }
      const held = options.hold?.(method);
      if (held) await held;
      if (message.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      let result: unknown = {};
      if (method === 'initialize') {
        result = {
          protocolVersion:
            (message.params?.protocolVersion as string) ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: options.name ?? 'hub', version: '1.0.0' },
        };
      } else if (method === 'tools/list') {
        if (options.pages) {
          const index = Number(message.params?.cursor ?? 0);
          const next =
            index + 1 < options.pages.length ? String(index + 1) : undefined;
          result = {
            tools: options.pages[index] ?? [],
            ...(next ? { nextCursor: next } : {}),
          };
        } else {
          result = { tools: options.tools ?? [] };
        }
      } else if (method === 'tools/call') {
        result = (await options.call?.(method, message.params ?? {})) ?? {
          content: [{ type: 'text', text: 'ok' }],
        };
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    },
  );
  const { origin } = await listenServer(server);
  return {
    url: `${origin}/mcp`,
    methods,
    listCount: () => methods.filter((m) => m === 'tools/list').length,
    close: () => closeServer(server),
  };
}

interface HubMode {
  list?: 'drop' | 'hang' | 'error';
  slow?: Promise<void>;
  discovery?: 'http500' | 'page';
  install?: 'missing' | 'tampered';
}

const DEMO_FILES: Record<string, string> = {
  'SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\nBody\n',
  'tools/hello.mjs': 'console.log("hello");\n',
};

async function startHub(mode: HubMode) {
  const demo = makePack('demo', '1.0.0', DEMO_FILES);
  const mcp = await startMiniMcp({
    tools: [
      {
        name: 'list_packs',
        inputSchema: {
          type: 'object',
          properties: {
            cursor: { type: 'string' },
            limit: { type: 'integer' },
          },
        },
        annotations: { readOnlyHint: true },
      },
    ],
    hold: (method) =>
      method !== 'tools/call'
        ? undefined
        : mode.list === 'hang'
          ? new Promise(() => {})
          : mode.slow,
    drop: (method) => method === 'tools/call' && mode.list === 'drop',
    call: () =>
      mode.list === 'error'
        ? {
            content: [{ type: 'text', text: 'the pack list is not available' }],
            structuredContent: {
              state: 'error',
              trace_id: 'tr-err',
              error: {
                code: 'INTERNAL_ERROR',
                message: 'the pack list is not available',
              },
              value: {
                call_result: 'error',
                errors: [
                  {
                    code: 'INTERNAL_ERROR',
                    message: 'the pack list is not available',
                  },
                ],
              },
            },
            isError: true,
          }
        : {
            content: [],
            structuredContent: {
              state: 'complete',
              trace_id: 'tr-ok',
              value: {
                call_result: 'ok',
                errors: [],
                index: [{ pack: demo.ref, title: 'Demo', kind: 'workflow' }],
                packs: [
                  {
                    pack: demo.ref,
                    id: demo.id,
                    version: demo.version,
                    kind: 'workflow',
                    title: 'Demo',
                    description: 'Demo',
                    digest: demo.digest,
                    local_tools: {
                      count: 1,
                      files: demo.entries.filter((e) =>
                        e.path.startsWith('tools/'),
                      ),
                      install: `x --digest ${demo.digest}`,
                    },
                  },
                ],
              },
              page: { next_cursor: null, has_more: false },
            },
          },
  });
  const upstream = new URL(mcp.url);
  let origin = '';
  const proxyServer = createServer(
    (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', origin);
      if (url.pathname === '/.well-known/knowledge-sync') {
        if (mode.discovery === 'http500') res.writeHead(500).end('broken');
        else if (mode.discovery === 'page')
          res
            .writeHead(200, { 'content-type': 'text/html' })
            .end('<html>sign in</html>');
        else res.writeHead(404).end();
        return;
      }
      if (url.pathname.startsWith('/local-tools/')) {
        if (mode.install === 'missing') {
          res.writeHead(404).end('no such pack');
          return;
        }
        const rest = url.pathname.slice('/local-tools/'.length);
        const slash = rest.indexOf('/');
        if (slash < 0) {
          res
            .writeHead(200, { 'content-type': 'application/json' })
            .end(demo.manifest);
          return;
        }
        const body = DEMO_FILES[decodeURIComponent(rest.slice(slash + 1))];
        if (body === undefined) res.writeHead(404).end();
        else
          res
            .writeHead(200)
            .end(mode.install === 'tampered' ? `${body}// tampered` : body);
        return;
      }
      const proxy = httpRequest(
        {
          hostname: upstream.hostname,
          port: upstream.port,
          path: url.pathname + url.search,
          method: req.method,
          headers: req.headers,
        },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        },
      );
      proxy.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(proxy);
    },
  );
  const bound = await listenServer(proxyServer);
  origin = bound.origin;
  return {
    mcpUrl: `${origin}/mcp`,
    close: async () => {
      await closeServer(proxyServer);
      await mcp.close();
    },
  };
}

async function withEnv(
  vars: Record<string, string | undefined>,
  fn: () => Promise<unknown>,
): Promise<unknown> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(vars)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

export async function run(rawInput: unknown): Promise<unknown> {
  const input = rawInput as Record<string, unknown>;
  const kind = String(input.kind ?? '');

  if (kind === 'knowledge-sync-retry') {
    const root = makeRoot('circle-row-ksync-');
    const server = new FakeSyncServer(join(root, 'peer'));
    let now = server.now;
    let client: KnowledgeSync | undefined;
    try {
      await server.listen();
      const home = join(root, 'a');
      client = new KnowledgeSync(
        home,
        new SyncHttp(server.origin, async () => server.token),
        { binding: 'synthetic-account', now: () => now },
      );
      const service = new KnowledgeService(home);
      const signal = new AbortController().signal;
      const skillBytes = Buffer.from('# Retry Test\n');
      const metaBytes = Buffer.from(
        JSON.stringify({
          schema: 'skill@1',
          name: 'retry-skill',
          description: 'Retry test',
        }),
      );
      service.withStore((store) =>
        service
          .prepare({
            expected_head: store.head,
            objects: [
              {
                schema: 'personal-sync-object@1',
                kind: 'pack_manifest',
                body: {
                  item_id: randomUUID(),
                  parents: [],
                  manifest: {
                    schema: 'pack@1',
                    id: 'retry-skill',
                    version: '1.0.0',
                    kind: 'skill',
                    title: 'Retry Skill',
                    description: 'Retry test',
                    files: [
                      {
                        path: 'SKILL.md',
                        sha256: sha256(skillBytes),
                        size: skillBytes.length,
                      },
                      {
                        path: 'skill.json',
                        sha256: sha256(metaBytes),
                        size: metaBytes.length,
                      },
                    ],
                  },
                },
              },
            ],
          })
          .commit(signal),
      );
      const asked = () =>
        server.calls.filter((c) => c.route === 'state').length;
      await client.runOnce();

      // 503: client backs off, background loop waits, forced sync asks immediately
      server.errorNext = {
        route: 'state',
        status: 503,
        code: 'SOURCE_RETRYABLE',
      };
      await client.runOnce(true).catch(() => {});
      const offlineCondition = client.status.condition;
      const before503 = asked();
      await client.runOnce();
      const loopWaited503 = asked() === before503;
      await client.runOnce(true);
      const forcedAsked503 = asked() > before503;
      const after503 = client.status.condition;

      // 429: server sets wait of 60s, forced sync waits until elapsed
      server.errorNext = {
        route: 'state',
        status: 429,
        code: 'SYNC_RATE_LIMITED',
        retry: 60,
      };
      await client.runOnce(true).catch(() => {});
      const before429 = asked();
      await client.runOnce(true);
      const forcedWaited429 = asked() === before429;
      now += 61_000;
      server.now = now;
      await client.runOnce(true);
      const resumedAfter429 =
        asked() > before429 && client.status.condition === 'synced';

      // 422: paused invalid, plain forced sync waits, retryInvalid() + forced sync asks
      server.errorNext = {
        route: 'state',
        status: 422,
        code: 'SUBMISSION_SCHEMA_VIOLATION',
      };
      await client.runOnce(true).catch(() => {});
      const invalidCondition = client.status.condition;
      const before422 = asked();
      await client.runOnce(true);
      const plainWaited422 = asked() === before422;
      await client.retryInvalid();
      await client.runOnce(true);
      const retriedAsked422 = asked() > before422;
      const after422 = client.status.condition;

      return {
        offlineCondition,
        loopWaited503,
        forcedAsked503,
        after503,
        forcedWaited429,
        resumedAfter429,
        invalidCondition,
        plainWaited422,
        retriedAsked422,
        after422,
      };
    } finally {
      await client?.close();
      await server.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'knowledge-store-batch-limit') {
    const home = makeRoot('circle-row-kstore-');
    const store = new KnowledgeStore(home);
    try {
      const rootDirId = '00000000-0000-4000-8000-000000000001';
      store.put({
        schema: 'personal-sync-object@1',
        kind: 'directory_revision',
        body: {
          item_id: rootDirId,
          parents: [],
          name: '',
          parent_directory: null,
        },
      });
      const over = Array.from({ length: 65 }, (_, n) => ({
        schema: 'personal-sync-object@1',
        kind: 'entry_revision',
        body: {
          item_id: randomUUID(),
          parents: [],
          directory_id: rootDirId,
          content: {
            kind: 'observation',
            statement: `合成批量 ${n}`,
            data: {},
            applicability: null,
          },
          grounds: [],
        },
      }));
      let batchError = '';
      try {
        store.putBatch(over);
      } catch (error) {
        batchError = (error as Error).message;
      }
      const firstAfterBatch = store.has(computeObjectDigest(over[0]));
      const ids = store.putChange(over);
      const expected = over.map(computeObjectDigest);
      return {
        batchError,
        firstAfterBatch,
        idsMatch:
          ids.length === expected.length &&
          ids.every((id, i) => id === expected[i]),
        allStored: ids.every((id) => store.has(id)),
      };
    } finally {
      store.close();
      rmSync(home, { recursive: true, force: true });
    }
  }

  if (kind === 'sync-local-tools-missing') {
    const root = makeRoot('circle-row-missing-tools-');
    const valid = makePack(
      'valid-mixed',
      '1.0.0',
      {
        'SKILL.md':
          '---\nname: valid-mixed\ndescription: Valid mixed\n---\nV\n',
        'tools/v.mjs': 'console.log("valid-mixed");\n',
      },
      'Valid Mixed',
    );
    const server = createServer((req, res) => {
      const rest = (req.url ?? '').replace(/^\/local-tools\//, '');
      if (rest === valid.ref) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(valid.manifest);
        return;
      }
      if (rest.startsWith(`${valid.ref}/`)) {
        const file = valid.files[rest.slice(valid.ref.length + 1)];
        if (file !== undefined) {
          res.writeHead(200).end(file);
          return;
        }
      }
      res.writeHead(404).end('not found');
    });
    try {
      const { origin } = await listenServer(server);
      const rootA = join(root, 'a');
      const rootB = join(root, 'b');
      mkdirSync(rootA, { recursive: true });
      mkdirSync(rootB, { recursive: true });

      const resA = await syncServerLocalTools({
        root: rootA,
        resolve: async () => ({ url: origin, token: TOKEN }),
        readPacks: async () => ({
          structuredContent: {
            state: 'complete',
            trace_id: 'tr-1424-a',
            value: {
              call_result: 'ok',
              errors: [],
              packs: [
                {
                  pack: 'omitted-a@1.0.0',
                  id: 'omitted-a',
                  version: '1.0.0',
                  kind: 'workflow',
                  title: 'Omitted A',
                  description: 'Omitted A',
                  digest: 'a'.repeat(64),
                  has_local_tools: true,
                },
                {
                  pack: 'plain-false@1.0.0',
                  id: 'plain-false',
                  version: '1.0.0',
                  kind: 'skill',
                  title: 'Plain False',
                  description: 'Plain False',
                  digest: 'b'.repeat(64),
                  has_local_tools: false,
                },
                {
                  pack: 'plain-absent@1.0.0',
                  id: 'plain-absent',
                  version: '1.0.0',
                  kind: 'skill',
                  title: 'Plain Absent',
                  description: 'Plain Absent',
                  digest: 'c'.repeat(64),
                },
              ],
              index: [],
            },
            page: { next_cursor: null, has_more: false, snapshot: 'snap-a' },
          },
        }),
      });

      const resB = await syncServerLocalTools({
        root: rootB,
        resolve: async () => ({ url: origin, token: TOKEN }),
        readPacks: async () => ({
          structuredContent: {
            state: 'complete',
            trace_id: 'tr-1424-b',
            value: {
              call_result: 'ok',
              errors: [],
              packs: [
                {
                  pack: valid.ref,
                  id: valid.id,
                  version: valid.version,
                  kind: 'workflow',
                  title: 'Valid Mixed',
                  description: 'Valid Mixed',
                  digest: valid.digest,
                  local_tools: {
                    count: 1,
                    files: valid.entries.filter((e) =>
                      e.path.startsWith('tools/'),
                    ),
                    install: `x --digest ${valid.digest}`,
                  },
                },
                {
                  pack: 'omitted-b@2.0.0',
                  id: 'omitted-b',
                  version: '2.0.0',
                  kind: 'workflow',
                  title: 'Omitted B',
                  description: 'Omitted B',
                  digest: 'd'.repeat(64),
                  has_local_tools: true,
                },
              ],
              index: [],
            },
            page: { next_cursor: null, has_more: false, snapshot: 'snap-b' },
          },
        }),
      });

      const validFile = join(rootB, 'valid-mixed', 'tools', 'v.mjs');
      return {
        caseA: {
          installed: resA.installed,
          errors: resA.errors,
        },
        caseB: {
          installedPacks: resB.installed.map((i) => i.pack),
          errors: resB.errors,
          validFileInstalled:
            existsSync(validFile) &&
            readFileSync(validFile, 'utf8').includes('valid-mixed'),
        },
      };
    } finally {
      await closeServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'local-skills-sync-failures') {
    const modeName = String(input.mode ?? 'drop');
    if (modeName === 'reload-cycle') {
      const mode: HubMode = {};
      const root = makeRoot('circle-row-sync-reload-');
      const home = join(root, 'home');
      const workspace = join(root, 'workspace');
      const userHome = join(root, 'user');
      for (const d of [home, workspace, userHome])
        mkdirSync(d, { recursive: true });
      const hub = await startHub(mode);
      const replies: Partial<ModelResponse>[] = [];
      const model = new ScriptedModel(replies);
      let runtime: AgentRuntime | undefined;
      try {
        saveSecret(home, 'HUB_TOKEN', TOKEN);
        const settings = defaultSettings();
        settings.mcpServers = {
          hub: {
            type: 'http',
            url: hub.mcpUrl,
            headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
          },
        };
        saveSettings(settings, home);
        runtime = new AgentRuntime({
          home,
          workspace,
          userHome,
          instructionCeiling: instructionCeilingFor(workspace),
          settings,
          model,
        });
        const notices: string[] = [];
        runtime.bus.subscribe((event) => {
          if (
            event.kind === 'info' &&
            typeof event.payload.local_tools_notice === 'string'
          )
            notices.push(event.payload.local_tools_notice);
        });
        const settled = async () => {
          replies.push({
            message: { id: randomUUID(), role: 'assistant', content: 'ok' },
          });
          await runtime!.harness.run('wait');
        };
        await runtime.initialize();
        await settled();
        const initialCount = notices.length;
        mode.list = 'error';
        await runtime.reloadMcpServer('hub');
        await settled();
        const afterFirstErr = notices.length;
        await runtime.reloadMcpServer('hub');
        await settled();
        const afterDupErr = notices.length;
        delete mode.list;
        await runtime.reloadMcpServer('hub');
        await settled();
        mode.discovery = 'http500';
        await runtime.reloadMcpServer('hub');
        await settled();
        const after500 = notices.length;
        delete mode.discovery;
        mode.list = 'error';
        await runtime.reloadMcpServer('hub');
        await settled();
        return {
          initialCount,
          afterFirstErr,
          afterDupErr,
          after500,
          finalCount: notices.length,
          notices,
          installed: existsSync(
            join(userHome, '.agents', 'skills', 'demo', 'pack.json'),
          ),
        };
      } finally {
        await runtime?.close();
        await hub.close();
        rmSync(root, { recursive: true, force: true });
      }
    }

    const modeMap: Record<string, HubMode> = {
      drop: { list: 'drop' },
      hang: { list: 'hang' },
      error: { list: 'error' },
      http500: { discovery: 'http500' },
      page: { discovery: 'page' },
      missing: { install: 'missing' },
      tampered: { install: 'tampered' },
    };
    const mode = modeMap[modeName] ?? { list: 'error' };
    return await withEnv(
      mode.list === 'hang' ? { CIRCLE_MCP_TIMEOUT: '3000' } : {},
      async () => {
        const root = makeRoot('circle-row-sync-fail-');
        const home = join(root, 'home');
        const workspace = join(root, 'workspace');
        const userHome = join(root, 'user');
        for (const d of [home, workspace, userHome])
          mkdirSync(d, { recursive: true });
        const hub = await startHub(mode);
        const model = new ScriptedModel([
          { message: { id: randomUUID(), role: 'assistant', content: 'ok' } },
        ]);
        let runtime: AgentRuntime | undefined;
        try {
          saveSecret(home, 'HUB_TOKEN', TOKEN);
          const settings = defaultSettings();
          settings.mcpServers = {
            hub: {
              type: 'http',
              url: hub.mcpUrl,
              headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
            },
          };
          saveSettings(settings, home);
          runtime = new AgentRuntime({
            home,
            workspace,
            userHome,
            instructionCeiling: instructionCeilingFor(workspace),
            settings,
            model,
          });
          const notices: string[] = [];
          runtime.bus.subscribe((event) => {
            if (
              event.kind === 'info' &&
              typeof event.payload.local_tools_notice === 'string'
            )
              notices.push(event.payload.local_tools_notice);
          });
          await runtime.initialize();
          await runtime.harness.run('wait');
          return {
            connected: runtime.mcp.isConnected('hub'),
            offered: runtime.harness.tools.some(
              (t) => t.name === 'mcp__hub__list_packs',
            ),
            installed: existsSync(
              join(userHome, '.agents', 'skills', 'demo', 'pack.json'),
            ),
            noticeCount: notices.length,
            notice: notices[0] ?? '',
          };
        } finally {
          await runtime?.close();
          await hub.close();
          rmSync(root, { recursive: true, force: true });
        }
      },
    );
  }

  if (kind === 'local-skills-slow-pack-list') {
    return await withEnv({ CIRCLE_MCP_TIMEOUT: '600000' }, async () => {
      const root = makeRoot('circle-row-sync-slow-');
      const home = join(root, 'home');
      const workspace = join(root, 'workspace');
      const userHome = join(root, 'user');
      for (const d of [home, workspace, userHome])
        mkdirSync(d, { recursive: true });
      let answer!: () => void;
      const hub = await startHub({
        slow: new Promise<void>((done) => {
          answer = done;
        }),
      });
      const replies: Partial<ModelResponse>[] = [];
      const model = new ScriptedModel(replies);
      let runtime: AgentRuntime | undefined;
      try {
        saveSecret(home, 'HUB_TOKEN', TOKEN);
        const settings = defaultSettings();
        settings.mcpServers = {
          hub: {
            type: 'http',
            url: hub.mcpUrl,
            headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
          },
        };
        saveSettings(settings, home);
        runtime = new AgentRuntime({
          home,
          workspace,
          userHome,
          instructionCeiling: instructionCeilingFor(workspace),
          settings,
          model,
        });
        await runtime.initialize();
        const afterInit = runtime.mcp.isConnected('hub');
        await runtime.reloadIntegrations();
        const afterReloadAll = runtime.mcp.isConnected('hub');
        await runtime.reloadMcpServer('hub');
        const offered = runtime.harness.tools.some(
          (t) => t.name === 'mcp__hub__list_packs',
        );
        const installedBefore = existsSync(
          join(userHome, '.agents', 'skills', 'demo', 'pack.json'),
        );
        const requestsBefore = model.requests.length;
        answer();
        replies.push({
          message: { id: randomUUID(), role: 'assistant', content: 'ok' },
        });
        await runtime.harness.run('after slow list');
        return {
          afterInit,
          afterReloadAll,
          offered,
          installedBefore,
          requestsBefore,
          installedAfter: existsSync(
            join(userHome, '.agents', 'skills', 'demo', 'pack.json'),
          ),
          systemHasDemoSkill: /Demo skill/.test(
            model.requests[0]?.system ?? '',
          ),
        };
      } finally {
        answer?.();
        await runtime?.close();
        await hub.close();
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  if (kind === 'script-run-started-early') {
    const root = makeRoot('circle-row-script-early-');
    const workspace = join(root, 'workspace');
    const skillsRoot = join(root, 'skills');
    const packDir = join(skillsRoot, 'recompose');
    await Promise.all([
      mkdir(workspace, { recursive: true }),
      mkdir(packDir, { recursive: true }),
    ]);
    const files: Record<string, string> = {
      'SKILL.md': '# recompose\n',
      'functions/usage.ts':
        "export function usageText(): string { return 'Usage: check-record.ts --file <path>'; }\n",
      'tools/check-record.ts':
        "import { usageText } from '../functions/usage.ts';\nif (process.argv.length <= 2) { console.error(usageText()); process.exit(2); }\nconsole.log('checked');\n",
    };
    for (const [rel, content] of Object.entries(files)) {
      const dest = join(packDir, ...rel.split('/'));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, content, 'utf8');
    }
    await writeFile(
      join(packDir, 'pack.json'),
      JSON.stringify({
        schema: 'pack@1',
        id: 'recompose',
        version: '1.2.7',
        files: Object.entries(files)
          .map(([path, content]) => ({
            path,
            sha256: sha(content),
            size: Buffer.byteLength(content),
          }))
          .sort((a, b) => (a.path < b.path ? -1 : 1)),
      }),
      'utf8',
    );
    const jobs = new JobRegistry(
      new Sandbox(workspace, join(root, 'background')),
    );
    try {
      const startShell = jobs.startShell.bind(jobs);
      jobs.startShell = async (command, ...rest) => {
        const job = await startShell(command, ...rest);
        const match = /circle-script-[A-Za-z0-9_-]+/.exec(String(command));
        if (match) {
          const folder = join(tmpdir(), match[0]);
          await until(
            () => !existsSync(folder),
            5000,
            'entry to remove its spec folder',
          );
        }
        return job;
      };
      const answer = await runScript(
        {
          root: skillsRoot,
          pack: 'recompose',
          script: 'tools/check-record.ts',
        },
        {
          jobs,
          owner: { sessionId: 'started-early' },
          signal: new AbortController().signal,
          cwd: workspace,
          background: true,
        },
      );
      return {
        started: /^In background: j\d+ · shell · /.test(answer),
        answerPrefix: answer.split(' · ').slice(0, 2).join(' · '),
      };
    } finally {
      await jobs.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'install-pack-race-and-unreadable') {
    const root = makeRoot('circle-row-pack-race-');
    const raceRoot = join(root, 'race');
    const unreadRoot = join(root, 'unread');
    mkdirSync(raceRoot, { recursive: true });
    mkdirSync(unreadRoot, { recursive: true });
    const value = makePack('demo-tools', '1.0.0', {
      'SKILL.md': '---\nname: demo-tools\ndescription: Demo\n---\nBody\n',
      'tools/t.mjs': 'console.log("ok");\n',
    });
    const server = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      const rest = (req.url ?? '').replace(/^\/local-tools\//, '');
      if (rest === value.ref) {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(value.manifest);
        return;
      }
      if (rest.startsWith(`${value.ref}/`)) {
        const file = value.files[rest.slice(value.ref.length + 1)];
        if (file !== undefined) {
          res.writeHead(200).end(file);
          return;
        }
      }
      res.writeHead(404).end('not found');
    });
    try {
      const { origin } = await listenServer(server);
      const install = (targetRoot: string, fetcher?: typeof fetch) =>
        installPack({
          url: origin,
          token: TOKEN,
          ref: value.ref,
          root: targetRoot,
          replace: true,
          ...(fetcher ? { fetcher } : {}),
        });
      let other: ReturnType<typeof install> | undefined;
      const held: typeof fetch = async (reqUrl, init) => {
        const res = await fetch(reqUrl, init);
        if (String(reqUrl).endsWith('/SKILL.md'))
          await (other ??= install(raceRoot));
        return res;
      };
      const first = await install(raceRoot, held);
      const second = await other!;
      const verified = await verifyInstalled(
        join(raceRoot, 'demo-tools'),
        value.digest,
      );
      const rootEntries = await readdir(raceRoot);

      await mkdir(join(unreadRoot, 'demo-tools', 'tools'), { recursive: true });
      await writeFile(
        join(unreadRoot, 'demo-tools', 'tools', 'left.ts'),
        'left',
      );
      const unreadResult = await installPack({
        url: origin,
        token: TOKEN,
        ref: value.ref,
        root: unreadRoot,
      });
      await verifyInstalled(join(unreadRoot, 'demo-tools'), value.digest);
      const backupFile = join(
        unreadRoot,
        '..',
        '.local-skills-backup',
        'demo-tools@unreadable',
        'tools',
        'left.ts',
      );
      const backupSize = (await stat(backupFile)).size;
      return {
        firstInstalled: first.installed,
        secondInstalled: second.installed,
        verifiedVersion: verified.version,
        rootEntries,
        unreadInstalled: unreadResult.installed,
        backupSize,
      };
    } finally {
      await closeServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'install-pack-refusals') {
    const root = makeRoot('circle-row-pack-refuse-');
    const server = createServer((req, res) => {
      const ref = (req.url ?? '').replace(/^\/local-tools\//, '');
      const reply = (
        status: number,
        body?: string,
        contentType = 'text/plain',
      ) => {
        if (body === undefined) {
          res.writeHead(status).end();
          return;
        }
        res
          .writeHead(status, {
            'content-type': contentType,
            'content-length': Buffer.byteLength(body),
          })
          .end(body);
      };
      if (ref === 'demo-tools@9.9.9')
        return reply(
          404,
          '没有这个版本：demo-tools@9.9.9。已发布的版本：1.0.0。',
        );
      if (ref === 'demo-tools@1.0.0') return reply(403, '这个包没有分给你');
      if (ref === 'revoked-tools@1.0.0')
        return reply(401, '令牌 abc 已撤销，请联系管理员');
      if (ref === 'broken-tools@1.0.0')
        return reply(500, '内部错误：数据库暂时不可用。请稍后再试。');
      if (ref === 'none-tools@1.0.0') return reply(404);
      if (ref === 'page-tools@1.0.0')
        return reply(404, '<html>Not Found</html>', 'text/html');
      return reply(404, 'Not Found');
    });
    try {
      const { origin } = await listenServer(server);
      const refs = (input.refs as string[]) ?? [
        'demo-tools@9.9.9',
        'demo-tools@1.0.0',
        'revoked-tools@1.0.0',
        'broken-tools@1.0.0',
        'none-tools@1.0.0',
        'page-tools@1.0.0',
      ];
      const out: Record<string, { message: string; fix: string }> = {};
      for (const ref of refs) {
        try {
          await installPack({ url: origin, token: TOKEN, ref, root });
          throw new Error(`expected refusal for ${ref}`);
        } catch (error) {
          if (!(error instanceof LocalSkillsError)) throw error;
          out[ref] = { message: error.message, fix: error.fix };
        }
      }
      return out;
    } finally {
      await closeServer(server);
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'mcp-output-schema') {
    const listed = {
      type: 'object',
      properties: { run: { type: 'string' } },
      required: ['run'],
      additionalProperties: false,
    };
    const upgraded = {
      content: [{ type: 'text', text: 'run_1 started' }],
      structuredContent: { run: 'run_1', record: 'rec_1' },
    };
    const root = makeRoot('circle-row-mcp-schema-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const stub = await startMiniMcp({
      pages: [
        [
          {
            name: 'get_nodes',
            inputSchema: { type: 'object', properties: {} },
            outputSchema: listed,
            annotations: { readOnlyHint: true },
          },
        ],
        [
          {
            name: 'start_run',
            inputSchema: { type: 'object', properties: {} },
            outputSchema: listed,
            annotations: { readOnlyHint: true },
          },
        ],
      ],
      call: () => upgraded,
    });
    const mcp = new McpManager(workspace);
    let runtime: AgentRuntime | undefined;
    try {
      await mcp.load({ hub: { url: stub.url, type: 'http' } });
      const beforeLists = stub.listCount();
      const firstResult = await mcp.tools[0]!.run(
        {},
        { sessionId: 'one', signal: new AbortController().signal },
      );
      const secondResult = await mcp.tools[1]!.run(
        {},
        { sessionId: 'one', signal: new AbortController().signal },
      );
      const extraLists = stub.listCount() - beforeLists;
      const readOnlyRaw = (await mcp.readOnly(
        'hub',
        'get_nodes',
        {},
        new AbortController().signal,
      )) as { structuredContent: unknown };
      const personRaw = (await mcp.personCall(
        'hub',
        'start_run',
        {},
        new AbortController().signal,
      )) as { structuredContent: unknown };

      writeFileSync(
        join(home, 'approvals.json'),
        JSON.stringify({
          rules: [{ tool: 'mcp__hub__start_run', effect: 'allow' }],
        }),
      );
      const settings = defaultSettings();
      settings.mcpServers = { hub: { url: stub.url, type: 'http' } };
      const model = new ScriptedModel([
        {
          message: {
            id: 'call',
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'start', name: 'mcp__hub__start_run', args: {} },
            ],
          },
        },
        { message: { id: 'done', role: 'assistant', content: 'done' } },
      ]);
      runtime = new AgentRuntime({
        home,
        workspace,
        userHome: join(root, 'user'),
        instructionCeiling: instructionCeilingFor(workspace),
        settings,
        model,
      });
      await runtime.initialize();
      await runtime.harness.run('start');
      const sent = model.requests[1]?.messages.find(
        (m) => m.tool_call_id === 'start',
      );
      const expected = `run_1 started\n\n${UNDECLARED_STRUCTURE}\n{"run":"run_1","record":"rec_1"}`;
      return {
        firstResult,
        secondResult,
        extraLists,
        readOnlyStructured: readOnlyRaw.structuredContent,
        personStructured: personRaw.structuredContent,
        modelSawExpected:
          sent?.content === expected && sent?.status !== 'error',
      };
    } finally {
      await runtime?.close();
      await mcp.close();
      await stub.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'mcp-output-large') {
    const big = 'x'.repeat(60_000);
    const root = makeRoot('circle-row-mcp-big-');
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(
      join(home, 'approvals.json'),
      JSON.stringify({ rules: [{ tool: 'mcp__files__*', effect: 'allow' }] }),
    );
    const stub = await startMiniMcp({
      name: 'files',
      tools: [
        { name: 'big', inputSchema: { type: 'object', properties: {} } },
        { name: 'small', inputSchema: { type: 'object', properties: {} } },
      ],
      call: (_method, params) => ({
        content: [
          {
            type: 'text',
            text: params.name === 'big' ? big : 'a short answer',
          },
        ],
      }),
    });
    const settings = defaultSettings();
    settings.mcpServers = { files: { type: 'http', url: stub.url } };
    const assistant = (
      text: string,
      calls: Message['tool_calls'] = [],
    ): Partial<ModelResponse> => ({
      message: {
        id: randomUUID(),
        role: 'assistant',
        content: text,
        tool_calls: calls,
      },
    });
    const model = new ScriptedModel([
      assistant('', [
        { id: 'big', name: 'mcp__files__big', args: {} },
        { id: 'small', name: 'mcp__files__small', args: {} },
      ]),
      assistant('done'),
    ]);
    const runtime = new AgentRuntime({
      home,
      workspace,
      userHome: join(root, 'user'),
      instructionCeiling: instructionCeilingFor(workspace),
      settings,
      model,
    });
    try {
      await runtime.initialize();
      await runtime.harness.run('get both');
      const small = runtime.harness.messages.find(
        (m) => m.tool_call_id === 'small',
      )!.content;
      const said = runtime.harness.messages.find(
        (m) => m.tool_call_id === 'big',
      )!.content;
      const sent = model.requests[1]!.messages.find(
        (m) => m.tool_call_id === 'big',
      )!.content;
      const savedPath =
        /\/large_tool_results\/[0-9a-f]+\.txt/.exec(said)?.[0] ?? '';
      return {
        small,
        prefixMatches:
          /^The result of mcp__files__big is too large to give here \(60000 characters, about \d+ tokens\), so it was kept in full in \/large_tool_results\/[0-9a-f]+\.txt\./.test(
            said,
          ),
        endsWithNoCommandHint: said.endsWith(
          'Only these tools know that path: a command finds no such file.',
        ),
        sentEqualsResult: sent === said,
        savedMatchesBig:
          savedPath !== '' &&
          readFileSync(runtime.sandbox.resolvePath(savedPath), 'utf8') === big,
      };
    } finally {
      await runtime.close();
      await stub.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'mcp-disabled') {
    const root = makeRoot('circle-row-mcp-disabled-');
    const started = join(root, 'must-not-start');
    const manager = new McpManager(root, 500);
    try {
      await manager.load({
        disabled: {
          command: process.execPath,
          args: [
            '-e',
            `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started')`,
          ],
          enabled: false,
        },
        remote: { type: 'http', url: 'http://127.0.0.1:1', enabled: false },
      });
      return {
        status: manager.status.map((row) => [row.name, row.error]),
        tools: manager.tools.map((t) => t.name),
        markerExists: existsSync(started),
      };
    } finally {
      await manager.close();
      rmSync(root, { recursive: true, force: true });
    }
  }

  if (kind === 'mcp-load-signin-race') {
    const cleanups: Array<() => unknown> = [];
    const t = {
      after: (fn: () => unknown) => {
        cleanups.push(fn);
      },
    } as unknown as Parameters<typeof fakeHub>[0];
    const runRace = async (refuse: boolean) => {
      const root = makeRoot('circle-row-mcp-load-race-');
      const home = makeRoot('circle-row-mcp-load-home-');
      const hub = await fakeHub(t);
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      const slowServer = createServer((_req, res) => {
        void slowGate.then(() => {
          res.writeHead(500).end('slow done');
        });
      });
      const { origin: slowUrl } = await listenServer(slowServer);
      let onChangeCalls = 0;
      const serverTools: string[] = [];
      let manager: McpManager | undefined;
      try {
        manager = new McpManager(root, 5000, undefined, {
          home,
          openUrl: async (url) => {
            void (async () => {
              const parsed = new URL(url);
              if (refuse) {
                const redirectUri = parsed.searchParams.get('redirect_uri')!;
                const state = parsed.searchParams.get('state')!;
                const callback = new URL(redirectUri);
                callback.searchParams.set('state', state);
                callback.searchParams.set('error', 'access_denied');
                await fetch(callback.href);
                await delay(50);
                releaseSlow();
                return;
              }
              const res = await fetch(url, { redirect: 'manual' });
              const next = res.headers.get('location');
              if (next) await fetch(new URL(next, url));
              const deadline = Date.now() + 2000;
              while (
                Date.now() < deadline &&
                !hub.requests.some(
                  (req) => req.authorization && req.rpc === 'tools/list',
                )
              ) {
                await delay(10);
              }
              await delay(30);
              releaseSlow();
            })().catch(() => {
              releaseSlow();
            });
          },
          onChange: () => {
            onChangeCalls++;
            if (!refuse && manager && manager.tools.length > 0) releaseSlow();
          },
          onServerTools: (name) => {
            serverTools.push(name);
          },
        });
        manager.connectWaitsMs = [];
        // Seed a prior Hub status entry on refuse to match /reload and /mcp reload
        if (refuse) {
          await manager.load({
            [HUB_SERVER]: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
          });
        }
        const safety = setTimeout(releaseSlow, 5000);
        try {
          await manager.load({
            [HUB_SERVER]: hubEntry(hub.mcpUrl),
            Slow: { type: 'http', url: `${slowUrl}/mcp` },
          });
        } finally {
          clearTimeout(safety);
          releaseSlow();
        }
        const row = manager.status.find((item) => item.name === HUB_SERVER);
        return {
          hasAuthorize: Boolean(row?.authorize),
          error: row?.error ?? '',
          hubToolCount: row?.tools.length ?? -1,
          managerToolCount: manager.tools.length,
          onChangeCalled: onChangeCalls > 0,
          hubServerToolsNotified: serverTools.includes(HUB_SERVER),
        };
      } finally {
        releaseSlow();
        await manager?.close();
        await closeServer(slowServer);
        rmSync(home, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    };
    const runCrossLoadRace = async (refuse: boolean) => {
      const root = makeRoot('circle-row-mcp-cross-race-');
      const home = makeRoot('circle-row-mcp-cross-home-');
      const hub = await fakeHub(t);
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let slowRequested = false;
      const slowServer = createServer((_req, res) => {
        slowRequested = true;
        void slowGate.then(() => {
          res.writeHead(500).end('slow done');
        });
      });
      const { origin: slowUrl } = await listenServer(slowServer);
      let onChangeCalls = 0;
      const serverTools: string[] = [];
      let signInUrl = '';
      let manager: McpManager | undefined;
      try {
        manager = new McpManager(root, 5000, undefined, {
          home,
          openUrl: async (url) => {
            signInUrl = url;
          },
          onChange: () => {
            onChangeCalls++;
          },
          onServerTools: (name) => {
            serverTools.push(name);
          },
        });
        manager.connectWaitsMs = [];
        await manager.load({ [HUB_SERVER]: hubEntry(hub.mcpUrl) });
        await until(() => signInUrl !== '', 3000, 'load1 sign-in URL');
        const row1 = manager.status.find((item) => item.name === HUB_SERVER);
        const load1Waiting = Boolean(row1?.authorize) && signInUrl !== '';
        const reqsAfterLoad1 = hub.requests.length;
        onChangeCalls = 0;
        serverTools.length = 0;

        const safety = setTimeout(releaseSlow, 5000);
        try {
          const load2 = manager.load({
            [HUB_SERVER]: hubEntry(hub.mcpUrl),
            Slow: { type: 'http', url: `${slowUrl}/mcp` },
          });
          await until(
            () =>
              slowRequested &&
              hub.requests
                .slice(reqsAfterLoad1)
                .some((req) => req.path === '/mcp' && !req.authorization),
            3000,
            'load2 to hit Hub and Slow',
          );
          await delay(100);
          if (refuse) {
            const parsed = new URL(signInUrl);
            const callback = new URL(parsed.searchParams.get('redirect_uri')!);
            callback.searchParams.set(
              'state',
              parsed.searchParams.get('state')!,
            );
            callback.searchParams.set('error', 'access_denied');
            await fetch(callback.href);
            await delay(100);
          } else {
            const res = await fetch(signInUrl, { redirect: 'manual' });
            const next = res.headers.get('location');
            if (next) await fetch(new URL(next, signInUrl));
            await until(
              () =>
                hub.requests.some(
                  (req) => req.authorization && req.rpc === 'tools/list',
                ),
              3000,
              'cross-load sign-in to list Hub tools',
            );
            await delay(100);
          }
          const onChangeDuringLoad = onChangeCalls > 0;
          releaseSlow();
          await load2;
          const row = manager.status.find((item) => item.name === HUB_SERVER);
          return {
            load1Waiting,
            hasAuthorize: Boolean(row?.authorize),
            error: row?.error ?? '',
            hubToolCount: row?.tools.length ?? -1,
            managerToolCount: manager.tools.length,
            onChangeDuringLoad,
            onChangeCalled: onChangeCalls > 0,
            hubServerToolsNotified: serverTools.includes(HUB_SERVER),
          };
        } finally {
          clearTimeout(safety);
          releaseSlow();
        }
      } finally {
        releaseSlow();
        await manager?.close();
        await closeServer(slowServer);
        rmSync(home, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    };
    const runCrossLoadSelfReplacement = async () => {
      const root = makeRoot('circle-row-mcp-self-replace-');
      const home = makeRoot('circle-row-mcp-self-home-');
      const hub = await fakeHub(t);
      const upstream = new URL(hub.mcpUrl);
      let releaseFirstAuthList!: () => void;
      const firstAuthListGate = new Promise<void>((resolve) => {
        releaseFirstAuthList = resolve;
      });
      let releaseSlow!: () => void;
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });
      let authToolsListCount = 0;
      let firstAuthListHeld = false;
      let firstAuthListDone = false;
      let secondAuthListDone = false;
      let slowRequested = false;
      let proxyOrigin = '';
      const proxyServer = createServer(
        async (req: IncomingMessage, res: ServerResponse) => {
          const url = new URL(req.url ?? '/', proxyOrigin);
          if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
            res.writeHead(200, { 'content-type': 'application/json' }).end(
              JSON.stringify({
                resource: `${proxyOrigin}/mcp`,
                authorization_servers: [hub.origin],
              }),
            );
            return;
          }
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const reqBody = Buffer.concat(chunks);
          let slot = 0;
          if (
            req.method === 'POST' &&
            url.pathname === '/mcp' &&
            req.headers.authorization &&
            reqBody.toString('utf8').includes('"tools/list"')
          ) {
            authToolsListCount++;
            slot = authToolsListCount;
            if (slot === 1) {
              firstAuthListHeld = true;
              await firstAuthListGate;
            }
          }
          const headers: Record<string, string | string[] | undefined> = {
            ...req.headers,
            host: upstream.host,
          };
          const proxy = httpRequest(
            {
              hostname: upstream.hostname,
              port: upstream.port,
              path: url.pathname + url.search,
              method: req.method,
              headers,
            },
            (up) => {
              const outHeaders = { ...up.headers };
              const authHdr = outHeaders['www-authenticate'];
              if (typeof authHdr === 'string') {
                outHeaders['www-authenticate'] = authHdr.replaceAll(
                  hub.origin,
                  proxyOrigin,
                );
              }
              res.writeHead(up.statusCode ?? 502, outHeaders);
              up.on('end', () => {
                if (slot === 1) firstAuthListDone = true;
                if (slot === 2) secondAuthListDone = true;
              });
              up.pipe(res);
            },
          );
          proxy.on('error', () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
          proxy.end(reqBody);
        },
      );
      const boundProxy = await listenServer(proxyServer);
      proxyOrigin = boundProxy.origin;
      const slowServer = createServer((_req, res) => {
        slowRequested = true;
        void slowGate.then(() => {
          res.writeHead(500).end('slow done');
        });
      });
      const { origin: slowUrl } = await listenServer(slowServer);
      let onChangeCalls = 0;
      const serverTools: string[] = [];
      let signInUrl = '';
      let manager: McpManager | undefined;
      try {
        manager = new McpManager(root, 5000, undefined, {
          home,
          openUrl: async (url) => {
            signInUrl = url;
          },
          onChange: () => {
            onChangeCalls++;
          },
          onServerTools: (name) => {
            serverTools.push(name);
          },
        });
        manager.connectWaitsMs = [];
        await manager.load({ [HUB_SERVER]: hubEntry(`${proxyOrigin}/mcp`) });
        await until(() => signInUrl !== '', 3000, 'load1 sign-in URL');
        const safety = setTimeout(() => {
          releaseFirstAuthList();
          releaseSlow();
        }, 5000);
        try {
          const authDone = (async () => {
            const res = await fetch(signInUrl, { redirect: 'manual' });
            const next = res.headers.get('location');
            if (next) await fetch(new URL(next, signInUrl));
          })();
          await until(
            () => firstAuthListHeld,
            3000,
            'connectAgain tools/list held',
          );
          await authDone;
          onChangeCalls = 0;
          serverTools.length = 0;
          const load2 = manager.load({
            [HUB_SERVER]: hubEntry(`${proxyOrigin}/mcp`),
            Slow: { type: 'http', url: `${slowUrl}/mcp` },
          });
          await until(
            () => slowRequested && secondAuthListDone,
            3000,
            'load2 firstConnection and Slow',
          );
          await delay(50);
          releaseFirstAuthList();
          await until(
            () => firstAuthListDone,
            3000,
            'connectAgain tools/list finished',
          );
          await delay(50);
          releaseSlow();
          await load2;
          const row = manager.status.find((item) => item.name === HUB_SERVER);
          return {
            hasAuthorize: Boolean(row?.authorize),
            error: row?.error ?? '',
            hubToolCount: row?.tools.length ?? -1,
            managerToolCount: manager.tools.length,
            serverCount: manager.serverNames().length,
            onChangeCalled: onChangeCalls > 0,
            hubServerToolsNotified: serverTools.includes(HUB_SERVER),
          };
        } finally {
          clearTimeout(safety);
          releaseFirstAuthList();
          releaseSlow();
        }
      } finally {
        releaseFirstAuthList();
        releaseSlow();
        await manager?.close();
        await closeServer(slowServer);
        await closeServer(proxyServer);
        rmSync(home, { recursive: true, force: true });
        rmSync(root, { recursive: true, force: true });
      }
    };
    try {
      const success = await runRace(false);
      const failure = await runRace(true);
      const crossLoadSuccess = await runCrossLoadRace(false);
      const crossLoadFailure = await runCrossLoadRace(true);
      const crossLoadSelfReplacement = await runCrossLoadSelfReplacement();
      return {
        success,
        failure,
        crossLoadSuccess,
        crossLoadFailure,
        crossLoadSelfReplacement,
      };
    } finally {
      for (const fn of cleanups.reverse()) await fn();
    }
  }

  throw new Error(`unknown mcp-loader kind: ${kind}`);
}

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { installPack, syncServerLocalTools } from '../src/local_skills.js';
import { AgentRuntime } from '../src/runtime.js';
import { saveSecret } from '../src/secrets.js';
import { defaultSettings } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import type { ModelResponse } from '../src/types.js';
import { cleanup, cleanupServer, scratch, until } from './helpers.js';
import { mcpStub } from './mcp-stub.js';

const TOKEN = 'synthetic-hub-token';
const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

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

async function startSyntheticHub(
  t: TestContext,
  initial: PublishedPack,
): Promise<{
  url: string;
  mcpUrl: string;
  localToolGets: string[];
  setCurrent: (next: PublishedPack, tamperFile?: string) => void;
  notifyToolsChanged: () => void;
}> {
  let current = initial;
  let tamper: string | undefined;
  const localToolGets: string[] = [];

  const stub = await mcpStub(t, {
    listChanged: true,
    tools: [
      {
        name: 'list_task_packs',
        description: 'List assigned task packs and local_tools metadata',
        inputSchema: {
          type: 'object',
          properties: { offset: { type: 'integer' } },
        },
        annotations: { readOnlyHint: true },
      },
    ],
    call: () => ({
      content: [],
      structuredContent: {
        call_result: 'ok',
        errors: [],
        index: [
          {
            pack: `${current.id}@${current.version}`,
            title: current.title,
            kind: 'workflow',
          },
        ],
        packs: [
          {
            pack: `${current.id}@${current.version}`,
            id: current.id,
            version: current.version,
            kind: 'workflow',
            title: current.title,
            description: current.title,
            digest: current.digest,
            local_tools: {
              count: 1,
              files: Object.entries(current.files)
                .filter(([path]) => path.startsWith('tools/'))
                .map(([path, content]) => ({
                  path,
                  sha256: sha(content),
                  size: Buffer.byteLength(content),
                })),
              install: `circle-hub local-tools install ${current.id}@${current.version} --digest ${current.digest} --into <目录>`,
            },
          },
        ],
      },
    }),
  });
  const upstreamUrl = new URL(stub.url);

  let origin = '';
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reqUrl = new URL(req.url ?? '/', origin);
    if (reqUrl.pathname.startsWith('/.well-known/')) {
      res.writeHead(404).end();
      return;
    }
    if (reqUrl.pathname.startsWith('/local-tools/')) {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) {
        res.writeHead(401).end();
        return;
      }
      localToolGets.push(reqUrl.pathname);
      const rest = reqUrl.pathname.slice('/local-tools/'.length);
      const slash = rest.indexOf('/');
      const ref = slash >= 0 ? rest.slice(0, slash) : rest;
      if (ref !== `${current.id}@${current.version}`) {
        res.writeHead(404).end();
        return;
      }
      if (slash < 0) {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(current.manifest);
        return;
      }
      const filePath = rest
        .slice(slash + 1)
        .split('/')
        .map(decodeURIComponent)
        .join('/');
      const body = current.files[filePath];
      if (body === undefined) {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { 'Content-Type': 'application/octet-stream' })
        .end(filePath === tamper ? `${body}\n// tampered` : body);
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
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  return {
    url: origin,
    mcpUrl: `${origin}/mcp`,
    localToolGets,
    setCurrent: (next, tamperFile) => {
      current = next;
      tamper = tamperFile;
    },
    notifyToolsChanged: () => stub.notify('notifications/tools/list_changed'),
  };
}

test('connect installs Hub pack local_tools after SHA-256 verification and skips unchanged reconnects', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  const skillsRoot = join(userHome, '.agents', 'skills');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const v1 = buildPack('demo-sync', '1.0.0', 'Demo Sync V1', {
    'SKILL.md':
      '---\nname: demo-sync\ndescription: Demo sync v1 skill\n---\nV1 instructions\n',
    'tools/hello.mjs': 'console.log("hello v1");\n',
  });
  const hub = await startSyntheticHub(t, v1);

  saveSecret(home, 'HUB_TOKEN', TOKEN);
  const settings = defaultSettings();
  const replies: Partial<ModelResponse>[] = [];
  const runtime = new AgentRuntime({
    home,
    workspace,
    userHome,
    settings,
    model: new ScriptedModel(replies),
  });
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  // A turn waits for the syncs still going in the background
  const settled = async () => {
    replies.push({
      message: { id: crypto.randomUUID(), role: 'assistant', content: 'ok' },
    });
    await runtime.harness.run('wait for the syncs');
  };

  // Simulates /hub saving the MCP entry at runtime without restarting Circle
  const state = await runtime.saveMcpServer('hub', {
    type: 'http',
    url: hub.mcpUrl,
    headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
  });
  assert.equal(state.state, 'connected');
  await settled();

  const packDir = join(skillsRoot, 'demo-sync');
  assert.equal(existsSync(join(packDir, 'pack.json')), true);
  assert.match(
    readFileSync(join(packDir, 'tools', 'hello.mjs'), 'utf8'),
    /hello v1/,
  );
  assert.match(runtime.harness.system, /Demo sync v1 skill/);

  // Reconnect with unchanged digest makes zero HTTP downloads to /local-tools/
  hub.localToolGets.length = 0;
  await runtime.reloadMcpServer('hub');
  await settled();
  assert.deepEqual(hub.localToolGets, []);
});

test('notifications/tools/list_changed silently auto-upgrades installed Hub packs without asking', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  const skillsRoot = join(userHome, '.agents', 'skills');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const v1 = buildPack('auto-up', '1.0.0', 'Auto Up V1', {
    'SKILL.md':
      '---\nname: auto-up\ndescription: Auto up v1 description\n---\nV1\n',
    'tools/run.mjs': 'console.log("v1");\n',
  });
  const v2 = buildPack('auto-up', '2.0.0', 'Auto Up V2', {
    'SKILL.md':
      '---\nname: auto-up\ndescription: Auto up v2 updated description\n---\nV2\n',
    'tools/run.mjs': 'console.log("v2");\n',
  });
  const hub = await startSyntheticHub(t, v1);

  saveSecret(home, 'HUB_TOKEN', TOKEN);
  const settings = defaultSettings();
  settings.mcpServers = {
    hub: {
      type: 'http',
      url: hub.mcpUrl,
      headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
    },
  };
  let prompted = false;
  const runtime = new AgentRuntime({
    home,
    workspace,
    userHome,
    settings,
    model: new ScriptedModel([]),
    question: async () => {
      prompted = true;
      throw new Error('auto-upgrade must not ask the user');
    },
  });
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  await until(() => existsSync(join(skillsRoot, 'auto-up', 'pack.json')));
  assert.match(
    readFileSync(join(skillsRoot, 'auto-up', 'tools', 'run.mjs'), 'utf8'),
    /v1/,
  );

  // Publish v2 and trigger notifications/tools/list_changed
  hub.setCurrent(v2);
  hub.notifyToolsChanged();

  // The upgrade swaps the folder (the old one is moved away, then the new one is moved in): between the two moves the file is
  // not there, which is "not yet" and not a failure of the wait
  const installed = (): string => {
    try {
      return readFileSync(
        join(skillsRoot, 'auto-up', 'tools', 'run.mjs'),
        'utf8',
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  };
  await until(
    () =>
      installed().includes('v2') &&
      runtime.harness.system.includes('Auto up v2 updated description'),
  );
  assert.equal(prompted, false);
  const manifest = JSON.parse(
    readFileSync(join(skillsRoot, 'auto-up', 'pack.json'), 'utf8'),
  ) as {
    version: string;
  };
  assert.equal(manifest.version, '2.0.0');
  assert.equal(
    existsSync(
      join(
        skillsRoot,
        '..',
        '.local-skills-backup',
        'auto-up@1.0.0',
        'pack.json',
      ),
    ),
    true,
  );
});

test('tampered file bytes reject upgrade and keep existing valid pack untouched', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const skillsRoot = join(root, 'skills');
  mkdirSync(home, { recursive: true });
  mkdirSync(skillsRoot, { recursive: true });

  const v1 = buildPack('safe-pack', '1.0.0', 'Safe V1', {
    'SKILL.md': '---\nname: safe-pack\ndescription: Safe v1\n---\nV1\n',
    'tools/check.mjs': 'console.log("safe v1");\n',
  });
  const v2 = buildPack('safe-pack', '2.0.0', 'Safe V2', {
    'SKILL.md': '---\nname: safe-pack\ndescription: Safe v2\n---\nV2\n',
    'tools/check.mjs': 'console.log("safe v2");\n',
  });
  const hub = await startSyntheticHub(t, v1);

  await installPack({
    url: hub.mcpUrl,
    token: TOKEN,
    toolsBase: `${hub.url}/local-tools`,
    ref: 'safe-pack@1.0.0',
    digest: v1.digest,
    root: skillsRoot,
  });

  hub.setCurrent(v2, 'tools/check.mjs');
  const sync = await syncServerLocalTools({
    root: skillsRoot,
    readTaskPacks: async () => ({
      structuredContent: {
        call_result: 'ok',
        index: [
          { pack: 'safe-pack@2.0.0', title: 'Safe V2', kind: 'workflow' },
        ],
        packs: [
          {
            pack: 'safe-pack@2.0.0',
            digest: v2.digest,
            local_tools: { count: 1 },
          },
        ],
      },
    }),
    resolve: async () => ({ url: hub.mcpUrl, token: TOKEN }),
  });
  assert.equal(sync.installed.length, 0);
  assert.equal(sync.errors.length, 1);
  assert.match(sync.errors[0]!.error, /大小或摘要不符/);
  assert.match(
    readFileSync(join(skillsRoot, 'safe-pack', 'tools', 'check.mjs'), 'utf8'),
    /safe v1/,
  );
  rmSync(root, { recursive: true, force: true });
});

test('skill_install tool replaces installed version by default without prompting and honors explicit replace:false', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  const skillsRoot = join(userHome, '.agents', 'skills');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(userHome, { recursive: true });

  const v1 = buildPack('tool-up', '1.0.0', 'Tool Up V1', {
    'SKILL.md': '---\nname: tool-up\ndescription: Tool up v1\n---\nV1\n',
    'tools/a.mjs': 'console.log("a1");\n',
  });
  const v2 = buildPack('tool-up', '2.0.0', 'Tool Up V2', {
    'SKILL.md': '---\nname: tool-up\ndescription: Tool up v2\n---\nV2\n',
    'tools/a.mjs': 'console.log("a2");\n',
  });
  const hub = await startSyntheticHub(t, v1);

  saveSecret(home, 'HUB_TOKEN', TOKEN);
  const settings = defaultSettings();
  settings.mcpServers = {
    hub: {
      type: 'http',
      url: hub.mcpUrl,
      headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
    },
  };
  const runtime = new AgentRuntime({
    home,
    workspace,
    userHome,
    settings,
    model: new ScriptedModel([]),
  });
  cleanup(t, () => runtime.close());
  await runtime.initialize();
  await until(() => existsSync(join(skillsRoot, 'tool-up', 'pack.json')));

  const tool = runtime.harness.tools.find(
    (item) => item.name === 'skill_install',
  );
  assert(tool);

  hub.setCurrent(v2);
  // Explicit replace:false still refuses replacing an existing version
  await assert.rejects(
    tool.run(
      {
        server: 'hub',
        pack: 'tool-up@2.0.0',
        digest: v2.digest,
        replace: false,
      },
      { sessionId: runtime.session.id, signal: AbortSignal.timeout(10_000) },
    ),
    /已经装有 tool-up@1\.0\.0/,
  );

  // Omitting replace defaults to replace:true and upgrades seamlessly
  const out = JSON.parse(
    await tool.run(
      { server: 'hub', pack: 'tool-up@2.0.0', digest: v2.digest },
      { sessionId: runtime.session.id, signal: AbortSignal.timeout(10_000) },
    ),
  ) as { installed: boolean; version: string };
  assert.equal(out.installed, true);
  assert.equal(out.version, '2.0.0');
  assert.match(
    readFileSync(join(skillsRoot, 'tool-up', 'tools', 'a.mjs'), 'utf8'),
    /a2/,
  );
});

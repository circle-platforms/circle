// What the sync of a Hub's local tools does when the Hub does not answer as it should: Circle starts and reloads all the same, with
// the integrations it loads, and the person is told once what was not installed and why. A Hub on loopback that can fail in each
// of the ways a real one does.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AgentRuntime } from '../src/runtime.js';
import { saveSecret } from '../src/secrets.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
} from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import type { ModelResponse } from '../src/types.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';
import { mcpStub } from './mcp-stub.js';

const TOKEN = 'synthetic-hub-token';
const sha = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

/** How the Hub fails: each part is set apart, and a test changes them while Circle runs. */
interface Mode {
  /** The call of its pack list: cut off, never answered, or answered with an error. */
  list?: 'drop' | 'hang' | 'error';
  /** The call of its pack list is answered only once this settles. */
  slow?: Promise<void>;
  /** Its discovery document: an HTTP 500, or a page that is no document. */
  discovery?: 'http500' | 'page';
  /** Its local tools: the pack is not there, or a file does not have the bytes it lists. */
  install?: 'missing' | 'tampered';
}

const FILES: Record<string, string> = {
  'SKILL.md': '---\nname: demo\ndescription: Demo skill\n---\nBody\n',
  'tools/hello.mjs': 'console.log("hello");\n',
};

async function hub(t: TestContext, mode: Mode) {
  const entries = Object.entries(FILES)
    .map(([path, content]) => ({
      path,
      sha256: sha(content),
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = Buffer.from(
    JSON.stringify({
      schema: 'pack@1',
      id: 'demo',
      version: '1.0.0',
      kind: 'workflow',
      title: 'Demo',
      description: 'Demo',
      files: entries,
    }),
  );
  const digest = sha(manifest);
  const stub = await mcpStub(t, {
    tools: [
      {
        name: 'list_task_packs',
        inputSchema: {
          type: 'object',
          properties: { offset: { type: 'integer' } },
        },
        annotations: { readOnlyHint: true },
      },
    ],
    hold: (request) =>
      request.message?.method !== 'tools/call'
        ? undefined
        : mode.list === 'hang'
          ? new Promise(() => {})
          : mode.slow,
    drop: (request) =>
      request.message?.method === 'tools/call' && mode.list === 'drop',
    call: () =>
      mode.list === 'error'
        ? {
            content: [{ type: 'text', text: 'the pack list is not available' }],
            isError: true,
          }
        : {
            content: [],
            structuredContent: {
              call_result: 'ok',
              errors: [],
              index: [{ pack: 'demo@1.0.0', title: 'Demo', kind: 'workflow' }],
              packs: [
                {
                  pack: 'demo@1.0.0',
                  id: 'demo',
                  version: '1.0.0',
                  kind: 'workflow',
                  title: 'Demo',
                  description: 'Demo',
                  digest,
                  local_tools: {
                    count: 1,
                    files: entries.filter((entry) =>
                      entry.path.startsWith('tools/'),
                    ),
                    install: `x --digest ${digest}`,
                  },
                },
              ],
            },
          },
  });
  const upstream = new URL(stub.url);
  let origin = '';
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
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
          .end(manifest);
        return;
      }
      const body = FILES[decodeURIComponent(rest.slice(slash + 1))];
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
  });
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  origin = `http://127.0.0.1:${address.port}`;
  return { mcpUrl: `${origin}/mcp` };
}

/** The limit of an MCP call, short for a test of a Hub that never answers and as shipped otherwise, until the test ends. */
function limitCalls(t: TestContext, short: boolean): void {
  if (!short) return;
  const previous = process.env.CIRCLE_MCP_TIMEOUT;
  process.env.CIRCLE_MCP_TIMEOUT = '3000';
  t.after(() => {
    if (previous === undefined) delete process.env.CIRCLE_MCP_TIMEOUT;
    else process.env.CIRCLE_MCP_TIMEOUT = previous;
  });
}
/** A runtime that has the Hub as its MCP server `hub`, and every notice about local tools it gives, in order. */
async function start(t: TestContext, mode: Mode, begin = true) {
  // Only a Hub that never answers needs the limit of a call to be short; the others fail at once, and a short limit would
  // make connecting a loaded machine's server fail too
  limitCalls(t, mode.list === 'hang');

  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const userHome = join(root, 'user');
  for (const folder of [home, workspace, userHome])
    mkdirSync(folder, { recursive: true });
  const synthetic = await hub(t, mode);
  saveSecret(home, 'HUB_TOKEN', TOKEN);
  const settings = defaultSettings();
  settings.mcpServers = {
    hub: {
      type: 'http',
      url: synthetic.mcpUrl,
      headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
    },
  };
  saveSettings(settings, home);
  const replies: Partial<ModelResponse>[] = [];
  const model = new ScriptedModel(replies);
  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      userHome,
      settings,
      model,
    }),
  );
  cleanup(t, () => runtime.close());
  const notices: string[] = [];
  runtime.bus.subscribe((event) => {
    if (
      event.kind === 'info' &&
      typeof event.payload.local_tools_notice === 'string'
    )
      notices.push(event.payload.local_tools_notice);
  });
  if (begin) await runtime.initialize();
  return {
    runtime,
    model,
    notices,
    /** A turn waits for the syncs that are still going in the background: what they had to say is said when it ends. */
    settled: async () => {
      replies.push({
        message: { id: crypto.randomUUID(), role: 'assistant', content: 'ok' },
      });
      await runtime.harness.run('wait for the syncs');
    },
    installed: () =>
      existsSync(join(userHome, '.agents', 'skills', 'demo', 'pack.json')),
    offered: () =>
      runtime.harness.tools.some(
        (tool) => tool.name === 'mcp__hub__list_task_packs',
      ),
  };
}

const FAILURES: [string, Mode, RegExp][] = [
  [
    'its pack list call is cut off',
    { list: 'drop' },
    /^Local tools of the MCP server "hub" were not installed: the pack list could not be read \(/,
  ],
  [
    'it does not answer its pack list call',
    { list: 'hang' },
    /^Local tools of the MCP server "hub" were not installed: the pack list could not be read \(.*timed out/i,
  ],
  [
    'its pack list answers with an error',
    { list: 'error' },
    /^Local tools of the MCP server "hub" were not installed: the pack list could not be read \(the pack list is not available\)/,
  ],
  [
    'its discovery document is an HTTP 500',
    { discovery: 'http500' },
    /^Local tools of the MCP server "hub" were not installed: demo@1\.0\.0 \(its discovery document could not be read: discovery document unavailable \(HTTP 500\)\)/,
  ],
  [
    'its discovery document is a page, not a document',
    { discovery: 'page' },
    /^Local tools of the MCP server "hub" were not installed: demo@1\.0\.0 \(its discovery document could not be read: discovery document is not JSON\)/,
  ],
  [
    'its pack is not there to download',
    { install: 'missing' },
    /^Local tools of the MCP server "hub" were not installed: demo@1\.0\.0 \(/,
  ],
  [
    'a file of its pack is not what its manifest lists',
    { install: 'tampered' },
    /^Local tools of the MCP server "hub" were not installed: demo@1\.0\.0 \(.*大小或摘要不符/,
  ],
];

for (const [name, mode, said] of FAILURES)
  test(`Circle starts with the integrations it loads when ${name}, and says once what was not installed`, async (t) => {
    const hubbed = await start(t, mode);
    await hubbed.settled();
    // The start went through: the Hub's tools are offered
    assert.ok(
      hubbed.runtime.mcp.isConnected('hub'),
      hubbed.runtime.mcp.describe(),
    );
    assert.ok(hubbed.offered());
    assert.equal(hubbed.installed(), false);
    assert.equal(hubbed.notices.length, 1, hubbed.notices.join('\n'));
    assert.match(hubbed.notices[0]!, said);
  });

test('a reload does not fail when the Hub starts to fail, says what was not installed once, and says it again only after the Hub worked in between', async (t) => {
  const mode: Mode = {};
  const hubbed = await start(t, mode);
  await hubbed.settled();
  assert.equal(hubbed.installed(), true);
  assert.deepEqual(hubbed.notices, []);

  // The Hub starts to answer its pack list with an error: the reload goes through, with the pack as it was, and the person is told
  mode.list = 'error';
  await hubbed.runtime.reloadMcpServer('hub');
  await hubbed.settled();
  assert.equal(hubbed.notices.length, 1, hubbed.notices.join('\n'));
  assert.match(hubbed.notices[0]!, /the pack list could not be read/);
  assert.equal(hubbed.installed(), true);
  assert.ok(hubbed.offered());

  // The same failure again says nothing more
  await hubbed.runtime.reloadMcpServer('hub');
  await hubbed.settled();
  assert.equal(hubbed.notices.length, 1, hubbed.notices.join('\n'));

  // The Hub works, and then fails in another way: that is told, and so would the first be if it came back
  delete mode.list;
  await hubbed.runtime.reloadMcpServer('hub');
  await hubbed.settled();
  assert.equal(hubbed.notices.length, 1, hubbed.notices.join('\n'));
  mode.discovery = 'http500';
  await hubbed.runtime.reloadMcpServer('hub');
  await hubbed.settled();
  assert.equal(hubbed.notices.length, 2, hubbed.notices.join('\n'));
  assert.match(
    hubbed.notices[1]!,
    /discovery document unavailable \(HTTP 500\)/,
  );
  delete mode.discovery;
  mode.list = 'error';
  await hubbed.runtime.reloadMcpServer('hub');
  await hubbed.settled();
  assert.equal(hubbed.notices.length, 3, hubbed.notices.join('\n'));
  assert.match(hubbed.notices[2]!, /the pack list could not be read/);
});

test(
  'a pack list that is slow to come holds neither the start, nor a reload, nor the next command; the turn after it offers what it installed',
  { timeout: 120_000 },
  async (t) => {
    // The limit of an MCP call is longer than the test: a start or a reload that waited for the pack list would not end
    const previous = process.env.CIRCLE_MCP_TIMEOUT;
    process.env.CIRCLE_MCP_TIMEOUT = '600000';
    t.after(() => {
      if (previous === undefined) delete process.env.CIRCLE_MCP_TIMEOUT;
      else process.env.CIRCLE_MCP_TIMEOUT = previous;
    });
    let answer!: () => void;
    const mode: Mode = { slow: new Promise((resolve) => (answer = resolve)) };
    const hubbed = await start(t, mode, false);

    // The start and a reload end once the Hub is connected and its tools are listed, while its pack list is still not answered
    await hubbed.runtime.initialize();
    assert.ok(hubbed.runtime.mcp.isConnected('hub'));
    assert.ok(hubbed.offered());
    await hubbed.runtime.reloadIntegrations();
    assert.ok(hubbed.runtime.mcp.isConnected('hub'));
    assert.ok(hubbed.offered());
    await hubbed.runtime.reloadMcpServer('hub');
    assert.ok(hubbed.offered());
    assert.equal(hubbed.installed(), false);
    assert.equal(hubbed.model.requests.length, 0);

    // The Hub answers: the pack is installed in the background, and the next model request offers its skill
    answer();
    await hubbed.settled();
    assert.equal(hubbed.installed(), true);
    assert.equal(hubbed.model.requests.length, 1);
    assert.match(hubbed.model.requests[0]!.system, /Demo skill/);
  },
);

test(
  'stopping a turn ends its wait for a pack list that is slow to come, and the sync goes on to install the pack',
  { timeout: 60_000 },
  async (t) => {
    // The limit of an MCP call is longer than the test, as above
    const previous = process.env.CIRCLE_MCP_TIMEOUT;
    process.env.CIRCLE_MCP_TIMEOUT = '600000';
    t.after(() => {
      if (previous === undefined) delete process.env.CIRCLE_MCP_TIMEOUT;
      else process.env.CIRCLE_MCP_TIMEOUT = previous;
    });
    let answer!: () => void;
    const mode: Mode = { slow: new Promise((resolve) => (answer = resolve)) };
    const hubbed = await start(t, mode);
    const waiting = (
      hubbed.runtime as unknown as { extensionChangeListeners: Set<unknown> }
    ).extensionChangeListeners;

    // The turn waits for the pack list the Hub holds; stopping the turn ends the wait, and the model is not asked
    const ended = assert.rejects(
      hubbed.runtime.harness.run('first'),
      /Interrupted/,
    );
    await until(() => waiting.size > 0, { label: 'the turn waiting' });
    await hubbed.runtime.harness.cancel();
    await ended;
    assert.equal(waiting.size, 0);
    assert.equal(hubbed.model.requests.length, 0);
    assert.equal(hubbed.installed(), false);

    // The sync was not the turn's: the Hub answers, the pack is installed, and the next request offers its skill
    answer();
    await hubbed.settled();
    assert.equal(hubbed.installed(), true);
    assert.equal(hubbed.model.requests.length, 1);
    assert.match(hubbed.model.requests[0]!.system, /Demo skill/);
  },
);

test('the terminal keeps what was not installed in the conversation, as a line of its own', async (t) => {
  const root = realpathSync.native(scratch(t));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  for (const folder of [home, workspace])
    mkdirSync(folder, { recursive: true });
  const synthetic = await hub(t, { discovery: 'http500' });
  saveSecret(home, 'HUB_TOKEN', TOKEN);
  const settings = defaultSettings();
  settings.mcpServers = {
    hub: {
      type: 'http',
      url: synthetic.mcpUrl,
      headers: { Authorization: 'Bearer ${secret:HUB_TOKEN}' },
    },
  };
  saveSettings(settings, home);
  const app = new SessionApp(workspace, home, loadSettings(home));
  const ui = app as unknown as {
    screen: { render: () => void };
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: NodeJS.Timeout;
    input: { close: () => void };
    views: Map<unknown, { interactions: { close: () => void } }>;
  };
  ui.screen.render = () => {};
  await app.attach({
    workspace,
    home,
    settings: loadSettings(home),
    model: new ScriptedModel([]),
    headless: false,
    integrations: true,
  });
  cleanup(t, async () => {
    ui.off?.();
    ui.offSignals?.();
    if (ui.flashTimer) clearTimeout(ui.flashTimer);
    ui.input.close();
    for (const view of ui.views.values()) view.interactions.close();
    await app.runtime?.close();
  });
  assert.ok(app.runtime?.mcp.isConnected('hub'));
  // The sync goes on in the background after the start
  await until(() =>
    app.state.notices.some((line) => line.startsWith('Local tools')),
  );
  assert.deepEqual(
    app.state.notices.filter((line) => line.startsWith('Local tools')),
    [
      'Local tools of the MCP server "hub" were not installed: demo@1.0.0 (its discovery document could not be read: discovery document unavailable (HTTP 500))',
    ],
  );
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  formatVersionRequirementMessage,
  isCircleVersionOutdated,
  parseMinCircleVersion,
  requirementFromDiscovery,
  requirementFromTaskPacksResult,
  type CircleVersionRequirement,
} from '../src/circle_version_gate.js';
import { runCircleTerminalUpgrade } from '../src/update.js';
import { findHubWithDiscovery } from '../src/hub_connection.js';
import { parseDiscovery } from '../src/server_resolution.js';
import { mcpToolName } from '../src/mcp_config.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, saveSettings, trustFolder } from '../src/settings.js';
import { ScriptedModel } from '../src/testing.js';
import { SessionApp } from '../src/tui/session_app.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  until,
  isolatedRuntimeOptions,
} from './helpers.js';
import { mcpStub } from './mcp-stub.js';

test('parseMinCircleVersion accepts strict semver and rejects ranges or leading zeroes', () => {
  assert.equal(parseMinCircleVersion('1.19.0'), '1.19.0');
  assert.equal(parseMinCircleVersion(' 2.0.10 '), '2.0.10');
  for (const invalid of [
    '',
    '>=1.18.1',
    '^1.18.0',
    '1.18',
    '01.18.1',
    '1.18.1-beta.1',
    null,
    123,
  ]) {
    assert.equal(parseMinCircleVersion(invalid), undefined);
  }
  assert.equal(isCircleVersionOutdated('1.19.0', '1.18.1'), true);
  assert.equal(isCircleVersionOutdated('1.18.1', '1.18.1'), false);
  assert.equal(isCircleVersionOutdated('1.18.0', '1.18.1'), false);
});

test('parseDiscovery and findHubWithDiscovery expose min_circle_version cleanly', async (t) => {
  const origin = 'http://127.0.0.1:7420';
  const discoveryDoc = {
    schema: 'knowledge-sync-discovery@1',
    issuer: origin,
    min_circle_version: '1.20.0',
    sync: {
      versions: [
        {
          version: 'v1',
          base_url: `${origin}/api/sync/v1`,
          capabilities: ['snapshot'],
        },
      ],
    },
    authorization: {
      resource: `${origin}/mcp`,
      resource_metadata: `${origin}/.well-known/oauth-protected-resource/mcp`,
      bearer_methods_supported: ['header'],
    },
    local_tools: {
      base_url: `${origin}/local-tools`,
    },
    mcp: {
      endpoint: `${origin}/mcp`,
      capabilities: {},
    },
  };
  const parsed = parseDiscovery(discoveryDoc, `${origin}/mcp`, true);
  assert.equal(parsed.minCircleVersion, '1.20.0');
  assert.deepEqual(requirementFromDiscovery(parsed, '1.18.1'), {
    currentVersion: '1.18.1',
    requiredVersion: '1.20.0',
    source: 'hub-discovery',
    sourceName: origin,
  });

  const server = createServer((req, res) => {
    if (req.url === '/.well-known/knowledge-sync') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(discoveryDoc).replaceAll(origin, baseUrl));
      return;
    }
    res.writeHead(404).end();
  });
  let baseUrl = '';
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('bad address');
      baseUrl = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
  cleanupServer(t, server);

  const found = await findHubWithDiscovery(baseUrl);
  assert.equal(found.endpoint, `${baseUrl}/mcp`);
  assert.equal(found.minCircleVersion, '1.20.0');
});

test('requirementFromTaskPacksResult selects the highest unsatisfied engines.circle across packs', () => {
  const req = requirementFromTaskPacksResult(
    {
      structuredContent: {
        packs: [
          {
            pack: 'alpha@1.0.0',
            title: 'Alpha',
            engines: { circle: '1.18.1' },
          },
          { pack: 'beta@1.0.0', title: 'Beta', engines: { circle: '1.19.2' } },
          {
            pack: 'gamma@1.0.0',
            title: 'Gamma',
            engines: { circle: '1.21.0' },
          },
        ],
      },
    },
    'Hub',
    '1.18.1',
  );
  assert.deepEqual(req, {
    currentVersion: '1.18.1',
    requiredVersion: '1.21.0',
    source: 'task-pack',
    sourceName: 'Gamma',
  });
  assert.equal(
    requirementFromTaskPacksResult(
      {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              packs: [{ id: 'p', engines: { circle: '1.18.0' } }],
            }),
          },
        ],
      },
      'Hub',
      '1.18.1',
    ),
    undefined,
  );
});

test('AgentRuntime detects min_circle_version on /hub discovery and engines.circle on list_task_packs', async (t) => {
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  const stub = await mcpStub(t, {
    tools: [
      {
        name: 'list_task_packs',
        description: 'list packs',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    get: (path, origin) =>
      path === '/.well-known/knowledge-sync'
        ? {
            schema: 'knowledge-sync-discovery@1',
            issuer: origin,
            min_circle_version: '1.19.0',
            sync: {
              versions: [
                {
                  version: 'v1',
                  base_url: `${origin}/api/sync/v1`,
                  capabilities: ['snapshot'],
                },
              ],
            },
            authorization: {
              resource: `${origin}/mcp`,
              bearer_methods_supported: ['header'],
            },
            local_tools: { base_url: `${origin}/local-tools` },
            mcp: { endpoint: `${origin}/mcp`, capabilities: {} },
          }
        : undefined,
    call: () => ({
      content: [{ type: 'text', text: '1 pack' }],
      structuredContent: {
        packs: [
          {
            pack: 'review@1.0.0',
            title: 'Review Pack',
            engines: { circle: '1.22.0' },
          },
        ],
      },
    }),
  });

  const seen: CircleVersionRequirement[] = [];
  const settings = trustFolder(defaultSettings(), workspace);
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  saveSettings(settings, home);

  const model = new ScriptedModel([
    {
      message: {
        id: 'm1',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'tc1',
            name: mcpToolName('Hub', 'list_task_packs'),
            args: {},
          },
        ],
      },
    },
    { message: { id: 'm2', role: 'assistant', content: 'listed' } },
  ]);

  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      model,
      clientVersion: '1.18.1',
      onVersionRequirement: (req) => {
        seen.push(req);
      },
      approve: async () => 'approve',
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();

  const origin = new URL(stub.url).origin;
  const hubCmd = runtime.extensions.commands().get('hub');
  assert.ok(hubCmd, 'bundled hub extension registered /hub command');
  const notices: string[] = [];
  await hubCmd.handler(origin, {
    workspace,
    toast: (m) => notices.push(m),
    append: (m) => notices.push(m),
    sendUserMessage: () => {},
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.requiredVersion, '1.19.0');
  assert.equal(seen[0]!.currentVersion, '1.18.1');
  assert.ok(
    notices.some((line) => line.includes('1.18.1') && line.includes('1.19.0')),
    `expected version notice in ${JSON.stringify(notices)}`,
  );

  await runtime.harness.run('check packs');
  await until(() => seen.length >= 2);
  assert.equal(seen.length, 2);
  assert.equal(seen[1]!.source, 'task-pack');
  assert.equal(seen[1]!.requiredVersion, '1.22.0');
});

test('SessionApp auto triggers upgrade directly while manual and accept-edits ask confirmation once', async (t) => {
  // The folder goes after the sessions in it are closed: Windows does not remove a folder that holds an open database
  const root = scratch(t, 'circle-session-ver-');

  const setupApp = async (mode: 'auto' | 'manual' | 'accept-edits') => {
    const sub = join(root, mode);
    const home = join(sub, 'home');
    const workspace = join(sub, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const settings = trustFolder(defaultSettings(), workspace);
    settings.default_mode = mode;
    saveSettings(settings, home);

    const app = new SessionApp(workspace, home, settings);
    app.terminal = {
      platform: process.platform,
      write: () => {},
      input: () => {},
      kill: () => {},
    };
    const upgrades: CircleVersionRequirement[] = [];
    app.upgradeRunner = async (req) => {
      upgrades.push(req);
      return {
        status: 'upgraded',
        restartRequired: true,
        message: `Circle updated (was ${req.currentVersion}, required >= ${req.requiredVersion}). Restart Circle to run the new version.`,
      };
    };
    await app.attach({
      home,
      workspace,
      settings,
      model: new ScriptedModel([]),
      clientVersion: '1.18.1',
    });
    cleanup(t, () => app.close());
    return { app, upgrades };
  };

  // 1. auto triggers upgrade directly without card and states restart needed
  const autoCase = await setupApp('auto');
  await autoCase.app.runtime!.checkClientVersionRequirement({
    currentVersion: '1.18.1',
    requiredVersion: '1.20.0',
    source: 'hub-discovery',
    sourceName: 'http://192.0.2.10:7420',
  });
  assert.equal(autoCase.upgrades.length, 1);
  assert.equal(autoCase.app.state.dialog, undefined);
  assert.ok(
    autoCase.app.state.notices.some(
      (n) =>
        n.includes('1.18.1') &&
        n.includes('1.20.0') &&
        n.includes('Restart Circle'),
    ),
  );

  // 2. manual opens confirmation card once; declining leaves upgradeRunner untouched
  const manualDecline = await setupApp('manual');
  const pendingManual =
    manualDecline.app.runtime!.checkClientVersionRequirement({
      currentVersion: '1.18.1',
      requiredVersion: '1.20.0',
      source: 'task-pack',
      sourceName: 'Review Pack',
    });
  await until(() => Boolean(manualDecline.app.state.dialog));
  assert.equal(manualDecline.upgrades.length, 0);
  const feed = (a: SessionApp, seq: string) =>
    (a as unknown as { dataListener: (s: string) => void }).dataListener(seq);
  // Press Escape to decline
  feed(manualDecline.app, '\x1b');
  await pendingManual;
  assert.equal(manualDecline.upgrades.length, 0);
  assert.ok(
    manualDecline.app.state.notices.some(
      (n) =>
        n.includes('1.18.1') &&
        n.includes('1.20.0') &&
        n.includes('circle update'),
    ),
  );

  // 3. accept-edits opens confirmation card once; confirming runs upgrade and notes restart
  const acceptConfirm = await setupApp('accept-edits');
  const pendingAccept =
    acceptConfirm.app.runtime!.checkClientVersionRequirement({
      currentVersion: '1.18.1',
      requiredVersion: '1.21.0',
      source: 'hub-discovery',
      sourceName: 'http://192.0.2.10:7420',
    });
  await until(() => Boolean(acceptConfirm.app.state.dialog));
  assert.equal(acceptConfirm.upgrades.length, 0);
  // Press '1' then Enter or '\r' to select "Update now"
  feed(acceptConfirm.app, '\r');
  await pendingAccept;
  assert.equal(acceptConfirm.upgrades.length, 1);
  assert.ok(
    acceptConfirm.app.state.notices.some(
      (n) =>
        n.includes('1.18.1') &&
        n.includes('1.21.0') &&
        n.includes('Restart Circle'),
    ),
  );
});

test('runCircleTerminalUpgrade calls circle update and fails closed cleanly without unattended binary swap when unmanaged', async () => {
  const req: CircleVersionRequirement = {
    currentVersion: '1.18.1',
    requiredVersion: '1.19.0',
    source: 'hub-discovery',
    sourceName: 'http://192.0.2.10:7420',
  };
  assert.match(
    formatVersionRequirementMessage(req),
    /1\.18\.1.*1\.19\.0.*circle update/,
  );

  const prevPrefix = process.env.CIRCLE_INSTALL_PREFIX;
  delete process.env.CIRCLE_INSTALL_PREFIX;
  try {
    const unmanaged = await runCircleTerminalUpgrade(req);
    assert.equal(unmanaged.status, 'unmanaged');
    assert.equal(unmanaged.restartRequired, true);
    assert.match(unmanaged.message, /1\.18\.1/);
    assert.match(unmanaged.message, /1\.19\.0/);
  } finally {
    if (prevPrefix !== undefined)
      process.env.CIRCLE_INSTALL_PREFIX = prevPrefix;
  }

  let receivedArgs: string[] | undefined;
  const ok = await runCircleTerminalUpgrade(req, {
    update: async (args, out) => {
      receivedArgs = args;
      out.write('updated cleanly\n');
      return 0;
    },
  });
  assert.deepEqual(receivedArgs, []);
  assert.equal(ok.status, 'upgraded');
  assert.equal(ok.restartRequired, true);
  assert.match(ok.message, /Restart Circle/);
});

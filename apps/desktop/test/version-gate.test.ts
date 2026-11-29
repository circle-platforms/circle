import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.ts';
import { mcpToolName } from '../../../src/mcp_config.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import { ScriptedModel } from '../../../src/testing.ts';

async function startSyntheticVersionHub(
  t: { after: (fn: () => void | Promise<void>) => void },
  {
    minCircleVersion,
    packEngineVersion,
  }: { minCircleVersion?: string; packEngineVersion?: string },
) {
  let origin = '';
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/.well-known/knowledge-sync') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          schema: 'knowledge-sync-discovery@1',
          issuer: origin,
          ...(minCircleVersion ? { min_circle_version: minCircleVersion } : {}),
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
        }),
      );
      return;
    }
    if (req.url === '/mcp' && req.method === 'POST') {
      const rpc = JSON.parse(bodyText) as {
        id?: number | string;
        method: string;
        params?: Record<string, unknown>;
      };
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      const reply = (result: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      };
      if (rpc.method === 'initialize') {
        reply({
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'synthetic-hub', version: '0.1.0' },
        });
        return;
      }
      if (rpc.method === 'tools/list') {
        reply({
          tools: [
            {
              name: 'list_task_packs',
              description: 'list packs',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        });
        return;
      }
      if (rpc.method === 'tools/call') {
        reply({
          content: [{ type: 'text', text: '1 pack' }],
          structuredContent: {
            packs: [
              {
                pack: 'deploy@1.0.0',
                title: 'Deploy Pack',
                ...(packEngineVersion
                  ? { engines: { circle: packEngineVersion } }
                  : {}),
              },
            ],
          },
        });
        return;
      }
      reply({});
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('bad address');
      origin = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return origin;
}

test('Desktop RuntimeController surfaces versionRequirement on hub-connect and list_task_packs respecting manual vs auto mode', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'circle-desktop-ver-'));

  const origin = await startSyntheticVersionHub(t, {
    minCircleVersion: '1.20.0',
    packEngineVersion: '1.22.0',
  });

  // 1. manual mode asks confirmation first (status: 'pending') until confirmed
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  saveSettings(trustFolder(defaultSettings(), workspace), home);

  const model = new ScriptedModel([
    {
      message: {
        id: 'm1',
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'c1',
            name: mcpToolName('Hub', 'list_task_packs'),
            args: {},
          },
        ],
      },
    },
    { message: { id: 'm2', role: 'assistant', content: 'done' } },
  ]);

  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model,
    clientVersion: '1.18.1',
    emit: () => {},
  });
  // The folder goes after the controller is closed: Windows does not remove a folder that holds an open database
  t.after(async () => {
    await controller.close();
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  });
  await controller.initialize();

  const sessionId = controller.snapshot().activeSessionId;
  const connectReply = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-connect',
    sessionId,
    payload: { address: origin },
  });
  assert.equal(connectReply.ok, true, connectReply.error);

  let req = controller.snapshot().versionRequirement;
  assert.ok(req);
  assert.equal(req.currentVersion, '1.18.1');
  assert.equal(req.requiredVersion, '1.20.0');
  assert.equal(req.source, 'hub-discovery');
  assert.equal(req.mode, 'manual');
  assert.equal(req.status, 'pending');

  // Confirming updates status -> 'updating'; dismissing hides banner cleanly
  const confirmReply = await controller.dispatch({
    id: randomUUID(),
    name: 'confirm-version-upgrade',
    sessionId,
    payload: {},
  });
  assert.equal(confirmReply.ok, true, confirmReply.error);
  assert.equal(controller.snapshot().versionRequirement?.status, 'updating');

  const dismissReply = await controller.dispatch({
    id: randomUUID(),
    name: 'dismiss-version-requirement',
    sessionId,
    payload: {},
  });
  assert.equal(dismissReply.ok, true, dismissReply.error);
  assert.equal(controller.snapshot().versionRequirement?.status, 'dismissed');

  // 2. Switching to auto and hitting higher pack engines.circle ('1.22.0') enters 'updating' immediately
  await controller.dispatch({
    id: randomUUID(),
    name: 'set-mode',
    sessionId,
    payload: { mode: 'auto' },
  });
  const promptReply = await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    sessionId,
    payload: { text: 'list packs' },
  });
  assert.equal(promptReply.ok, true, promptReply.error);

  const deadline = Date.now() + 5000;
  while (
    controller.snapshot().versionRequirement?.source !== 'task-pack' &&
    Date.now() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 20));
  req = controller.snapshot().versionRequirement;
  assert.ok(req);
  assert.equal(req.currentVersion, '1.18.1');
  assert.equal(req.requiredVersion, '1.22.0');
  assert.equal(req.source, 'task-pack');
  assert.equal(req.mode, 'auto');
  assert.equal(req.status, 'updating');
});

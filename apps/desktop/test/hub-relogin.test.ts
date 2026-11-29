import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RuntimeController } from '../src/runtime-controller.ts';
import { keptFor, mcpAuthPath } from '../../../src/mcp_auth.ts';
import {
  defaultSettings,
  saveSettings,
  trustFolder,
} from '../../../src/settings.ts';
import { ScriptedModel } from '../../../src/testing.ts';

async function startDesktopReloginHub(
  t: { after: (fn: () => void | Promise<void>) => void },
  initialPassword: string,
) {
  let origin = '';
  let expectedPassword = initialPassword;
  const activeTokens = new Set<string>();
  const oauthHits: string[] = [];

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');

    if (url.pathname.startsWith('/oauth/')) oauthHits.push(url.pathname);

    if (url.pathname === '/.well-known/knowledge-sync') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          schema: 'knowledge-sync-discovery@1',
          issuer: origin,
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
          local_tools: { base_url: `${origin}/local-tools` },
          mcp: { endpoint: `${origin}/mcp`, capabilities: {} },
        }),
      );
      return;
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
        }),
      );
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/register') {
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          client_id: 'desktop-relogin-stub',
          redirect_uris: ['http://127.0.0.1:1/callback'],
        }),
      );
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/circle-login/v1') {
      const parsed = JSON.parse(bodyText) as {
        username?: string;
        password?: string;
      };
      if (parsed.password !== expectedPassword) {
        res.writeHead(401, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: 'invalid_credentials',
            message: '用户名或密码错误',
          }),
        );
        return;
      }
      const token = `desktop-tok-${randomUUID()}`;
      activeTokens.add(token);
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          token,
          token_id: `tok_${randomUUID().slice(0, 8)}`,
          username: parsed.username ?? 'alice',
          user_id: 'usr_alice',
          expires_at: new Date(Date.now() + 3600_000).toISOString(),
        }),
      );
      return;
    }
    if (url.pathname === '/mcp') {
      const auth = req.headers.authorization;
      const bearer = auth?.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!bearer || !activeTokens.has(bearer)) {
        res
          .writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end();
        return;
      }
      if (req.method === 'GET' || req.method === 'DELETE') {
        res.writeHead(req.method === 'DELETE' ? 200 : 405).end();
        return;
      }
      const rpc = JSON.parse(bodyText) as { id?: unknown; method?: string };
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      const result =
        rpc.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'hub', version: '0.1.0' },
            }
          : rpc.method === 'tools/list'
            ? {
                tools: [
                  {
                    name: 'list_task_packs',
                    description: 'list',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              }
            : { content: [{ type: 'text', text: 'relogin-ok' }] };
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw Error('bad addr');
      origin = `http://127.0.0.1:${addr.port}`;
      resolve();
    });
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return {
    get origin() {
      return origin;
    },
    get mcpUrl() {
      return `${origin}/mcp`;
    },
    get oauthHits() {
      return oauthHits;
    },
    rotate(nextPassword: string) {
      expectedPassword = nextPassword;
      activeTokens.clear();
    },
  };
}

test('Desktop RuntimeController surfaces login required with prefilled username on 401 and reconnects in place without losing session or history', async (t) => {
  const firstPassword = 'desktop-first-password-never-saved';
  const secondPassword = 'desktop-second-password-never-saved';
  const hub = await startDesktopReloginHub(t, firstPassword);

  const root = await mkdtemp(join(tmpdir(), 'circle-desktop-hub-relogin-'));
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  const initSettings = trustFolder(defaultSettings(), workspace);
  initSettings.default_mode = 'auto';
  saveSettings(initSettings, home);

  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model: new ScriptedModel([
      {
        message: {
          id: 'd1',
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'dt1', name: 'mcp__Hub__list_task_packs', args: {} },
          ],
        },
      },
      {
        message: { id: 'd2', role: 'assistant', content: 'first desktop turn' },
      },
      {
        message: {
          id: 'd3',
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'dt2', name: 'mcp__Hub__list_task_packs', args: {} },
          ],
        },
      },
      {
        message: {
          id: 'd4',
          role: 'assistant',
          content: 'second desktop turn 401',
        },
      },
      {
        message: {
          id: 'd5',
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'dt3', name: 'mcp__Hub__list_task_packs', args: {} },
          ],
        },
      },
      {
        message: {
          id: 'd6',
          role: 'assistant',
          content: 'third desktop turn resumed',
        },
      },
    ]),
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
  const initialSessionId = controller.snapshot().activeSessionId;

  // Sign in cleanly and run a turn in the active conversation
  const login1 = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId: initialSessionId,
    payload: {
      address: hub.origin,
      username: 'alice',
      password: firstPassword,
    },
  });
  assert.equal(login1.ok, true, login1.error);

  const send1 = await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    sessionId: initialSessionId,
    payload: { text: 'hello hub' },
  });
  assert.equal(send1.ok, true, send1.error);
  const waitMessages = async (needle: string) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const s = controller
        .snapshot()
        .sessions.find((row) => row.id === initialSessionId);
      if (s?.messages.some((m) => m.text === needle)) return s;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for message: ${needle}`);
  };
  await waitMessages('first desktop turn');

  // Rotate password / revoke token on Hub -> MCP call hits HTTP 401
  hub.rotate(secondPassword);
  const send2 = await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    sessionId: initialSessionId,
    payload: { text: 'call after revocation' },
  });
  assert.equal(send2.ok, true, send2.error);
  await waitMessages('second desktop turn 401');

  const snap401 = controller.snapshot();
  assert.equal(snap401.activeSessionId, initialSessionId);
  const hubRow401 = snap401.mcp.find((m) => m.name === 'Hub');
  assert.equal(hubRow401?.status, 'login required');
  assert.deepEqual(hubRow401?.loginRequired, { username: 'alice' });
  assert.equal(hubRow401?.signIn, undefined);
  assert.deepEqual(hub.oauthHits, []);
  assert.equal(keptFor(home, hub.mcpUrl).tokens, undefined);
  assert.equal(keptFor(home, hub.mcpUrl).login?.username, 'alice');

  // Re-login in place via `hub-login` WITHOUT re-entering address (prefilled username + new password)
  const relogin = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId: initialSessionId,
    payload: { username: 'alice', password: secondPassword },
  });
  assert.equal(relogin.ok, true, relogin.error);

  const snapAfter = controller.snapshot();
  assert.equal(snapAfter.activeSessionId, initialSessionId);
  const sessionAfter = snapAfter.sessions.find(
    (s) => s.id === initialSessionId,
  );
  assert.ok(
    sessionAfter?.messages.some((m) => m.text === 'first desktop turn'),
  );
  const hubRowAfter = snapAfter.mcp.find((m) => m.name === 'Hub');
  assert.equal(hubRowAfter?.status, 'connected');
  assert.equal(hubRowAfter?.loginRequired, undefined);
  if (process.platform !== 'win32')
    assert.equal((await stat(mcpAuthPath(home))).mode & 0o777, 0o600);
  const rawAuth = await readFile(mcpAuthPath(home), 'utf8');
  assert.equal(rawAuth.includes(firstPassword), false);
  assert.equal(rawAuth.includes(secondPassword), false);

  const send3 = await controller.dispatch({
    id: randomUUID(),
    name: 'prompt',
    sessionId: initialSessionId,
    payload: { text: 'resume tool call' },
  });
  assert.equal(send3.ok, true, send3.error);
  await waitMessages('third desktop turn resumed');
});

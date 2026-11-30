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

async function startDesktopLoginHub(t: {
  after: (fn: () => void | Promise<void>) => void;
}) {
  let origin = '';
  let behavior: 'ok' | 'must_change' | 'disabled' | 'invalid' | 'rate_limit' =
    'ok';
  const validTokens = new Set<string>();
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');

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
          device_authorization_endpoint: `${origin}/oauth/device`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: [
            'authorization_code',
            'refresh_token',
            'urn:ietf:params:oauth:grant-type:device_code',
          ],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/register') {
      res.writeHead(201, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          client_id: 'desktop-oauth-id',
          redirect_uris: ['http://127.0.0.1/callback'],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/device') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          device_code: 'desk-dev-1',
          user_code: 'ABCD-5678',
          verification_uri: `${origin}/oauth/verify`,
          verification_uri_complete: `${origin}/oauth/verify?user_code=ABCD-5678`,
          expires_in: 300,
          interval: 10,
        }),
      );
      return;
    }
    if (url.pathname === '/api/circle-login/v1' && req.method === 'POST') {
      const body = JSON.parse(bodyText) as { username?: string };
      if (behavior === 'must_change') {
        res.writeHead(403, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: 'must_change_password',
            must_change_password: true,
            message: 'Initial password must be changed in browser.',
          }),
        );
        return;
      }
      if (behavior === 'disabled') {
        res.writeHead(403, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: 'account_disabled',
            message: '无权限：这个账号已停用。请联系管理员。',
          }),
        );
        return;
      }
      if (behavior === 'rate_limit') {
        res.writeHead(429, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: 'rate_limited',
            message: 'Rate limited.',
          }),
        );
        return;
      }
      if (behavior === 'invalid') {
        res.writeHead(401, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: 'invalid_credentials',
            message: 'Bad credentials.',
          }),
        );
        return;
      }
      validTokens.add('desktop-member-tok-1');
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          token: 'desktop-member-tok-1',
          token_id: 'dtok-1',
          username: body.username ?? 'alice',
          user_id: 'du-1',
        }),
      );
      return;
    }
    if (url.pathname === '/mcp' && req.method === 'POST') {
      const bearer = (req.headers.authorization ?? '').replace(/^Bearer /i, '');
      if (!validTokens.has(bearer)) {
        res
          .writeHead(401, {
            'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
          })
          .end();
        return;
      }
      const rpc = JSON.parse(bodyText) as { id?: unknown; method: string };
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
            : { content: [{ type: 'text', text: 'ok' }] };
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
    setBehavior: (
      next: 'ok' | 'must_change' | 'disabled' | 'invalid' | 'rate_limit',
    ) => {
      behavior = next;
    },
  };
}

test('Desktop RuntimeController hub-login connects Hub with 0600 mcp-auth and falls back to OAuth on must_change_password', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'circle-desktop-hub-login-'));
  const hub = await startDesktopLoginHub(t);
  const password = 'desktop-password-never-persisted';

  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  await mkdir(home, { recursive: true });
  await mkdir(workspace, { recursive: true });
  saveSettings(trustFolder(defaultSettings(), workspace), home);

  const controller = new RuntimeController({
    home,
    workspace,
    userHome: home,
    model: new ScriptedModel([]),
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

  // Error cases never store credentials or password
  hub.setBehavior('disabled');
  const disabledReply = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId,
    payload: { address: hub.origin, username: 'alice', password },
  });
  assert.equal(disabledReply.ok, false);
  assert.equal(disabledReply.error, '无权限：这个账号已停用。请联系管理员。');

  hub.setBehavior('invalid');
  const badReply = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId,
    payload: { address: hub.origin, username: 'alice', password },
  });
  assert.equal(badReply.ok, false);
  assert.equal(badReply.error?.includes(password), false);

  hub.setBehavior('rate_limit');
  const rateReply = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId,
    payload: { address: hub.origin, username: 'alice', password },
  });
  assert.equal(rateReply.ok, false);
  assert.match(rateReply.error ?? '', /Rate limited/);

  // must_change_password falls back to existing webpage OAuth flow cleanly
  hub.setBehavior('must_change');
  const changeReply = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId,
    payload: { address: hub.origin, username: 'alice', password },
  });
  assert.equal(changeReply.ok, true, changeReply.error);
  const changeData = changeReply.data as {
    mustChangePassword?: boolean;
    signIn?: { url: string; code?: string };
  };
  assert.equal(changeData.mustChangePassword, true);
  assert.equal(keptFor(home, hub.mcpUrl).tokens, undefined);
  assert.ok(
    controller.snapshot().mcp.find((m) => m.name === 'Hub')?.signIn,
    'Hub enters OAuth sign-in state when must_change_password triggers fallback',
  );

  // Successful login issues bearer token, connects MCP, saves 0600 without password
  hub.setBehavior('ok');
  const okReply = await controller.dispatch({
    id: randomUUID(),
    name: 'hub-login',
    sessionId,
    payload: { address: hub.origin, username: 'alice', password },
  });
  assert.equal(okReply.ok, true, okReply.error);
  const mcpRow = controller.snapshot().mcp.find((m) => m.name === 'Hub');
  assert.equal(mcpRow?.status, 'connected');
  // The mode of a file is a POSIX matter
  if (process.platform !== 'win32')
    assert.equal((await stat(mcpAuthPath(home))).mode & 0o777, 0o600);
  const authContent = await readFile(mcpAuthPath(home), 'utf8');
  assert.equal(authContent.includes(password), false);
  assert.equal(keptFor(home, hub.mcpUrl).login?.username, 'alice');
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  HUB_SERVER,
  HubLoginError,
  loginToHub,
} from '../src/hub_connection.js';
import { mcpToolName } from '../src/mcp_config.js';
import {
  clearPluginLoginTokens,
  keptFor,
  mcpAuthPath,
  pluginLoginAccount,
  savePluginLoginTokens,
} from '../src/mcp_auth.js';
import { AgentRuntime } from '../src/runtime.js';
import { defaultSettings, saveSettings, trustFolder } from '../src/settings.js';
import { submitAnswer } from '../src/secret_prompt.js';
import { ScriptedModel } from '../src/testing.js';
import {
  cleanup,
  cleanupServer,
  scratch,
  isolatedRuntimeOptions,
} from './helpers.js';

interface LoginStubOptions {
  validTokens?: Set<string>;
  onLogin?: (body: {
    username?: string;
    password?: string;
    label?: string;
  }) => { status: number; body: Record<string, unknown> };
  onMcpCall?: (
    bearer: string,
    method: string,
  ) => {
    status: number;
    result?: unknown;
  };
}

async function startHubLoginStub(
  t: { after: (fn: () => void | Promise<void>) => void },
  options: LoginStubOptions,
) {
  let origin = '';
  const validTokens = options.validTokens ?? new Set<string>();
  const loginBodies: Array<{
    username?: string;
    password?: string;
    label?: string;
  }> = [];
  const authRequests: URL[] = [];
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
          client_id: 'hub-oauth-client',
          redirect_uris: ['http://127.0.0.1/callback'],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/device') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          device_code: 'dev-code-1',
          user_code: 'WXYZ-1234',
          verification_uri: `${origin}/oauth/verify`,
          verification_uri_complete: `${origin}/oauth/verify?user_code=WXYZ-1234`,
          expires_in: 300,
          interval: 10,
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/authorize') {
      authRequests.push(url);
      res.writeHead(200, { 'content-type': 'text/html' }).end('<p>login</p>');
      return;
    }
    if (url.pathname === '/api/circle-login/v1' && req.method === 'POST') {
      const parsed = JSON.parse(bodyText) as {
        username?: string;
        password?: string;
        label?: string;
      };
      loginBodies.push(parsed);
      const reply = options.onLogin
        ? options.onLogin(parsed)
        : {
            status: 401,
            body: { error: 'invalid_credentials', message: 'bad' },
          };
      if (reply.status === 200 && typeof reply.body.token === 'string') {
        validTokens.add(reply.body.token);
      }
      res
        .writeHead(reply.status, { 'content-type': 'application/json' })
        .end(JSON.stringify(reply.body));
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
      const custom = options.onMcpCall?.(bearer, rpc.method);
      if (custom && custom.status !== 200) {
        res.writeHead(custom.status).end();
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
                    description: 'list packs',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              }
            : (custom?.result ?? { content: [{ type: 'text', text: 'ok' }] });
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
  cleanupServer(t, server);
  return {
    get origin() {
      return origin;
    },
    get mcpUrl() {
      return `${origin}/mcp`;
    },
    loginBodies,
    authRequests,
    validTokens,
  };
}

test('loginToHub handles 200, 403 must_change_password, 403 account_disabled, 401, and 429 cleanly', async (t) => {
  const password = 's3cr3t-password-never-stored';
  let mode: 'ok' | 'must_change' | 'disabled' | 'bad_creds' | 'rate_limited' =
    'ok';

  const stub = await startHubLoginStub(t, {
    onLogin: (body) => {
      if (mode === 'ok') {
        return {
          status: 200,
          body: {
            token: 'hub-member-tok-1',
            token_id: 'tok-id-1',
            username: body.username ?? 'alice',
            user_id: 'u-1',
            expires_at: '2027-01-01T00:00:00.000Z',
          },
        };
      }
      if (mode === 'must_change') {
        return {
          status: 403,
          body: {
            error: 'must_change_password',
            must_change_password: true,
            message: 'Initial password must be changed on webpage.',
          },
        };
      }
      if (mode === 'disabled') {
        return {
          status: 403,
          body: {
            error: 'account_disabled',
            message: '无权限：这个账号已停用。请联系管理员。',
          },
        };
      }
      if (mode === 'rate_limited') {
        return {
          status: 429,
          body: { error: 'rate_limited', message: 'Too many failed logins.' },
        };
      }
      return {
        status: 401,
        body: {
          error: 'invalid_credentials',
          message: 'Invalid user name or password.',
        },
      };
    },
  });

  // 1. 200 success + 0600 storage without password
  const ok = await loginToHub({
    addressOrEndpoint: stub.origin,
    username: 'alice',
    password,
    label: 'Circle test device',
  });
  assert.equal(ok.kind, 'authenticated');
  assert.equal(ok.session.token, 'hub-member-tok-1');
  assert.equal(ok.session.username, 'alice');
  assert.equal(stub.loginBodies[0]?.label, 'Circle test device');

  const home = scratch(t);
  savePluginLoginTokens(home, stub.mcpUrl, ok.session);
  // The mode of a file is a POSIX matter; on Windows the file is kept by the person's own profile folder
  if (process.platform !== 'win32')
    assert.equal(statSync(mcpAuthPath(home)).mode & 0o777, 0o600);
  const rawAuth = readFileSync(mcpAuthPath(home), 'utf8');
  assert.equal(rawAuth.includes(password), false);
  assert.equal(
    keptFor(home, stub.mcpUrl).tokens?.access_token,
    'hub-member-tok-1',
  );
  assert.equal(pluginLoginAccount(home, stub.mcpUrl)?.username, 'alice');

  // Clearing expired token preserves remembered username for 07-3
  const keptLogin = clearPluginLoginTokens(home, stub.mcpUrl);
  assert.equal(keptLogin?.username, 'alice');
  assert.equal(keptFor(home, stub.mcpUrl).tokens, undefined);

  // 2. must_change_password returns distinct outcome without saving tokens
  mode = 'must_change';
  const mcpOutcome = await loginToHub({
    addressOrEndpoint: stub.mcpUrl,
    username: 'bob',
    password,
  });
  assert.equal(mcpOutcome.kind, 'must_change_password');
  assert.match(mcpOutcome.message, /webpage/);

  // 3. account_disabled preserves exact Chinese wording
  mode = 'disabled';
  await assert.rejects(
    loginToHub({ addressOrEndpoint: stub.origin, username: 'eve', password }),
    (err: unknown) =>
      err instanceof HubLoginError &&
      err.code === 'account_disabled' &&
      err.message === '无权限：这个账号已停用。请联系管理员。' &&
      !err.message.includes(password),
  );

  // 4. invalid_credentials
  mode = 'bad_creds';
  await assert.rejects(
    loginToHub({ addressOrEndpoint: stub.origin, username: 'alice', password }),
    (err: unknown) =>
      err instanceof HubLoginError &&
      err.code === 'invalid_credentials' &&
      !err.message.includes(password),
  );

  // 5. rate_limited
  mode = 'rate_limited';
  await assert.rejects(
    loginToHub({ addressOrEndpoint: stub.origin, username: 'alice', password }),
    (err: unknown) =>
      err instanceof HubLoginError &&
      err.code === 'rate_limited' &&
      !err.message.includes(password),
  );
});

test('/hub login connects with direct token and falls back to OAuth on must_change_password without saving password', async (t) => {
  const password = 'super-secret-terminal-pass';
  let forceChange = false;
  const stub = await startHubLoginStub(t, {
    onLogin: (body) =>
      forceChange
        ? {
            status: 403,
            body: {
              error: 'must_change_password',
              must_change_password: true,
              message: 'Change initial password on Hub page first.',
            },
          }
        : {
            status: 200,
            body: {
              token: 'term-tok-1',
              token_id: 'tt1',
              username: body.username ?? 'alice',
              user_id: 'u1',
            },
          },
  });

  // Case A: direct success via /hub login
  {
    const root = scratch(t);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const settings = trustFolder(defaultSettings(), workspace);
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    saveSettings(settings, home);

    const answers = ['alice', password];
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings,
        model: new ScriptedModel([
          {
            message: {
              id: 'm1',
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'tc1',
                  name: mcpToolName(HUB_SERVER, 'list_task_packs'),
                  args: {},
                },
              ],
            },
          },
          { message: { id: 'm2', role: 'assistant', content: 'done' } },
        ]),
        approve: async () => 'approve',
        secret: async (req) => {
          const next = answers.shift();
          assert.ok(next !== undefined, `unexpected prompt: ${req.question}`);
          await submitAnswer(home, req.id, next);
        },
      }),
    );
    cleanup(t, () => runtime.close());
    await runtime.initialize();

    const notices: string[] = [];
    await runtime.extensions
      .commands()
      .get('hub')!
      .handler(`login ${stub.origin}`, {
        workspace,
        toast: (m) => notices.push(m),
        append: (m) => notices.push(m),
        sendUserMessage: () => {},
      });

    assert.ok(
      notices.some((line) => line.includes(`Hub connected: ${stub.mcpUrl}`)),
      notices.join('\n'),
    );
    assert.equal(
      readFileSync(mcpAuthPath(home), 'utf8').includes(password),
      false,
    );
    assert.equal(notices.join('\n').includes(password), false);

    await runtime.harness.run('list');
    assert.equal(
      runtime.harness.messages.some(
        (m) => m.role === 'tool' && m.content.includes('ok'),
      ),
      true,
    );
  }

  // Case B: must_change_password falls back to existing OAuth flow without storing token
  {
    forceChange = true;
    const root = scratch(t);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const settings = trustFolder(defaultSettings(), workspace);
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    saveSettings(settings, home);

    const answers = ['bob', password];
    const openedUrls: string[] = [];
    let notifyOpened!: (url: string) => void;
    const urlOpened = new Promise<string>((resolve) => {
      notifyOpened = resolve;
    });
    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings,
        model: new ScriptedModel([]),
        openUrl: async (url) => {
          openedUrls.push(url);
          notifyOpened(url);
        },
        secret: async (req) => {
          const next = answers.shift();
          assert.ok(next !== undefined);
          await submitAnswer(home, req.id, next);
        },
      }),
    );
    cleanup(t, () => runtime.close());
    await runtime.initialize();

    const notices: string[] = [];
    await runtime.extensions
      .commands()
      .get('hub')!
      .handler(`login ${stub.origin}`, {
        workspace,
        toast: (m) => notices.push(m),
        append: (m) => notices.push(m),
        sendUserMessage: () => {},
      });

    assert.ok(
      notices.some((line) => line.includes('Change initial password')),
      notices.join('\n'),
    );
    assert.ok(
      notices.some((line) => line.includes('Sign in on this page')),
      notices.join('\n'),
    );
    assert.equal(keptFor(home, stub.mcpUrl).tokens, undefined);
    await Promise.race([
      urlOpened,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('timed out waiting for openUrl')),
          3000,
        ),
      ),
    ]);
    assert.ok(openedUrls.length > 0);
  }
});

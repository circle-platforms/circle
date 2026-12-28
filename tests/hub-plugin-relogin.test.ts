import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentRuntime } from '../src/runtime.js';
import { SessionApp } from '../src/tui/session_app.js';
import { keptFor, mcpAuthPath } from '../src/mcp_auth.js';
import {
  PLUGIN_LOGIN_REQUIRED,
  REAUTHORIZATION_REQUIRED,
} from '../src/mcp_loader.js';
import {
  defaultSettings,
  loadSettings,
  saveSettings,
  trustFolder,
} from '../src/settings.js';
import { submitAnswer } from '../src/secret_prompt.js';
import { ScriptedModel } from '../src/testing.js';
import { cleanup, scratch, until, isolatedRuntimeOptions } from './helpers.js';

async function startReloginHubStub(
  t: Parameters<typeof scratch>[0],
  initialPassword: string,
) {
  let origin = '';
  let expectedPassword = initialPassword;
  const activeTokens = new Set<string>();
  const oauthCalls: string[] = [];
  const toolCalls: string[] = [];

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');

    if (
      url.pathname.startsWith('/oauth/') ||
      url.pathname === '/oauth/authorize'
    ) {
      oauthCalls.push(`${req.method ?? 'GET'} ${url.pathname}`);
    }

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
          client_id: 'circle-relogin-stub',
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
      const token = `member-token-${randomUUID()}`;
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
      const rpc = JSON.parse(bodyText) as {
        id?: unknown;
        method?: string;
        params?: { name?: string };
      };
      if (rpc.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (rpc.method === 'tools/call') {
        toolCalls.push(String(rpc.params?.name ?? ''));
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
                    name: 'echo_pack',
                    description: 'echo',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
              }
            : {
                content: [{ type: 'text', text: `ok:${bearer.slice(0, 16)}` }],
              };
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
  cleanup(
    t,
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );

  return {
    get origin() {
      return origin;
    },
    get mcpUrl() {
      return `${origin}/mcp`;
    },
    get oauthCalls() {
      return oauthCalls;
    },
    get toolCalls() {
      return toolCalls;
    },
    rotatePasswordAndRevokeAll(nextPassword: string) {
      expectedPassword = nextPassword;
      activeTokens.clear();
    },
  };
}

test('401 on MCP tool call keeps session, prefills username for password-only /hub login, and resumes without OAuth', async (t) => {
  const firstPassword = 'first-secret-never-saved';
  const secondPassword = 'second-secret-never-saved';
  const stub = await startReloginHubStub(t, firstPassword);
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  const settings = trustFolder(defaultSettings(), workspace);
  settings.extensions = { ...settings.extensions, hub: { enabled: true } };
  saveSettings(settings, home);

  const secretQuestions: string[] = [];
  const answers = ['alice', firstPassword, secondPassword];
  const openedUrls: string[] = [];
  let statusEvents = 0;

  const runtime = new AgentRuntime(
    isolatedRuntimeOptions(t, {
      home,
      workspace,
      settings,
      approve: async () => 'approve',
      onMcpStatus: () => {
        statusEvents++;
      },
      openUrl: async (url) => {
        openedUrls.push(url);
      },
      secret: async (req) => {
        secretQuestions.push(req.question);
        const next = answers.shift();
        assert.ok(
          next !== undefined,
          `unexpected secret question: ${req.question}`,
        );
        await submitAnswer(home, req.id, next);
      },
      model: new ScriptedModel([
        // Turn 1: initial Hub call succeeds
        {
          message: {
            id: 'm1',
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc1', name: 'mcp__Hub__echo_pack', args: {} }],
          },
        },
        { message: { id: 'm2', role: 'assistant', content: 'turn 1 done' } },
        // Turn 2: Hub token revoked -> 401 -> surfaces clear re-login error cleanly without resetting session
        {
          message: {
            id: 'm3',
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc2', name: 'mcp__Hub__echo_pack', args: {} }],
          },
        },
        {
          message: {
            id: 'm4',
            role: 'assistant',
            content: 'turn 2 paused for login',
          },
        },
        // Turn 3: after password-only re-login, succeeds on the SAME session
        {
          message: {
            id: 'm5',
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc3', name: 'mcp__Hub__echo_pack', args: {} }],
          },
        },
        {
          message: {
            id: 'm6',
            role: 'assistant',
            content: 'turn 3 resumed cleanly',
          },
        },
      ]),
    }),
  );
  cleanup(t, () => runtime.close());
  await runtime.initialize();

  const notices: string[] = [];
  const commandContext = {
    workspace,
    toast: (m: string) => notices.push(m),
    append: (m: string) => notices.push(m),
    sendUserMessage: () => {},
  };

  // Initial login asks username + password
  await runtime.extensions
    .commands()
    .get('hub')!
    .handler(`login ${stub.origin}`, commandContext);
  assert.equal(secretQuestions.length, 2);

  await runtime.harness.run('first run');
  const sessionIdBefore401 = runtime.session.id;
  const messagesBefore401 = runtime.harness.messages.map((m) => m.id);
  assert.ok(messagesBefore401.length >= 4);

  // Admin/user changes password on Hub -> old bearer token immediately returns 401
  stub.rotatePasswordAndRevokeAll(secondPassword);
  const eventsBefore401 = statusEvents;
  await runtime.harness.run('second run hits 401');

  assert.equal(runtime.session.id, sessionIdBefore401);
  for (const id of messagesBefore401) {
    assert.ok(
      runtime.harness.messages.some((m) => m.id === id),
      'existing conversation messages remain intact across 401',
    );
  }
  assert.ok(
    statusEvents > eventsBefore401,
    'onMcpStatus notifies listeners on 401',
  );
  const status401 = runtime.mcp.status.find((s) => s.name === 'Hub');
  assert.equal(status401?.error, PLUGIN_LOGIN_REQUIRED);
  assert.deepEqual(status401?.loginRequired, { username: 'alice' });
  assert.equal(status401?.authorize, undefined);
  assert.deepEqual(
    openedUrls,
    [],
    '401 on plugin-login account never opens OAuth browser',
  );
  assert.equal(keptFor(home, stub.mcpUrl).tokens, undefined);
  assert.equal(keptFor(home, stub.mcpUrl).login?.username, 'alice');

  // Re-login in place: `/hub login` omits address and asks ONLY password for remembered alice
  secretQuestions.length = 0;
  await runtime.extensions
    .commands()
    .get('hub')!
    .handler('login', commandContext);
  assert.equal(secretQuestions.length, 1);
  assert.match(secretQuestions[0]!, /alice/);
  assert.equal(answers.length, 0);

  // Session ID and all previous messages are preserved
  assert.equal(runtime.session.id, sessionIdBefore401);
  for (const id of messagesBefore401) {
    assert.ok(runtime.harness.messages.some((m) => m.id === id));
  }
  const statusAfterRelogin = runtime.mcp.status.find((s) => s.name === 'Hub');
  assert.equal(statusAfterRelogin?.error, '');
  assert.equal(statusAfterRelogin?.loginRequired, undefined);
  assert.ok(statusAfterRelogin?.tools.includes('mcp__Hub__echo_pack'));

  // File permissions stay 0600 and neither password appears anywhere on disk or notices
  if (process.platform !== 'win32')
    assert.equal(statSync(mcpAuthPath(home)).mode & 0o777, 0o600);
  const authRaw = readFileSync(mcpAuthPath(home), 'utf8');
  assert.equal(authRaw.includes(firstPassword), false);
  assert.equal(authRaw.includes(secondPassword), false);
  assert.equal(notices.join('\n').includes(secondPassword), false);

  await runtime.harness.run('third run after re-login');
  assert.equal(runtime.session.id, sessionIdBefore401);
  assert.ok(
    runtime.harness.messages.some(
      (m) => m.role === 'assistant' && m.content === 'turn 3 resumed cleanly',
    ),
  );
  assert.equal(stub.toolCalls.length, 2);
});

test('SessionApp connect-time 401 prompts password-only SecretCard with prefilled username and preserves session', async (t) => {
  const firstPassword = 'tui-first-secret-never-saved';
  const secondPassword = 'tui-second-secret-never-saved';
  const stub = await startReloginHubStub(t, firstPassword);
  const root = scratch(t);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });

  // Connect once cleanly and persist a conversation turn before shutting down
  let sessionId = '';
  {
    const settings = trustFolder(defaultSettings(), workspace);
    settings.default_mode = 'auto';
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    saveSettings(settings, home);
    const answers = ['alice', firstPassword];
    const rt = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        home,
        workspace,
        settings,
        model: new ScriptedModel([
          {
            message: {
              id: 's1',
              role: 'assistant',
              content: 'remembered earlier turn',
            },
          },
        ]),
        secret: async (req) => {
          await submitAnswer(home, req.id, answers.shift()!);
        },
      }),
    );
    await rt.initialize();
    await rt.extensions
      .commands()
      .get('hub')!
      .handler(`login ${stub.origin}`, {
        workspace,
        toast: () => {},
        append: () => {},
        sendUserMessage: () => {},
      });
    await rt.harness.run('earlier prompt');
    sessionId = rt.session.id;
    await rt.close();
  }

  // Revoke token before reopening the session in SessionApp
  stub.rotatePasswordAndRevokeAll(secondPassword);
  const savedSettings = loadSettings(home);
  const app = new SessionApp(workspace, home, savedSettings);
  const ui = app as unknown as {
    screen: { render: () => void };
    handle: (ev: { type: 'key'; key: string; char: string }) => void;
    off?: () => void;
    offSignals?: () => void;
    flashTimer?: NodeJS.Timeout;
    input: { close: () => void };
    views: Map<unknown, { interactions: { close: () => void } }>;
  };
  ui.screen.render = () => {};
  const model = new ScriptedModel([
    {
      message: {
        id: 's2',
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'tc-tui', name: 'mcp__Hub__echo_pack', args: {} }],
      },
    },
    { message: { id: 's3', role: 'assistant', content: 'tui resumed ok' } },
  ]);
  await app.attach({
    workspace,
    home,
    settings: savedSettings,
    session: sessionId,
    model,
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

  // Connect-time 401 should immediately raise SecretCard with prefilled alice and ask only password
  await until(() => Boolean(app.state.dialog));
  assert.equal(app.state.dialog?.title, 'secret');
  assert.equal(app.state.dialog?.masked, true);
  assert.match(app.state.dialog?.body ?? '', /alice/);
  assert.equal(stub.oauthCalls.length, 0);

  for (const ch of secondPassword) {
    ui.handle({ type: 'key', key: ch, char: ch });
  }
  await delay(10);
  ui.handle({ type: 'key', key: 'enter', char: '' });

  await until(
    () =>
      !app.state.dialog &&
      app.runtime?.mcp.status.find((s) => s.name === 'Hub')?.error === '',
  );
  assert.equal(app.runtime?.session.id, sessionId);
  assert.ok(
    app.runtime?.harness.messages.some(
      (m) => m.role === 'assistant' && m.content === 'remembered earlier turn',
    ),
  );
  assert.equal(
    readFileSync(mcpAuthPath(home), 'utf8').includes(secondPassword),
    false,
  );

  await app.submit('run hub tool now');
  assert.equal(app.runtime?.session.id, sessionId);
  assert.ok(
    app.runtime?.harness.messages.some(
      (m) => m.role === 'assistant' && m.content === 'tui resumed ok',
    ),
  );
});

test('browser OAuth 401 sets REAUTHORIZATION_REQUIRED in /mcp and /mcp reconnect re-authenticates without losing session (with and without refresh_token)', async (t) => {
  for (const withRefreshToken of [false, true] as const) {
    let origin = '';
    const activeTokens = new Set<string>();
    const activeRefreshTokens = new Set<string>();
    const challenges = new Map<
      string,
      { challenge: string; redirect: string }
    >();
    const openedUrls: string[] = [];
    let followBrowser = true;
    let issued = 0;

    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url ?? '/', origin || 'http://127.0.0.1');
      const json = (status: number, payload: unknown, headers = {}) =>
        res
          .writeHead(status, { 'content-type': 'application/json', ...headers })
          .end(JSON.stringify(payload));

      if (url.pathname === '/.well-known/knowledge-sync') {
        return json(200, {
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
        });
      }
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
        return json(200, {
          resource: `${origin}/mcp`,
          authorization_servers: [origin],
          bearer_methods_supported: ['header'],
        });
      }
      if (url.pathname === '/.well-known/oauth-authorization-server') {
        return json(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          grant_types_supported: withRefreshToken
            ? ['authorization_code', 'refresh_token']
            : ['authorization_code'],
          token_endpoint_auth_methods_supported: ['none'],
        });
      }
      if (url.pathname === '/oauth/register') {
        const meta = JSON.parse(body) as Record<string, unknown>;
        return json(201, {
          ...meta,
          client_id: 'circle-oauth-relogin',
          token_endpoint_auth_method: 'none',
        });
      }
      if (url.pathname === '/oauth/authorize') {
        const redirect = url.searchParams.get('redirect_uri')!;
        const code = `code-${++issued}`;
        challenges.set(code, {
          challenge: url.searchParams.get('code_challenge')!,
          redirect,
        });
        const back = new URL(redirect);
        back.searchParams.set('code', code);
        back.searchParams.set('state', url.searchParams.get('state') ?? '');
        back.searchParams.set('iss', origin);
        res.writeHead(302, { location: back.href }).end();
        return;
      }
      if (url.pathname === '/oauth/token') {
        const form = new URLSearchParams(body);
        if (form.get('grant_type') === 'refresh_token') {
          const refresh = form.get('refresh_token') ?? '';
          if (!activeRefreshTokens.has(refresh)) {
            return json(400, { error: 'invalid_grant' });
          }
          const nextAccess = `oauth-tok-${++issued}`;
          const nextRefresh = `oauth-ref-${++issued}`;
          activeTokens.add(nextAccess);
          activeRefreshTokens.add(nextRefresh);
          return json(200, {
            access_token: nextAccess,
            refresh_token: nextRefresh,
            token_type: 'Bearer',
            expires_in: 3600,
          });
        }
        const entry = challenges.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (
          !entry ||
          createHash('sha256').update(verifier).digest('base64url') !==
            entry.challenge ||
          form.get('redirect_uri') !== entry.redirect
        ) {
          return json(400, { error: 'invalid_grant' });
        }
        challenges.delete(form.get('code')!);
        const access = `oauth-tok-${++issued}`;
        const refresh = withRefreshToken ? `oauth-ref-${++issued}` : undefined;
        activeTokens.add(access);
        if (refresh) activeRefreshTokens.add(refresh);
        return json(200, {
          access_token: access,
          ...(refresh ? { refresh_token: refresh } : {}),
          token_type: 'Bearer',
          expires_in: 3600,
        });
      }
      if (url.pathname === '/mcp') {
        const authHeader = req.headers.authorization ?? '';
        const bearer = authHeader.startsWith('Bearer ')
          ? authHeader.slice(7).trim()
          : '';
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
        const rpc = JSON.parse(body) as { id?: unknown; method?: string };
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
                      name: 'get_nodes',
                      description: 'nodes',
                      inputSchema: { type: 'object', properties: {} },
                      annotations: { readOnlyHint: true },
                    },
                  ],
                }
              : {
                  content: [{ type: 'text', text: `ok:${bearer}` }],
                };
        return json(200, { jsonrpc: '2.0', id: rpc.id, result });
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
    cleanup(t, () => {
      server.closeAllConnections?.();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const root = scratch(t);
    const home = join(root, 'home');
    const workspace = join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const settings = trustFolder(defaultSettings(), workspace);
    settings.default_mode = 'auto';
    settings.extensions = { ...settings.extensions, hub: { enabled: true } };
    saveSettings(settings, home);

    let statusEvents = 0;
    const model = new ScriptedModel([
      {
        message: {
          id: 'm1',
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc-1', name: 'mcp__Hub__get_nodes', args: {} }],
        },
      },
      { message: { id: 'm2', role: 'assistant', content: 'first ok' } },
      {
        message: {
          id: 'm3',
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc-2', name: 'mcp__Hub__get_nodes', args: {} }],
        },
      },
      { message: { id: 'm4', role: 'assistant', content: 'after 401' } },
      {
        message: {
          id: 'm5',
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'tc-3', name: 'mcp__Hub__get_nodes', args: {} }],
        },
      },
      { message: { id: 'm6', role: 'assistant', content: 'resumed ok' } },
    ]);

    const runtime = new AgentRuntime(
      isolatedRuntimeOptions(t, {
        workspace,
        home,
        settings,
        model,
        approve: async () => 'approve',
        onMcpStatus: () => {
          statusEvents++;
        },
        openUrl: async (target) => {
          openedUrls.push(target);
          if (!followBrowser) return;
          await fetch(target, { redirect: 'follow' });
        },
      }),
    );
    cleanup(t, () => runtime.close());
    await runtime.initialize();
    await runtime.extensions
      .commands()
      .get('hub')!
      .handler(origin, {
        workspace,
        toast: () => {},
        append: () => {},
        sendUserMessage: () => {},
      });

    await until(
      () =>
        runtime.mcp.isConnected('Hub') &&
        runtime.harness.tools.some(
          (tool) => tool.name === 'mcp__Hub__get_nodes',
        ),
    );
    await runtime.harness.run('first call');
    const sessionId = runtime.session.id;

    // Revoke browser OAuth sign-in on Hub (both access and refresh tokens).
    followBrowser = false;
    activeTokens.clear();
    activeRefreshTokens.clear();
    const eventsBefore401 = statusEvents;

    await runtime.harness.run('second call after revoke');
    assert.equal(runtime.session.id, sessionId);
    assert.ok(statusEvents > eventsBefore401, 'onMcpStatus notifies on 401');

    const lastTool = runtime.harness.messages
      .filter((message) => message.role === 'tool')
      .at(-1);
    assert.equal(lastTool?.status, 'error');
    assert.match(String(lastTool?.content ?? ''), /sign in again/i);
    assert.match(runtime.mcp.describe(), /re-authorization required/i);
    const status401 = runtime.mcp.status.find((item) => item.name === 'Hub');
    assert.equal(status401?.error, REAUTHORIZATION_REQUIRED);
    assert.equal(status401?.authorize, undefined);
    assert.equal(status401?.loginRequired, undefined);

    // Reconnect opens second browser OAuth page; after sign-in, same session resumes cleanly.
    followBrowser = true;
    await runtime.reloadMcpServer('Hub');
    await until(
      () =>
        runtime.mcp.isConnected('Hub') &&
        runtime.mcp.status.find((item) => item.name === 'Hub')?.error === '',
    );
    assert.ok(openedUrls.length >= 2);
    await runtime.harness.run('third call after reconnect');
    assert.equal(runtime.session.id, sessionId);
    const resumedTool = runtime.harness.messages
      .filter((message) => message.role === 'tool')
      .at(-1);
    assert.equal(resumedTool?.status, 'success');
    assert.equal(String(resumedTool?.content ?? ''), 'ok:%HUB_TOKEN%');
    const latestToken =
      keptFor(home, `${origin}/mcp`).tokens?.access_token ?? '';
    assert.ok(activeTokens.has(latestToken), 'latest token active on Hub');
  }
});

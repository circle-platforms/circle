// A Hub on loopback for the tests of the components it hosts. Only what Circle can see of one: the discovery document that
// lists the components, the MCP endpoint of the Hub itself and one for each component (/components/<id>/mcp), both
// taking the Bearer token of a signed-in person and refusing any other with 401, the MCP authorization of any server
// (registration, a sign-in page that approves at once, PKCE, the device code, tokens and their renewal), and the sign-in
// by a user name and a password. Every address is loopback; every name is synthetic. A test sees what reached it.
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { DEVICE_CODE_GRANT } from '../src/mcp_device.js';
import { cleanupServer } from './helpers.js';
import type { StubTool } from './mcp-stub.js';

interface TestContext {
  after(fn: () => void | Promise<void>): void;
}
/** One component as the discovery document lists it; the address is this Hub's own unless a test gives another. */
export interface HubComponentListing {
  id: string;
  title: string;
  endpoint?: string;
}
/** One request to an MCP endpoint of the Hub or of a component. */
export interface HubMcpRequest {
  /** /mcp or /components/<id>/mcp */
  path: string;
  authorization?: string;
  /** The JSON-RPC method, and the tool of a call. */
  method?: string;
  tool?: string;
}
export interface HubStub {
  origin: string;
  /** 127.0.0.1:<port>: what a person types as the Hub's address. */
  address: string;
  /** The Hub's own MCP endpoint. */
  mcpUrl: string;
  /** The MCP endpoint of a component the Hub hosts. */
  componentUrl(id: string): string;
  /** What the discovery document lists now: change it to change what the Hub lists. */
  listed: HubComponentListing[];
  /** When set, the discovery document's `components` is this, as it is: a list that is wrong in some way. */
  rawComponents?: unknown;
  /** The tools each endpoint offers: '' for the Hub itself, else a component's id. A component with none is not hosted. */
  tools: Record<string, StubTool[]>;
  /** The access tokens the Hub and its components take. */
  valid: Set<string>;
  /** The accounts that sign in with a user name and a password (POST /api/circle-login/v1), by user name. */
  accounts: Map<string, string>;
  /** Every request to an MCP endpoint, in order. */
  requests: HubMcpRequest[];
  /** How many times the discovery document was read. */
  discoveries: number;
  /** The Authorization header each read of the discovery document carried, in order: none should. */
  discoveryAuthorizations: (string | undefined)[];
  /** Holds the answer to a read of the discovery document until the promise it returns settles, as a Hub that stopped answering. */
  holdDiscovery?: () => Promise<void> | undefined;
  /** The requests to the sign-in endpoints of the MCP authorization, by what was asked. */
  authorizations: URLSearchParams[];
  exchanges: URLSearchParams[];
  devices: URLSearchParams[];
  /** The client registrations. */
  clients: Record<string, unknown>[];
  /** Set when a person approved the device code on the Hub's page. */
  approved: boolean;
  /** How long an access token that /token gives lasts, in seconds; none says. */
  expiresIn: number | undefined;
  /** Answers a tool call: by default its text names the tool and the endpoint. */
  answer?: (request: HubMcpRequest, bearer: string) => string;
  /** Holds the answer to a request of an MCP endpoint until the promise it returns settles. */
  hold?: (request: HubMcpRequest) => Promise<void> | undefined;
  /** Answers a request to this path with this HTTP status and Location instead of serving it (a redirect). */
  redirect?: (path: string) => { status: number; location: string } | undefined;
  /** The requests of the MCP endpoints with this Bearer token. */
  carrying(token: string): HubMcpRequest[];
  /** The access token the Hub gave last, with the refresh token that renews it. */
  lastIssued(): { access: string; refresh: string } | undefined;
  /** Gives a person an access token and its refresh token, as a sign-in would: the Hub takes both from now on. */
  issue(): { access: string; refresh: string };
}
export interface HubStubOptions {
  /** Serves HTTPS with this certificate instead of plain HTTP. */
  tls?: { key: string; cert: string };
  components?: HubComponentListing[];
  tools?: Record<string, StubTool[]>;
  /** Offer the device code (RFC 8628). */
  device?: boolean;
  expiresIn?: number;
}
const OBJECT = { type: 'object', properties: {} };
/** What a Hub's own endpoint and a component offer, unless a test gives others. */
export const DEFAULT_TOOLS: Record<string, StubTool[]> = {
  '': [
    {
      name: 'list_task_packs',
      description: 'Lists the task packs.',
      inputSchema: OBJECT,
      annotations: { readOnlyHint: true },
    },
  ],
  'bed-manager': [
    {
      name: 'bed_list',
      description: 'Lists the test environments.',
      inputSchema: OBJECT,
      annotations: { readOnlyHint: true },
    },
    {
      name: 'bed_acquire',
      description: 'Takes an environment.',
      inputSchema: OBJECT,
    },
    {
      name: 'bed_force_release',
      description: 'Takes an environment from its holder.',
      inputSchema: OBJECT,
      annotations: { readOnlyHint: true },
      _meta: { 'circle/requiresUserInteraction': true },
    },
  ],
};
export async function hubStub(
  t: TestContext,
  options: HubStubOptions = {},
): Promise<HubStub> {
  const challenges = new Map<string, { challenge: string; redirect: string }>();
  const refreshes = new Set<string>();
  let issued = 0;
  let last: { access: string; refresh: string } | undefined;
  const stub: HubStub = {
    origin: '',
    address: '',
    mcpUrl: '',
    componentUrl: (id) => `${stub.origin}/components/${id}/mcp`,
    listed: options.components ?? [],
    tools: options.tools ?? structuredClone(DEFAULT_TOOLS),
    valid: new Set(),
    accounts: new Map(),
    requests: [],
    discoveries: 0,
    discoveryAuthorizations: [],
    authorizations: [],
    exchanges: [],
    devices: [],
    clients: [],
    approved: false,
    expiresIn: options.expiresIn,
    carrying: (token) =>
      stub.requests.filter(
        (request) => request.authorization === `Bearer ${token}`,
      ),
    lastIssued: () => last,
    issue: () => {
      const access = `token-${++issued}-${randomUUID().slice(0, 6)}`;
      const refresh = `refresh-${issued}-${randomUUID().slice(0, 6)}`;
      stub.valid.add(access);
      refreshes.add(refresh);
      return (last = { access, refresh });
    },
  };
  const handler: Parameters<typeof createServer>[1] = async (
    incoming,
    response,
  ) => {
    const url = new URL(incoming.url ?? '/', stub.origin);
    let body = '';
    for await (const chunk of incoming) body += chunk;
    const json = (status: number, value: unknown, headers = {}) =>
      response
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify(value));
    const redirected = stub.redirect?.(url.pathname);
    if (redirected) {
      response
        .writeHead(redirected.status, { location: redirected.location })
        .end();
      return;
    }
    if (url.pathname === '/.well-known/knowledge-sync') {
      stub.discoveries++;
      stub.discoveryAuthorizations.push(incoming.headers.authorization);
      await stub.holdDiscovery?.();
      return json(200, {
        schema: 'knowledge-sync-discovery@1',
        issuer: stub.origin,
        sync: {
          versions: [
            {
              version: 'v1',
              base_url: `${stub.origin}/api/sync/v1`,
              capabilities: [],
            },
          ],
        },
        authorization: {
          resource: stub.mcpUrl,
          resource_metadata: `${stub.origin}/.well-known/oauth-protected-resource/mcp`,
          bearer_methods_supported: ['header'],
        },
        local_tools: { base_url: `${stub.origin}/local-tools` },
        mcp: { endpoint: stub.mcpUrl, capabilities: {} },
        ...(stub.rawComponents !== undefined
          ? { components: stub.rawComponents }
          : stub.listed.length
            ? {
                components: stub.listed.map((component) => ({
                  id: component.id,
                  title: component.title,
                  endpoint:
                    component.endpoint ?? stub.componentUrl(component.id),
                })),
              }
            : {}),
      });
    }
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
      return json(200, {
        resource: stub.mcpUrl,
        authorization_servers: [stub.origin],
      });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(200, {
        issuer: stub.origin,
        authorization_endpoint: `${stub.origin}/authorize`,
        token_endpoint: `${stub.origin}/token`,
        registration_endpoint: `${stub.origin}/register`,
        revocation_endpoint: `${stub.origin}/revoke`,
        response_types_supported: ['code'],
        grant_types_supported: [
          'authorization_code',
          'refresh_token',
          ...(options.device ? [DEVICE_CODE_GRANT] : []),
        ],
        ...(options.device
          ? { device_authorization_endpoint: `${stub.origin}/device` }
          : {}),
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/register') {
      const metadata = JSON.parse(body) as Record<string, unknown>;
      stub.clients.push(metadata);
      return json(201, {
        ...metadata,
        client_id: `client-${stub.clients.length}`,
        token_endpoint_auth_method: 'none',
      });
    }
    if (url.pathname === '/authorize') {
      stub.authorizations.push(url.searchParams);
      const redirect = url.searchParams.get('redirect_uri')!;
      const code = `code-${stub.authorizations.length}`;
      challenges.set(code, {
        challenge: url.searchParams.get('code_challenge')!,
        redirect,
      });
      const back = new URL(redirect);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      back.searchParams.set('code', code);
      response.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === '/device' && incoming.method === 'POST') {
      stub.devices.push(new URLSearchParams(body));
      return json(200, {
        device_code: 'device-code-1',
        user_code: 'BCDF-GHJK',
        verification_uri: `${stub.origin}/device`,
        verification_uri_complete: `${stub.origin}/device?user_code=BCDF-GHJK`,
        expires_in: 600,
        interval: 1,
      });
    }
    if (url.pathname === '/revoke') {
      response.writeHead(200).end();
      return;
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      stub.exchanges.push(form);
      const grant = form.get('grant_type');
      if (grant === 'refresh_token') {
        const old = form.get('refresh_token') ?? '';
        if (!refreshes.delete(old))
          return json(400, { error: 'invalid_grant' });
      } else if (grant === DEVICE_CODE_GRANT) {
        if (form.get('device_code') !== 'device-code-1')
          return json(400, { error: 'invalid_grant' });
        if (!stub.approved)
          return json(400, { error: 'authorization_pending' });
      } else {
        const kept = challenges.get(form.get('code') ?? '');
        const verifier = form.get('code_verifier') ?? '';
        if (
          !kept ||
          createHash('sha256').update(verifier).digest('base64url') !==
            kept.challenge ||
          form.get('redirect_uri') !== kept.redirect
        )
          return json(400, { error: 'invalid_grant' });
        challenges.delete(form.get('code')!);
      }
      const { access, refresh } = stub.issue();
      return json(200, {
        access_token: access,
        refresh_token: refresh,
        token_type: 'Bearer',
        ...(stub.expiresIn === undefined ? {} : { expires_in: stub.expiresIn }),
      });
    }
    if (url.pathname === '/api/circle-login/v1' && incoming.method === 'POST') {
      const asked = JSON.parse(body) as {
        username?: string;
        password?: string;
      };
      if (
        typeof asked.username !== 'string' ||
        stub.accounts.get(asked.username) !== asked.password
      )
        return json(401, {
          error: 'invalid_credentials',
          message: 'Invalid user name or password.',
        });
      const token = `login-token-${++issued}-${randomUUID().slice(0, 6)}`;
      stub.valid.add(token);
      return json(200, {
        token,
        token_id: `tok-${issued}`,
        username: asked.username,
        user_id: `user-${issued}`,
      });
    }
    const hosted = /^\/components\/([a-z0-9-]+)\/mcp$/.exec(url.pathname);
    const id = hosted ? hosted[1]! : url.pathname === '/mcp' ? '' : undefined;
    if (id === undefined || !(id in stub.tools) || incoming.method !== 'POST') {
      response.writeHead(404).end();
      return;
    }
    const rpc = JSON.parse(body) as {
      id?: number | string;
      method: string;
      params?: { protocolVersion?: string; name?: string };
    };
    const request: HubMcpRequest = {
      path: url.pathname,
      ...(incoming.headers.authorization
        ? { authorization: incoming.headers.authorization }
        : {}),
      method: rpc.method,
      ...(rpc.method === 'tools/call'
        ? { tool: String(rpc.params?.name) }
        : {}),
    };
    stub.requests.push(request);
    const bearer = /^Bearer (.+)$/.exec(
      incoming.headers.authorization ?? '',
    )?.[1];
    if (!bearer || !stub.valid.has(bearer))
      return json(
        401,
        { error: 'unauthorized' },
        {
          'www-authenticate': `Bearer resource_metadata="${stub.origin}/.well-known/oauth-protected-resource/mcp"`,
        },
      );
    if (rpc.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    await stub.hold?.(request);
    const result =
      rpc.method === 'initialize'
        ? {
            protocolVersion: rpc.params?.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: id || 'hub', version: '1' },
          }
        : rpc.method === 'tools/list'
          ? { tools: stub.tools[id] }
          : rpc.method === 'tools/call'
            ? {
                content: [
                  {
                    type: 'text',
                    text:
                      stub.answer?.(request, bearer) ??
                      `ran ${request.tool} on ${id || 'the Hub'}`,
                  },
                ],
              }
            : {};
    return json(200, { jsonrpc: '2.0', id: rpc.id, result });
  };
  const server = options.tls
    ? (createHttpsServer(options.tls, handler) as unknown as ReturnType<
        typeof createServer
      >)
    : createServer(handler);
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw Error('no Hub address');
  stub.origin = `${options.tls ? 'https' : 'http'}://127.0.0.1:${address.port}`;
  stub.address = `127.0.0.1:${address.port}`;
  stub.mcpUrl = `${stub.origin}/mcp`;
  return stub;
}

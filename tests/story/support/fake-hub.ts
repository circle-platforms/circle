// A stand-in for a Circle Hub on loopback, written for the story tests. It is only what Circle can see of a Hub:
// the discovery document a person's address leads to, the MCP authorization of any server (registration, a sign-in
// page that approves at once, PKCE, tokens, revocation), the MCP endpoint with a few tools, and the /local-tools
// routes a pack's client files are served from. Every address is loopback or example.test; every name is synthetic.
// The answers of list_task_packs are the Hub's contracts: a tool result is two blocks of text for a person (a layout,
// not JSON, then a note on quoting), the structure, and isError; the structure is a strict object (call_result, errors,
// trace, packs of PackSummary, index of PackIndexRow), a pack's digest is the SHA-256 of its manifest in canonical JSON,
// and local_tools has count, files and install, nothing else.
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { link, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as TlsServer } from 'node:tls';
import { join } from 'node:path';
import { writePrivateJson } from '../../../src/settings.js';
import { cleanup, cleanupServer } from '../../helpers.js';

type TestContext = Parameters<typeof cleanupServer>[0];

export const sha256 = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex');

/** One version of a pack as the Hub publishes it: its manifest (whose SHA-256 is the pack digest), its files, and what the Hub's list_task_packs says of it. */
export interface PublishedPack {
  id: string;
  version: string;
  ref: string;
  files: Record<string, string>;
  /** The manifest as the Hub serves it: canonical JSON (RFC 8785), so that its SHA-256 is the pack digest. */
  manifest: Buffer;
  digest: string;
  /** What list_task_packs gives for this pack in `packs`: a PackSummary of the Hub's contracts, a strict object. */
  summary: Record<string, unknown>;
  /** What list_task_packs gives for it in `index`: a PackIndexRow. */
  row: Record<string, unknown>;
}

/** RFC 8785 canonical JSON: members in the order of their names, no white space. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value))
    return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .map(
          (key) =>
            JSON.stringify(key) +
            ':' +
            canonicalJson((value as Record<string, unknown>)[key]),
        )
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

/** A pack with a SKILL.md and one local tool; the tool prints the version it came from. */
export function buildPack(
  id: string,
  version: string,
  extra: Record<string, string> = {},
  /** The lowest Circle the pack needs (MAJOR.MINOR.PATCH): engines.circle, in the manifest and in the summary. */
  engines?: { circle: string },
): PublishedPack {
  const files: Record<string, string> = {
    'SKILL.md': `---\nname: ${id}\ndescription: Synthetic skill ${id}\n---\n# ${id} ${version}\n`,
    'tools/run.ts': `console.log(JSON.stringify({ pack: ${JSON.stringify(id)}, version: ${JSON.stringify(version)} }));\n`,
    ...extra,
  };
  const entries = Object.entries(files)
    .map(([path, content]) => ({
      path,
      sha256: sha256(content),
      size: Buffer.byteLength(content),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const ref = `${id}@${version}`;
  const title = `Synthetic ${id}`;
  const description = `Synthetic pack ${id} for tests`;
  const manifest = Buffer.from(
    canonicalJson({
      schema: 'pack@1',
      id,
      version,
      kind: 'workflow',
      title,
      description,
      ...(engines ? { engines } : {}),
      files: entries,
    }),
  );
  const digest = sha256(manifest);
  // The files under tools/, by path, as the Hub's LocalToolsSummary lists them
  const tools = entries.filter((entry) => entry.path.startsWith('tools/'));
  const summary = {
    pack: ref,
    id,
    version,
    kind: 'workflow',
    title,
    description,
    digest,
    ...(engines ? { engines } : {}),
    products: ['synthetic-product'],
    inputs: [],
    parameters: [],
    requirements: [],
    ...(tools.length
      ? {
          local_tools: {
            count: tools.length,
            files: tools,
            // The last word is the text itself, not a place to fill in
            install: `circle-hub local-tools install ${ref} --digest ${digest} --into <目录>`,
          },
        }
      : {}),
  };
  return {
    id,
    version,
    ref,
    files,
    manifest,
    digest,
    summary,
    row: { pack: ref, title, kind: 'workflow' },
  };
}

export interface HubRequest {
  method: string;
  path: string;
  authorization?: string;
  /** The JSON-RPC method of a POST to /mcp. */
  rpc?: string;
  /** A try at signing in with a user name and a password: POST /api/circle-login/v1. */
  login?: boolean;
}

/** An account of the Hub: what a person signs in with. */
export interface HubAccount {
  password: string;
  userId: string;
  /** Still on the initial password: signing in is refused until it is changed on the Hub's web page. */
  mustChangePassword: boolean;
  disabled: boolean;
}

/** One try at POST /api/circle-login/v1, as the Hub answered it. The password is never kept. */
export interface HubLogin {
  username: string;
  label?: string;
  status: number;
  error?: string;
  /** The token the Hub gave, when it gave one. */
  token?: string;
}

export interface FakeHub {
  /** http://127.0.0.1:<port>, or https:// with a certificate */
  origin: string;
  /** 127.0.0.1:<port>: what a person types */
  address: string;
  mcpUrl: string;
  requests: HubRequest[];
  /** The access tokens the Hub accepts, with the registered client that holds each. */
  tokens: Map<string, string>;
  /** What each client registered with the Hub, in order. */
  clients: Record<string, unknown>[];
  /** The authorization requests the Hub saw. */
  authorizations: URLSearchParams[];
  /** What was sent to the Hub's revocation endpoint. */
  revocations: URLSearchParams[];
  /** Each tool call, as the Hub got it. */
  calls: { tool: string; authorization?: string; member?: string }[];
  /** The packs the Hub lists now, newest version of each. */
  listed: PublishedPack[];
  /** Publish a pack version: from now on the Hub lists it, and keeps serving the versions before it. */
  publish(pack: PublishedPack): void;
  /** The Hub ends every sign-in at once, as when a password is changed or the sign-ins expire. */
  revokeAll(): void;
  /** The ids of the clients that hold a token the Hub accepts now: what the Hub's page would list as connected. */
  connectedClients(): string[];
  /**
   * The requests that carried a credential, a user name and password, or a call to the Hub's MCP endpoint, from the
   * `since`-th request on: what a person must confirm before Circle sends it.
   */
  sentCredentialsOrCalls(since?: number): HubRequest[];
  /** The lowest Circle the Hub's discovery document says it needs (min_circle_version); none when unset. */
  minCircleVersion: string | undefined;
  /**
   * The components its discovery document lists (`components`), as the Hub's does; none while this is empty, and the
   * document has no such member then. Change it to change what the Hub lists. Only the document lists them: the stand-in
   * does not serve a component's endpoint.
   */
  components: FakeHubComponent[];
  /** The accounts that can sign in, by user name. */
  accounts: Map<string, HubAccount>;
  addAccount(
    username: string,
    password: string,
    options?: { mustChangePassword?: boolean; disabled?: boolean },
  ): void;
  /** The person changes the initial password on the Hub's web page: from now on the account signs in. */
  changePassword(username: string, password: string): void;
  /** Every try at signing in with a user name and a password, in order. */
  logins: HubLogin[];
  /** The bot's side of this Hub: present when the Hub was made with the `bot` option. */
  bot?: FakeHubBot;
  /** Presents another certificate from now on (a Hub served over HTTPS). */
  replaceCertificate(tls: {
    key: string | Buffer;
    cert: string | Buffer;
  }): void;
}

/** A component the discovery document lists: the address of its MCP endpoint is the Hub's own unless a test gives another. */
export interface FakeHubComponent {
  id: string;
  title: string;
  endpoint?: string;
}

export interface FakeHubOptions {
  /** Give the Hub the bot's side too: the member's chat operations, his file area, the credential the bot host acts with. */
  bot?: FakeHubBotOptions;
  /** Serve HTTPS with this key and certificate. */
  tls?: { key: string | Buffer; cert: string | Buffer };
  /** Packs listed from the start. */
  packs?: PublishedPack[];
  /** The lowest Circle the Hub needs, as its discovery document says (MAJOR.MINOR.PATCH). */
  minCircleVersion?: string;
  /** Components its discovery document lists from the start; absent, it lists none, as before. */
  components?: FakeHubComponent[];
  /** Answer 429 to the tries at signing in from this many tries on. */
  rateLimitLoginsAfter?: number;
}

export async function fakeHub(
  t: TestContext,
  options: FakeHubOptions = {},
): Promise<FakeHub> {
  const published = new Map<string, PublishedPack>();
  const listed = new Map<string, PublishedPack>();
  const hub: FakeHub = {
    origin: '',
    address: '',
    mcpUrl: '',
    requests: [],
    tokens: new Map(),
    clients: [],
    authorizations: [],
    revocations: [],
    calls: [],
    get listed() {
      return [...listed.values()];
    },
    publish(pack) {
      published.set(pack.ref, pack);
      listed.set(pack.id, pack);
    },
    revokeAll() {
      hub.tokens.clear();
    },
    connectedClients() {
      return [...new Set(hub.tokens.values())];
    },
    sentCredentialsOrCalls(since = 0) {
      return hub.requests
        .slice(since)
        .filter(
          (request) =>
            request.authorization !== undefined ||
            request.rpc !== undefined ||
            request.login === true,
        );
    },
    minCircleVersion: options.minCircleVersion,
    components: [...(options.components ?? [])],
    accounts: new Map(),
    addAccount(username, password, extraOptions = {}) {
      hub.accounts.set(username, {
        password,
        userId: `user-${hub.accounts.size + 1}`,
        mustChangePassword: extraOptions.mustChangePassword === true,
        disabled: extraOptions.disabled === true,
      });
    },
    changePassword(username, password) {
      const account = hub.accounts.get(username);
      if (!account) throw new Error(`no account ${username}`);
      account.password = password;
      account.mustChangePassword = false;
    },
    logins: [],
    replaceCertificate(next) {
      // As when a Hub is restarted with a new certificate: connections that were open end, new ones get the new one
      (server as unknown as TlsServer).setSecureContext(next);
      server.closeAllConnections();
    },
  } as FakeHub;
  for (const pack of options.packs ?? []) hub.publish(pack);
  const botSurface = options.bot
    ? createBotSurface(t, hub, options.bot)
    : undefined;
  if (botSurface) hub.bot = botSurface;
  const codes = new Map<
    string,
    { challenge: string; redirect: string; client: string }
  >();
  let issued = 0;

  const handler = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<unknown> => {
    const url = new URL(request.url ?? '/', hub.origin);
    if (botSurface && url.pathname.startsWith('/api/bot-channel/v1')) {
      hub.requests.push({
        method: request.method ?? '',
        path: url.pathname,
        ...(request.headers.authorization
          ? { authorization: request.headers.authorization }
          : {}),
      });
      return botSurface.handleChannel(request, response, url);
    }
    if (botSurface && url.pathname.startsWith('/api/bot/v1')) {
      hub.requests.push({
        method: request.method ?? '',
        path: url.pathname,
        ...(request.headers.authorization
          ? { authorization: request.headers.authorization }
          : {}),
      });
      return botSurface.handle(request, response, url);
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const authorization = request.headers.authorization;
    const record: HubRequest = {
      method: request.method ?? '',
      path: url.pathname,
      ...(authorization ? { authorization } : {}),
    };
    hub.requests.push(record);
    const json = (status: number, value: unknown, headers = {}) =>
      response
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify(value));
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    // A member's access token, or the credential the bot host was handed to act as him
    const caller = botSurface?.memberOfAuthorization(authorization);
    const signedIn =
      (bearer !== undefined && hub.tokens.has(bearer)) || caller !== undefined;

    if (url.pathname === '/.well-known/knowledge-sync')
      return json(200, {
        schema: 'knowledge-sync-discovery@1',
        issuer: hub.origin,
        sync: {
          versions: [
            {
              version: 'v1',
              base_url: hub.origin + '/api/sync/v1',
              capabilities: [],
            },
          ],
        },
        authorization: {
          resource: hub.origin + '/mcp',
          resource_metadata:
            hub.origin + '/.well-known/oauth-protected-resource/mcp',
          bearer_methods_supported: ['header'],
        },
        local_tools: { base_url: hub.origin + '/local-tools' },
        ...(hub.minCircleVersion
          ? { min_circle_version: hub.minCircleVersion }
          : {}),
        ...(hub.components.length
          ? {
              components: hub.components.map((component) => ({
                id: component.id,
                title: component.title,
                endpoint:
                  component.endpoint ??
                  `${hub.origin}/components/${component.id}/mcp`,
              })),
            }
          : {}),
        mcp: { endpoint: hub.origin + '/mcp', capabilities: {} },
      });
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp')
      return json(200, {
        resource: hub.origin + '/mcp',
        authorization_servers: [hub.origin],
      });
    if (url.pathname === '/.well-known/oauth-authorization-server')
      return json(200, {
        issuer: hub.origin,
        authorization_endpoint: hub.origin + '/authorize',
        token_endpoint: hub.origin + '/token',
        registration_endpoint: hub.origin + '/register',
        revocation_endpoint: hub.origin + '/revoke',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
      });
    if (url.pathname === '/api/circle-login/v1') {
      record.login = true;
      const label = (value: unknown) =>
        typeof value === 'string' ? value : undefined;
      let attempt: HubLogin = { username: '', status: 0 };
      const answer = (
        status: number,
        value: { error: string; message: string } & Record<string, unknown>,
      ) => {
        attempt = { ...attempt, status, error: value.error };
        hub.logins.push(attempt);
        return json(status, value);
      };
      if (request.method !== 'POST')
        return json(405, { error: 'method_not_allowed', message: 'POST only' });
      if (
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers['content-type'] ?? '',
        )
      )
        return json(415, {
          error: 'unsupported_media_type',
          message: 'Content-Type must be application/json',
        });
      let asked: Record<string, unknown>;
      try {
        asked = JSON.parse(body) as Record<string, unknown>;
      } catch {
        return json(400, {
          error: 'invalid_request',
          message: 'the body is not JSON',
        });
      }
      // A strict body: a user name, a password and, if it wants, a name for this device; nothing else
      const keys = Object.keys(asked ?? {});
      if (
        typeof asked?.username !== 'string' ||
        typeof asked.password !== 'string' ||
        !asked.username ||
        !asked.password ||
        keys.some((key) => !['username', 'password', 'label'].includes(key)) ||
        (asked.label !== undefined && typeof asked.label !== 'string')
      )
        return json(400, {
          error: 'invalid_request',
          message: 'send username, password and, if you like, label',
        });
      attempt = {
        username: asked.username,
        label: label(asked.label),
        status: 0,
      };
      if (
        options.rateLimitLoginsAfter !== undefined &&
        hub.logins.length >= options.rateLimitLoginsAfter
      )
        return answer(429, {
          error: 'rate_limited',
          message: '登录尝试次数太多，请稍后再试',
        });
      const account = hub.accounts.get(asked.username);
      if (!account || account.password !== asked.password)
        return answer(401, {
          error: 'invalid_credentials',
          message: '用户名或密码无效，或账号不可用',
        });
      if (account.disabled)
        return answer(403, {
          error: 'account_disabled',
          message: '无权限：这个账号已停用。请联系管理员。',
        });
      if (account.mustChangePassword)
        return answer(403, {
          error: 'must_change_password',
          must_change_password: true,
          message: '这个账号还在使用初始密码，请先在 Hub 的网页上修改密码',
        });
      const token = `login-token-${++issued}-${randomUUID().slice(0, 8)}`;
      hub.tokens.set(token, `login:${attempt.label ?? asked.username}`);
      attempt = { ...attempt, token };
      hub.logins.push({ ...attempt, status: 200 });
      return json(200, {
        token,
        token_id: `tok-${issued}`,
        username: asked.username,
        user_id: account.userId,
        expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
      });
    }
    if (url.pathname === '/register') {
      const metadata = JSON.parse(body) as Record<string, unknown>;
      hub.clients.push(metadata);
      return json(201, {
        ...metadata,
        client_id: `client-${hub.clients.length}`,
        token_endpoint_auth_method: 'none',
      });
    }
    if (url.pathname === '/authorize') {
      hub.authorizations.push(url.searchParams);
      // An account still on its initial password changes it on this page before the sign-in goes on
      if (
        [...hub.accounts.values()].some((account) => account.mustChangePassword)
      ) {
        response
          .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          .end(
            '<!doctype html><title>Change your password</title><p>请先修改初始密码</p>',
          );
        return;
      }
      const redirect = url.searchParams.get('redirect_uri')!;
      const code = `code-${hub.authorizations.length}`;
      codes.set(code, {
        challenge: url.searchParams.get('code_challenge')!,
        redirect,
        client: url.searchParams.get('client_id') ?? '',
      });
      const back = new URL(redirect);
      back.searchParams.set('state', url.searchParams.get('state') ?? '');
      back.searchParams.set('code', code);
      response.writeHead(302, { location: back.href }).end();
      return;
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      const kept = codes.get(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      if (
        !kept ||
        createHash('sha256').update(verifier).digest('base64url') !==
          kept.challenge ||
        form.get('redirect_uri') !== kept.redirect
      )
        return json(400, { error: 'invalid_grant' });
      codes.delete(form.get('code')!);
      const token = `token-${++issued}-${randomUUID().slice(0, 8)}`;
      hub.tokens.set(token, kept.client);
      return json(200, { access_token: token, token_type: 'Bearer' });
    }
    if (url.pathname === '/revoke') {
      const form = new URLSearchParams(body);
      hub.revocations.push(form);
      hub.tokens.delete(form.get('token') ?? '');
      response.writeHead(200).end();
      return;
    }
    if (url.pathname.startsWith('/local-tools/')) {
      if (!signedIn) {
        response
          .writeHead(401, { 'content-type': 'text/plain' })
          .end('unauthorized');
        return;
      }
      const rest = decodeURIComponent(
        url.pathname.slice('/local-tools/'.length),
      );
      const [ref, ...path] = rest.split('/');
      const pack = published.get(ref ?? '');
      const bytes = !pack
        ? undefined
        : path.length === 0
          ? pack.manifest
          : pack.files[path.join('/')];
      if (bytes === undefined) {
        response
          .writeHead(404, { 'content-type': 'text/plain' })
          .end('not found');
        return;
      }
      response
        .writeHead(200, { 'content-type': 'application/octet-stream' })
        .end(bytes);
      return;
    }
    if (url.pathname === '/mcp') {
      if (!signedIn)
        return json(
          401,
          { error: 'unauthorized' },
          {
            'www-authenticate': `Bearer resource_metadata="${hub.origin}/.well-known/oauth-protected-resource/mcp"`,
          },
        );
      if (request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const rpc = JSON.parse(body) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string; name?: string };
      };
      record.rpc = rpc.method;
      if (rpc.id === undefined) {
        response.writeHead(202).end();
        return;
      }
      // What a tool of the Hub answers: a layout for a person (not JSON) and a note on how to quote, then the
      // structure, and isError when call_result says error
      const toolResult = (
        structured: Record<string, unknown>,
        layout: string,
        note: string,
      ) => ({
        content: [
          { type: 'text', text: layout },
          { type: 'text', text: note },
        ],
        structuredContent: structured,
        isError:
          structured.state === 'error' || structured.call_result === 'error',
      });
      let result: unknown = {};
      if (rpc.method === 'initialize')
        result = {
          protocolVersion: rpc.params?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'synthetic-hub', version: '1' },
        };
      else if (rpc.method === 'tools/list')
        result = {
          tools: (botSurface
            ? ['list_packs', 'get_nodes', 'start_run']
            : ['list_packs', 'get_nodes']
          ).map((name) => ({
            name,
            description: `Synthetic ${name}.`,
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          })),
        };
      else if (rpc.method === 'tools/call') {
        const tool = String(rpc.params?.name);
        hub.calls.push({
          tool,
          ...(authorization ? { authorization } : {}),
          ...(caller !== undefined ? { member: caller } : {}),
        });
        await botSurface?.waitHold(tool);
        if (caller !== undefined && botSurface?.isDenied(caller, tool)) {
          // What the Hub says to a caller it has not allowed to use a tool: permission_denied, as a person reads it
          result = toolResult(
            {
              call_result: 'error',
              errors: [
                { code: 'SOURCE_NOT_PERMITTED', message: '没有分配给你使用' },
              ],
              trace: randomUUID(),
            },
            '无权限：这个账号没有被分配使用这个工具。请联系 Hub 管理员分配。',
            'Nothing to quote.',
          );
        } else if (tool === 'list_packs') {
          const rows = [...listed.values()];
          const traceId = randomUUID();
          result = toolResult(
            {
              state: 'complete',
              trace_id: traceId,
              value: {
                call_result: 'ok',
                errors: [],
                trace: traceId,
                packs: rows.map((pack) => pack.summary),
                index: rows.map((pack) => pack.row),
              },
              page: { next_cursor: null, has_more: false },
            },
            [
              `Task packs: ${rows.length}`,
              ...rows.map(
                (pack) =>
                  `  ${pack.ref} · workflow · ${String(pack.summary.title)}`,
              ),
            ].join('\n'),
            'Quote a pack as written above: <id>@<version>.',
          );
        } else if (botSurface && tool === 'get_nodes') {
          result = toolResult(
            {
              call_result: 'ok',
              errors: [],
              trace: randomUUID(),
              nodes: [
                { id: 'node-1', title: 'synthetic mind map: login feature' },
              ],
            },
            'Nodes: 1\n  node-1 · synthetic mind map: login feature',
            'Quote a node as written above.',
          );
        } else if (botSurface && tool === 'start_run') {
          result = toolResult(
            {
              call_result: 'ok',
              errors: [],
              trace: randomUUID(),
              run: 'run-1',
            },
            'Run started: run-1',
            'Quote the run as written above.',
          );
        } else
          // Only the envelope is the Hub's contract here: what get_nodes says in it is a stand-in for a tool the model
          // calls and that has nothing to do with packs.
          result = toolResult(
            { call_result: 'ok', errors: [], trace: randomUUID(), nodes: [] },
            'Nodes: 0',
            'Nothing to quote.',
          );
      }
      return json(200, { jsonrpc: '2.0', id: rpc.id, result });
    }
    response.writeHead(404).end();
  };

  const server: HttpServer = options.tls
    ? (createHttpsServer(options.tls, handler) as unknown as HttpServer)
    : createHttpServer(handler);
  cleanupServer(t, server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw Error('no Hub address');
  hub.address = `127.0.0.1:${address.port}`;
  hub.origin = `${options.tls ? 'https' : 'http'}://${hub.address}`;
  hub.mcpUrl = hub.origin + '/mcp';
  return hub;
}

/** A browser that opens a sign-in page and follows its redirect to Circle's loopback address, as a person would. */
export const browser =
  (opened: string[]) =>
  async (url: string): Promise<void> => {
    opened.push(url);
    const page = await fetch(url, { redirect: 'manual' });
    const location = page.headers.get('location');
    if (location) await fetch(location);
  };

/** The sign-in a person made earlier on this computer: the token the Hub accepts, kept in the Circle home. */
export function seedSignIn(hub: FakeHub, home: string, token: string): void {
  hub.tokens.set(token, 'synthetic-client');
  writePrivateJson(join(home, 'mcp-auth.json'), {
    servers: {
      [new URL(hub.mcpUrl).href]: {
        tokens: { access_token: token, token_type: 'Bearer' },
      },
    },
  });
}

// ---- The bot's side of a Hub ----------------------------------------------------------------------------------------
// What a member's Circle reaches of his bot on a Hub: POST /api/bot/v1 (the chat operations, and the header
// Bot-Member-Secret-Key that carries the key of the secrets he saved in his own Circle), PUT and GET /api/bot/v1/files/<sha256>
// (his file area), GET, PUT and DELETE /api/bot/v1/member-secrets (the sealed copies of those secrets), and the Hub's MCP
// endpoint with the credential the bot host is handed for him. It is written from the Hub's own sources, never from a client's
// reading of them:
//  - contracts/src/bot.ts: ChatOperationV2 (bot-chat-operation@2), a union of strict objects (discover,
//    list_conversations, history, send, new, stop, set_mode, decide, queue_status) and BotFileDescriptor.
//  - hub/server/personal-bot.ts: handleBot (the member's access token, the member enabled, a JSON body of at most 72 KiB
//    checked against ChatOperationV2, the Bot-Client-Version header, the model connection, a send's files checked against
//    the member's file area and linked into the workspace, decide and set_mode kept by the Hub, one frame to the bot host
//    over <data>/bot-runtime/host.sock, the host's answer mapped by mapHostError, discover given name, capabilities and
//    concurrency_limit, a reply that carries the model key refused) and callBot (the frame: owner, op, version, config,
//    configVersion, workspace, limits, mcpDelegation).
//  - hub/server/bot-files.ts: the member's file area bot-runtime/files/<sha256 of the member id> and workspace
//    bot-runtime/workspaces/<same>, a send's files linked as <workspace>/inbox/<first 16 of the digest>_<name>.
//  - hub/server/bot-delegation.ts: the credential cbd_<payload>.<signature> that stands for the member on the MCP endpoint.
//  - hub/server/bot-sync.ts: handleBotMemberSecrets (the member's own access token, PUT of a bot-member-secret@1 holding an
//    encrypted-blob@1, GET of his copies, DELETE of one by name; the Hub never reads a copy and never has a key), and
//    hub/server/personal-bot.ts: the header Bot-Member-Secret-Key (a 32-byte key in base64url, refused when it is anything
//    else), which the Hub passes to the host in the frame of that call as memberSecretKey and keeps nowhere, and memberSecrets,
//    the member's own sealed copies, in every frame for him (a list, empty when he has none; the channel's frames have no key).
//  - contracts/generated/protocol.ts: the protocol codes with their sentences and categories.

/** The bot's model connection as the administrator saved it on the Hub (BotProfile of hub/server/personal-bot.ts). */
export interface BotModelProfile {
  name: string;
  protocol: string;
  model: string;
  endpoint: string;
  key: string;
}

export interface FakeHubBotOptions {
  /** The Hub's data root: the bot host listens on <dataDir>/bot-runtime/host.sock; files and workspaces are under it. */
  dataDir: string;
  model?: BotModelProfile | null;
  scope?: 'all' | 'selected';
  concurrencyLimit?: number;
  /**
   * How long the credential the Hub gives the bot host for a member lives, in milliseconds: the ttlMs of
   * createBotDelegationManager in hub/server/bot-delegation.ts, fifteen minutes when it is not given. A credential comes with a
   * call of the member and, while a request of his is queued or running on the host, from the Hub's renewal (below), which comes a
   * third of this apart; one that has lived this long is refused on the Hub's MCP endpoint.
   */
  ttlMs?: number;
  /**
   * How long after the own last call of a member the Hub still renews his credential: the renewalCapMs of
   * createBotDelegationManager, twenty-four hours when it is not given.
   */
  renewalCapMs?: number;
}

/** One frame the Hub sent to the bot host, with the member it was sent for. */
export interface BotFrameRecord {
  member: string;
  frame: Record<string, unknown>;
}

export interface FakeHubBot {
  dataDir: string;
  /** The directory the bot host serves: <dataDir>/bot-runtime. */
  hostDir: string;
  /** The Hub's id of the member of this name. */
  memberId(name: string): string;
  /** A computer of this member signs in: the token the Hub accepts on its MCP endpoint and for his bot. */
  signIn(name: string, label?: string): string;
  /** The Hub ends this one sign-in. */
  revokeToken(token: string): void;
  /** The administrator enables or disables the bot of this member (the "Bot 管理" page). */
  setEnabled(name: string, enabled: boolean): void;
  setScope(scope: 'all' | 'selected'): void;
  setConcurrencyLimit(limit: number): void;
  /** The administrator saves another model connection, or none; the host is told, as the Hub does after saving. */
  setModel(model: BotModelProfile | null): Promise<void>;
  /** The Hub tells the host its configuration, as it does when it starts. */
  syncHost(): Promise<void>;
  /** The Hub does not let this member call this tool: the same answer his own Circle would get. */
  deny(name: string, tool: string): void;
  /** The next call of this tool waits until released. */
  hold(tool: string): { reached: Promise<void>; release(): void };
  /** Lets every waiting call go on: a test that ends must not leave the bot host waiting for the Hub. */
  releaseHolds(): void;
  /** Every frame sent to the host, in order. */
  frames: BotFrameRecord[];
  /** Every body the Hub answered a bot request with, as text. */
  sent: string[];
  /** The folder of this member's workspace on the Hub's machine. */
  workspaceDir(name: string): string;
  /** The sealed copies the Hub keeps of the secrets this member saved in his own Circle, by name. */
  sealedSecrets(name: string): SealedSecretCopy[];
  /**
   * The administrator saves and enables the channel of the messaging service (WeChat Work): from now on the Hub has the channel
   * door the adapter reaches it by (POST /api/bot-channel/v1 and its files). Before this the door is not there.
   */
  enableChannel(options: FakeHubChannelOptions): FakeHubChannel;
  /** The channel, once the administrator saved it. */
  channel?: FakeHubChannel;
}

/** What the administrator saves for the channel: the bot of the messaging service and, where there is one, the application that scans the code. */
export interface FakeHubChannelOptions {
  /** The bot's id on the messaging service, and the secret its long connection is made with. */
  bot: string;
  botSecret: string;
  /**
   * The enterprise's id, the application that scans the code, and its secret: the identity the Hub keeps for binding. Left out all
   * three where the Hub has no such application: its word to the adapter has no identity then, and an account is bound by a code.
   */
  tenant?: string;
  application?: string;
  applicationSecret?: string;
}

/** One request of the adapter to the channel door, and how the Hub answered it. */
export interface ChannelRequestRecord {
  action: string;
  subject?: string;
  status: number;
  /** The protocol code of a refusal. */
  code?: string;
}

export interface FakeHubChannel {
  /** The token the adapter's requests carry: the Hub made it when the channel was saved. */
  token: string;
  /** The frame the Hub gives the adapter to hold the channel: what refreshChannel of hub/server/personal-bot.ts sends. */
  configureFrame(): Record<string, unknown>;
  /** The Hub tells the adapter its configuration, as it does when it starts and when the channel is saved. */
  sync(): Promise<void>;
  /** The administrator stops the channel: the door refuses the adapter from now on. */
  disable(): void;
  /** The member scans the code on the Hub's web page: this account of the messaging service is his from now on. */
  bind(subject: string, member: string): void;
  /**
   * The member enters in the console the code the adapter told them (the Hub issued it to their account when the adapter asked for one, at their
   * first message): the account is theirs from now on, and the Hub asks the adapter to tell them so, over its socket. False when the Hub holds
   * no such code or it has run out, with nothing bound and nobody told; else whether the adapter said that it told them.
   */
  enterCode(member: string, code: string): Promise<boolean>;
  /** The administrator unbinds the account. */
  unbind(subject: string): void;
  /** Every request of the adapter, in order. */
  requests: ChannelRequestRecord[];
  /** What the adapter said of each delivery it made to the messaging service: by receipt, the outcome the Hub kept. */
  receipts: Map<string, string>;
}

interface BotSurface extends FakeHubBot {
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void>;
  /** The channel door: /api/bot-channel/v1 and its files; not there until the channel is saved. */
  handleChannel(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void>;
  /** The member a credential stands for: an access token the Hub gave, or a delegation it minted. */
  memberOfAuthorization(authorization: string | undefined): string | undefined;
  isDenied(member: string, tool: string): boolean;
  waitHold(tool: string): Promise<void>;
}

const BOT_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOT_SHA256 = /^[a-f0-9]{64}$/;
const BOT_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** PROTOCOL_CODES and CALL_ERROR_CATEGORY_BY_CODE of the Hub's generated protocol, for the codes the bot routes use. */
const BOT_CODES: Record<
  string,
  { category: string; when: string; fix: string }
> = {
  BOT_DISABLED: {
    category: '暂时不可用',
    when: '机器人尚未配置模型，或管理员尚未为当前成员启用机器人',
    fix: '请联系管理员在控制台「Bot 管理」页配置模型并为当前成员启用后重试',
  },
  BOT_UNAUTHENTICATED: {
    category: '无权限',
    when: '机器人接口缺少有效的访问凭据',
    fix: '携带有效的访问凭据重新请求',
  },
  CHANNEL_IDENTITY_UNBOUND: {
    category: '无权限',
    when: '外部消息平台身份尚未绑定有效的 Hub 成员账号',
    fix: '用浏览器打开 Hub 控制台设置页登录本人账号并点击「扫码绑定本人身份」；若提示未开通通道，请联系管理员配置',
  },
  BOT_CLIENT_FORBIDDEN: {
    category: '无权限',
    when: '当前凭据无权访问该机器人接口',
    fix: '改用具备该机器人接口权限的凭据重新请求',
  },
  BOT_QUOTA_EXCEEDED: {
    category: '暂时不可用',
    when: '成员机器人私聊附件存储已达到配额上限',
    fix: '等待旧附件到期清理释放配额后再上传',
  },
  BOT_NOT_FOUND: {
    category: '不存在',
    when: '机器人接口请求的目标对象不存在',
    fix: '核对目标标识后重试',
  },
  BOT_VERSION_INVALID: {
    category: '参数无效',
    when: '请求头 Bot-Client-Version 不是有效的 SemVer 2.0.0 版本号',
    fix: '在请求头中提供符合 major.minor.patch 格式的客户端版本号后重试',
  },
  BOT_VERSION_MISMATCH: {
    category: '参数无效',
    when: '客户端主次版本号与当前机器人协议版本不兼容',
    fix: '将客户端更新到与当前 Hub 兼容的版本后重试',
  },
  BOT_UPSTREAM_UNAVAILABLE: {
    category: '暂时不可用',
    when: '机器人后端服务当前不可用',
    fix: '请管理员检查机器人宿主进程与模型服务配置后稍后重试',
  },
  BOT_CONFLICT: {
    category: '已被占用',
    when: '机器人请求与现有记录状态冲突',
    fix: '核对当前记录状态后使用一致的请求重试',
  },
  BOT_BUSY: {
    category: '暂时不可用',
    when: '当前机器人会话排队消息已满',
    fix: '等待排队中的消息处理完成后再发送',
  },
  BOT_INVALID_REQUEST: {
    category: '参数无效',
    when: '机器人请求内容不符合接口格式与大小约束',
    fix: '按接口要求修正请求参数与内容长度后重试',
  },
  BOT_MODEL_QUOTA_EXHAUSTED: {
    category: '暂时不可用',
    when: '机器人所配置的模型服务额度已用尽或达到计费限额',
    fix: '请联系 Hub 管理员在「Bot 管理」页检查额度、充值或更换可用模型配置；恢复后可从原会话断点继续',
  },
  BOT_MODEL_AUTH_FAILED: {
    category: '暂时不可用',
    when: '机器人所配置的模型服务密钥或认证凭据被拒绝',
    fix: '请联系 Hub 管理员在「Bot 管理」页更新有效的模型密钥并测试连接；恢复后可从原会话断点继续',
  },
};

/** botError of hub/server/access-auth.ts: the code and the sentence formatCallError makes of a fact and a next action. */
function botError(code: string, fact?: string, nextAction?: string) {
  const entry = BOT_CODES[code]!;
  const sentence = (text: string): string =>
    text.trim().replace(/[。.!！?？]+$/u, '') + '。';
  return {
    code,
    message:
      entry.category +
      '：' +
      sentence(fact ?? entry.when) +
      sentence(nextAction ?? entry.fix),
  };
}

const botDisabledBody = () =>
  botError(
    'BOT_DISABLED',
    '机器人尚未启用',
    '请管理员在控制台「Bot 管理」页配置模型并启用当前成员后重试',
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** ChatOperationV2 of contracts/src/bot.ts: the operation as the Hub accepts it, or undefined. */
function parseChatOperation(
  input: unknown,
): Record<string, unknown> | undefined {
  if (!isRecord(input)) return undefined;
  const keys = Object.keys(input);
  const shape = (allowed: string[], required: string[]) =>
    keys.every((key) => allowed.includes(key)) &&
    required.every((key) => input[key] !== undefined);
  const uuid = (value: unknown) =>
    typeof value === 'string' && BOT_UUID.test(value);
  const text = (value: unknown, max: number, min = 0) =>
    typeof value === 'string' && value.length >= min && value.length <= max;
  const mode = (value: unknown) => value === 'auto' || value === 'manual';
  const integer = (value: unknown, min: number, max: number) =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max;
  const file = (value: unknown) =>
    isRecord(value) &&
    Object.keys(value).every((key) =>
      ['sha256', 'size', 'name'].includes(key),
    ) &&
    typeof value.sha256 === 'string' &&
    BOT_SHA256.test(value.sha256) &&
    integer(value.size, 0, 100 * 1024 * 1024) &&
    typeof value.name === 'string' &&
    value.name.length >= 1 &&
    value.name.length <= 255 &&
    /^[^/\\\p{Cc}]+$/u.test(value.name) &&
    value.name !== '.' &&
    value.name !== '..';
  const optional = (name: string, check: (value: unknown) => boolean) =>
    input[name] === undefined || check(input[name]);
  switch (input.action) {
    case 'discover':
      return shape(['action'], ['action']) ? input : undefined;
    case 'list_conversations':
      return shape(
        ['action', 'query', 'file', 'cursor', 'limit'],
        ['action'],
      ) &&
        optional('query', (v) => text(v, 256)) &&
        optional('file', (v) => text(v, 256)) &&
        optional('cursor', (v) => text(v, 512)) &&
        optional('limit', (v) => integer(v, 1, 100))
        ? input
        : undefined;
    case 'history':
      return shape(
        ['action', 'conversation', 'after', 'subscribe'],
        ['action', 'conversation', 'after'],
      ) &&
        uuid(input.conversation) &&
        integer(input.after, 0, Number.MAX_SAFE_INTEGER) &&
        optional('subscribe', (v) => typeof v === 'boolean')
        ? input
        : undefined;
    case 'send':
      return shape(
        [
          'action',
          'conversation',
          'request',
          'replyTo',
          'text',
          'files',
          'mode',
        ],
        ['action', 'conversation', 'request', 'text'],
      ) &&
        uuid(input.conversation) &&
        uuid(input.request) &&
        optional('replyTo', uuid) &&
        text(input.text, 16000) &&
        optional(
          'files',
          (v) => Array.isArray(v) && v.length <= 8 && v.every(file),
        ) &&
        optional('mode', mode)
        ? input
        : undefined;
    case 'new':
      return shape(['action', 'request', 'mode'], ['action', 'request']) &&
        uuid(input.request) &&
        optional('mode', mode)
        ? input
        : undefined;
    case 'stop':
      return shape(
        ['action', 'conversation', 'request'],
        ['action', 'conversation', 'request'],
      ) &&
        uuid(input.conversation) &&
        uuid(input.request)
        ? input
        : undefined;
    case 'set_mode':
      return shape(
        ['action', 'conversation', 'mode'],
        ['action', 'conversation', 'mode'],
      ) &&
        uuid(input.conversation) &&
        mode(input.mode)
        ? input
        : undefined;
    case 'decide':
      return shape(
        ['action', 'conversation', 'interactionId', 'decision', 'answers'],
        ['action', 'conversation', 'interactionId', 'decision'],
      ) &&
        uuid(input.conversation) &&
        text(input.interactionId, 128, 1) &&
        ['allow_once', 'allow_session', 'deny', 'answer'].includes(
          String(input.decision),
        ) &&
        optional(
          'answers',
          (v) =>
            isRecord(v) &&
            Object.entries(v).every(
              ([key, value]) =>
                key.length > 0 &&
                (typeof value === 'string' ||
                  (Array.isArray(value) &&
                    value.every((item) => typeof item === 'string'))),
            ),
        )
        ? input
        : undefined;
    case 'queue_status':
      return shape(['action', 'conversation'], ['action']) &&
        optional('conversation', uuid)
        ? input
        : undefined;
    default:
      return undefined;
  }
}

/** A secret the member saved in his own Circle, as the Hub keeps it: its name and its sealed copy (bot-member-secret@1). */
export interface SealedSecretCopy {
  schema: 'bot-member-secret@1';
  name: string;
  updatedAt: string;
  envelope: {
    schema: 'encrypted-blob@1';
    alg: 'A256GCM';
    kid: string;
    iv: string;
    tag: string;
    aad: string;
    ciphertext: string;
  };
}

const BOT_SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** The header that carries the key of his saved secrets: a 32-byte key in base64url. */
const BOT_SECRET_KEY = /^[A-Za-z0-9_-]{43}$/;
const BOT_BASE64URL = /^[A-Za-z0-9_-]+$/;

/** MemberSecretEnvelope of contracts/src/bot.ts: a strict object around an EncryptedBlob, the name an uppercase identifier. */
function parseSealedSecret(input: unknown): SealedSecretCopy | undefined {
  const exactly = (
    value: unknown,
    keys: string[],
  ): value is Record<string, unknown> =>
    isRecord(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => key in value);
  const text = (value: unknown, max: number): value is string =>
    typeof value === 'string' && value.length >= 1 && value.length <= max;
  if (!exactly(input, ['schema', 'name', 'updatedAt', 'envelope']))
    return undefined;
  const blob = input.envelope;
  if (
    input.schema !== 'bot-member-secret@1' ||
    typeof input.name !== 'string' ||
    !BOT_SECRET_NAME.test(input.name) ||
    typeof input.updatedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(input.updatedAt) ||
    !exactly(blob, [
      'schema',
      'alg',
      'kid',
      'iv',
      'tag',
      'aad',
      'ciphertext',
    ]) ||
    blob.schema !== 'encrypted-blob@1' ||
    blob.alg !== 'A256GCM' ||
    !text(blob.kid, 128) ||
    !text(blob.iv, 64) ||
    !BOT_BASE64URL.test(blob.iv) ||
    !text(blob.tag, 64) ||
    !BOT_BASE64URL.test(blob.tag) ||
    !text(blob.aad, 512) ||
    !text(blob.ciphertext, 16 * 1024 * 1024) ||
    !BOT_BASE64URL.test(blob.ciphertext)
  )
    return undefined;
  return input as unknown as SealedSecretCopy;
}

/** mapHostError of hub/server/personal-bot.ts: what a member is told of an error the bot host answered. */
function mapHostError(status: number, body: unknown) {
  const rawCode =
    isRecord(body) && typeof body.code === 'string' ? body.code : '';
  const mapped = (
    code: string,
    httpStatus: number,
    fact?: string,
    nextAction?: string,
  ) => ({ status: httpStatus, ...botError(code, fact, nextAction) });
  if ((status === 409 || status === 400) && rawCode === 'version_mismatch')
    return mapped('BOT_VERSION_MISMATCH', 400);
  if (status === 409)
    return mapped('BOT_CONFLICT', 409, '机器人当前正忙或状态冲突');
  if (status === 400 && rawCode === 'invalid_version')
    return mapped('BOT_VERSION_INVALID', 400);
  if (status === 400)
    return mapped('BOT_INVALID_REQUEST', 400, '机器人请求无效');
  if (status === 404)
    return mapped('BOT_NOT_FOUND', 404, '会话不存在或已不可用');
  if (status === 429 && rawCode === 'bot_busy')
    return mapped('BOT_BUSY', 429, '当前机器人会话排队消息已满');
  if (status === 503 && rawCode === 'bot_not_enabled')
    return mapped('BOT_DISABLED', 503, '机器人尚未配置启用');
  if (status === 413)
    return mapped('BOT_INVALID_REQUEST', 413, '机器人请求体超过允许大小上限');
  if (
    status === 422 &&
    (rawCode === 'attachment_integrity_failed' || rawCode === 'invalid_request')
  )
    return mapped(
      'BOT_INVALID_REQUEST',
      422,
      '机器人私聊附件完整性校验未通过',
      '请重新上传附件后重试',
    );
  if (rawCode === 'model_quota_exhausted')
    return mapped(
      'BOT_MODEL_QUOTA_EXHAUSTED',
      503,
      '机器人上游模型配额已耗尽，待配额恢复后继续',
      '请联系管理员检查模型配额并在恢复后继续排队消息',
    );
  if (rawCode === 'model_auth_failed')
    return mapped(
      'BOT_MODEL_AUTH_FAILED',
      502,
      '机器人上游模型凭证验证失败，对话已暂停',
      '请联系管理员在控制台 Bot 管理页更新密钥后重试',
    );
  const upstream: Record<string, { fact: string; nextAction?: string }> = {
    model_not_found: {
      fact: '机器人配置的模型不可用',
      nextAction: '请联系管理员检查配置后重试',
    },
    model_output_blocked: {
      fact: '机器人回复未能通过内容限制',
      nextAction: '请调整内容后重试',
    },
    model_empty_reply: {
      fact: '机器人未生成有效回复',
      nextAction: '请稍后重试',
    },
    model_unreachable: {
      fact: '机器人上游模型服务当前不可达',
      nextAction: '请稍后重试',
    },
  };
  const found = upstream[rawCode];
  return mapped(
    'BOT_UPSTREAM_UNAVAILABLE',
    status === 502 || status === 503 ? status : 502,
    found?.fact,
    found?.nextAction,
  );
}

function createBotSurface(
  t: TestContext,
  hub: FakeHub,
  options: FakeHubBotOptions,
): BotSurface {
  const hostDir = join(options.dataDir, 'bot-runtime');
  const ownerHash = (id: string) =>
    createHash('sha256').update(id).digest('hex');
  const memberId = (name: string) =>
    'usr_' +
    createHash('sha256')
      .update('story-member:' + name)
      .digest('hex')
      .slice(0, 26);
  const names = new Map<string, string>();
  const tokenMember = new Map<string, string>();
  const enablement = new Map<string, boolean>();
  const refusals = new Map<string, Set<string>>();
  const holds = new Map<
    string,
    { reached: () => void; released: Promise<void> }
  >();
  const decisions = new Map<string, string>();
  /** The sealed copies of the secrets each member saved in his own Circle, by member and name: the Hub reads none of them. */
  const secretCopies = new Map<string, Map<string, SealedSecretCopy>>();
  const delegationSecret = randomBytes(32);
  let scope: 'all' | 'selected' = options.scope ?? 'all';
  let concurrencyLimit = options.concurrencyLimit ?? 4;
  let profile: BotModelProfile | null = options.model ?? null;
  let configVersion = profile ? 1 : 0;
  const frames: BotFrameRecord[] = [];
  const sent: string[] = [];
  const releases: (() => void)[] = [];
  cleanup(t, () => {
    for (const release of releases) release();
  });

  const idOf = (name: string): string => {
    const id = memberId(name);
    names.set(id, name);
    return id;
  };
  const filesDirOfId = (id: string) => join(hostDir, 'files', ownerHash(id));
  const workspaceDirOfId = (id: string) =>
    join(hostDir, 'workspaces', ownerHash(id));

  const sign = (payload: string) =>
    createHmac('sha256', delegationSecret).update(payload).digest('hex');
  /** mint() of hub/server/bot-delegation.ts: a token for the member with this id, signed, good for the Hub's ttlMs. */
  const mintFor = (id: string): string => {
    const payload = Buffer.from(
      JSON.stringify({
        sub: id,
        exp: Date.now() + (options.ttlMs ?? 15 * 60 * 1000),
        jti: randomBytes(12).toString('base64url'),
      }),
      'utf8',
    ).toString('base64url');
    return 'cbd_' + payload + '.' + sign(payload);
  };
  /**
   * The time of the latest call of each member that was given a credential: credentialFor of hub/server/bot-delegation.ts keeps it,
   * and the renewal of his credential is measured from it, never from a renewal.
   */
  const lastCall = new Map<string, number>();
  /** The credential given with a call of the member: what the host acts as him with, and the call the cap of the renewals counts from. */
  const delegationFor = (name: string): string => {
    const id = idOf(name);
    lastCall.set(id, Date.now());
    return mintFor(id);
  };
  /** verify() of hub/server/bot-delegation.ts */
  const delegatedMember = (
    authorization: string | undefined,
  ): string | undefined => {
    const raw = /^Bearer (cbd_.+)$/.exec(authorization ?? '')?.[1];
    if (!raw) return undefined;
    const rest = raw.slice('cbd_'.length);
    const dot = rest.indexOf('.');
    if (dot <= 0 || rest.length - dot - 1 !== 64) return undefined;
    const payload = rest.slice(0, dot);
    const supplied = Buffer.from(rest.slice(dot + 1), 'hex');
    const expected = Buffer.from(sign(payload), 'hex');
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      return undefined;
    try {
      const parsed = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as {
        sub?: unknown;
        exp?: unknown;
      };
      if (typeof parsed.sub !== 'string' || !names.has(parsed.sub))
        return undefined;
      if (typeof parsed.exp !== 'number' || parsed.exp <= Date.now())
        return undefined;
      return parsed.sub;
    } catch {
      return undefined;
    }
  };
  const memberOfAuthorization = (authorization: string | undefined) => {
    const bearer = /^Bearer (.+)$/.exec(authorization ?? '')?.[1];
    if (
      bearer !== undefined &&
      hub.tokens.has(bearer) &&
      tokenMember.has(bearer)
    )
      return tokenMember.get(bearer);
    return delegatedMember(authorization);
  };
  const isEnabled = (id: string): boolean => {
    const explicit = enablement.get(id);
    return scope === 'all' ? explicit !== false : explicit === true;
  };
  /** listSecrets of PgBotStore: this member's own copies, in the order of their names. */
  const memberCopies = (id: string): SealedSecretCopy[] =>
    [...(secretCopies.get(id)?.values() ?? [])].sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );

  /** callBot of hub/server/personal-bot.ts: one frame to the host over its socket. */
  const callHost = (frame: unknown) =>
    new Promise<{ status: number; body: unknown; socketAbsent?: boolean }>(
      (resolve) => {
        const bytes = Buffer.from(JSON.stringify(frame));
        const unavailable = (socketAbsent: boolean) =>
          resolve({
            status: 503,
            body: botError(
              'BOT_UPSTREAM_UNAVAILABLE',
              '机器人宿主暂不可用',
              '请管理员检查宿主进程后稍后重试',
            ),
            socketAbsent,
          });
        const req = httpRequest(
          {
            socketPath: join(hostDir, 'host.sock'),
            path: '/chat',
            method: 'POST',
            signal: AbortSignal.timeout(20000),
            headers: {
              'content-type': 'application/json',
              'content-length': bytes.length,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('error', () => unavailable(false));
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => {
              try {
                resolve({
                  status: res.statusCode ?? 503,
                  body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
                });
              } catch {
                unavailable(false);
              }
            });
          },
        );
        req.on('error', (error) =>
          unavailable((error as NodeJS.ErrnoException).code === 'ENOENT'),
        );
        req.end(bytes);
      },
    );

  // ---- the renewal of the credential --------------------------------------------------------------------------------------------
  // createBotRenewal of hub/server/bot-renewal.ts and its timer in hub/server/app.ts: every third of the credential's life the Hub asks
  // the host which members have a request queued or running ({ owner: '_hub', op: { action: 'working' } }, answered with { members }),
  // and gives the host a new token for each of them who may still use his bot, with no call of his and no address, the host keeping the
  // one his last call brought ({ owner: <member>, op: { action: 'renew' }, mcpDelegation: { token } }, answered with { renewed }). It
  // does so for a member whose own last call is within the cap, whose bot is enabled for him, and whom the Hub knows. It is no call of
  // the member: no frame of the member's is made of it, and what the Hub kept of his calls does not move.
  const renewalCapMs = options.renewalCapMs ?? 24 * 60 * 60 * 1000;
  const renewCredentials = async (): Promise<void> => {
    const asked = await callHost({ owner: '_hub', op: { action: 'working' } });
    if (asked.status !== 200 || !isRecord(asked.body)) return;
    const named = Array.isArray(asked.body.members) ? asked.body.members : [];
    for (const id of new Set(
      named.filter((one): one is string => typeof one === 'string'),
    )) {
      const last = lastCall.get(id);
      if (
        !names.has(id) ||
        profile === null ||
        !isEnabled(id) ||
        last === undefined ||
        Date.now() - last >= renewalCapMs
      )
        continue;
      const taken = await callHost({
        owner: id,
        op: { action: 'renew' },
        mcpDelegation: { token: mintFor(id) },
      });
      if (taken.status === 503) return;
    }
  };
  let renewing: Promise<void> | undefined;
  const renewalTimer = setInterval(
    () => {
      renewing ??= renewCredentials()
        .catch(() => undefined)
        .finally(() => {
          renewing = undefined;
        });
    },
    Math.max(1, Math.floor((options.ttlMs ?? 15 * 60 * 1000) / 3)),
  );
  renewalTimer.unref();
  cleanup(t, async () => {
    clearInterval(renewalTimer);
    await renewing;
  });

  const configFrame = () => (profile ? { ...profile } : null);
  const tellHost = async () => {
    const result = await callHost(
      profile
        ? {
            owner: '_hub',
            op: { action: 'configure' },
            config: configFrame(),
            configVersion,
          }
        : { owner: '_hub', op: { action: 'disable' }, configVersion },
    );
    if (result.status !== 200)
      throw new Error(
        'the bot host did not take the configuration: ' +
          JSON.stringify(result.body),
      );
  };

  const readBytes = async (
    request: IncomingMessage,
    limit: number,
  ): Promise<Buffer | 'too_large'> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > limit) {
        request.resume();
        return 'too_large';
      }
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
  };

  /** verifiedBotFile: the member's own file, with the size and digest it was announced with. */
  const verifiedFile = async (id: string, sha: string, size?: number) => {
    if (!BOT_SHA256.test(sha)) return undefined;
    try {
      const path = join(filesDirOfId(id), sha);
      const info = await lstat(path);
      if (!info.isFile() || (size !== undefined && info.size !== size))
        return undefined;
      if (Date.now() - info.mtimeMs >= 30 * 24 * 60 * 60 * 1000)
        return undefined;
      const bytes = await readFile(path);
      return createHash('sha256').update(bytes).digest('hex') === sha
        ? bytes
        : undefined;
    } catch {
      return undefined;
    }
  };

  const reply = (
    response: ServerResponse,
    status: number,
    value: unknown,
    headers: Record<string, string> = {},
  ) => {
    if (response.headersSent || response.writableEnded || response.destroyed)
      return;
    const text = JSON.stringify(value);
    sent.push(text);
    response
      .writeHead(status, { 'content-type': 'application/json', ...headers })
      .end(text);
  };

  /** requireDirectAccessBearer and the enabled check of handleBot and handleBotFile. */
  const authenticate = (
    request: IncomingMessage,
    response: ServerResponse,
  ): string | undefined => {
    // The member door takes his own access token only: the credential the Hub gave the bot host stands for him on the MCP
    // endpoint and nowhere else
    const bearer = /^Bearer (.+)$/.exec(
      request.headers.authorization ?? '',
    )?.[1];
    const member =
      bearer !== undefined && hub.tokens.has(bearer)
        ? tokenMember.get(bearer)
        : undefined;
    if (!member) {
      request.resume();
      reply(response, 401, botError('BOT_UNAUTHENTICATED'), {
        'www-authenticate': 'Bearer',
      });
      return undefined;
    }
    if (!isEnabled(member)) {
      request.resume();
      reply(response, 503, botDisabledBody());
      return undefined;
    }
    return member;
  };

  async function chat(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'POST') {
      request.resume();
      return reply(
        response,
        405,
        botError(
          'BOT_INVALID_REQUEST',
          '此地址只接受 POST',
          '请改用 POST 方法重新请求',
        ),
        { allow: 'POST' },
      );
    }
    const member = authenticate(request, response);
    if (!member) return;
    if (
      !/^application\/json\s*(?:;|$)/i.test(
        request.headers['content-type'] ?? '',
      )
    ) {
      request.resume();
      return reply(
        response,
        415,
        botError(
          'BOT_INVALID_REQUEST',
          '需要 JSON',
          '请将 Content-Type 设为 application/json 后重试',
        ),
      );
    }
    const bytes = await readBytes(request, 72 * 1024);
    if (bytes === 'too_large')
      return reply(
        response,
        413,
        botError(
          'BOT_INVALID_REQUEST',
          '请求体超过 72 KiB 大小上限',
          '请精简请求内容至 72 KiB 以内后重试',
        ),
      );
    let input: unknown;
    try {
      input = JSON.parse(bytes.toString('utf8'));
    } catch {
      return reply(
        response,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '请求格式错误',
          '请发送合法的 JSON 请求体后重试',
        ),
      );
    }
    const op = parseChatOperation(input);
    if (!op)
      return reply(
        response,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '请求字段无效',
          '请核对操作类型与必填字段后重试',
        ),
      );
    const version = request.headers['bot-client-version'];
    if (typeof version !== 'string' || !BOT_SEMVER.test(version))
      return reply(response, 400, botError('BOT_VERSION_INVALID'));
    // The key his own Circle sealed his saved secrets with: a key that is not one is refused without being shown, and one that is
    // goes to the host in the frame of this call and nowhere else
    const keyHeader = request.headers['bot-member-secret-key'];
    if (
      keyHeader !== undefined &&
      (typeof keyHeader !== 'string' || !BOT_SECRET_KEY.test(keyHeader))
    )
      return reply(
        response,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '成员已保存秘密的密钥请求头格式无效',
          '请将 Circle 更新到与当前 Hub 兼容的版本后重试',
        ),
      );
    if (!profile && op.action !== 'discover')
      return reply(response, 503, botDisabledBody());
    const files = (op.files ?? []) as {
      sha256: string;
      size: number;
      name: string;
    }[];
    if (op.action === 'send') {
      let usable = String(op.text).trim() !== '' || files.length > 0;
      for (const file of files)
        if (usable && !(await verifiedFile(member, file.sha256, file.size)))
          usable = false;
      if (!usable)
        return reply(
          response,
          400,
          botError(
            'BOT_INVALID_REQUEST',
            '消息或附件不可用',
            '请提供非空消息文本或重新上传有效附件后重试',
          ),
        );
      for (const file of files) {
        const inbox = join(workspaceDirOfId(member), 'inbox');
        await mkdir(inbox, { recursive: true, mode: 0o700 });
        const safe =
          file.name.replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 120) || 'file';
        await link(
          join(filesDirOfId(member), file.sha256),
          join(inbox, file.sha256.slice(0, 16) + '_' + safe),
        ).catch(() => undefined);
      }
    }
    if (op.action === 'decide') {
      const key = [member, op.conversation, op.interactionId].join('|');
      const wanted = JSON.stringify([op.decision, op.answers ?? null]);
      const prior = decisions.get(key);
      if (prior !== undefined && prior !== wanted)
        return reply(
          response,
          409,
          botError(
            'BOT_CONFLICT',
            '该交互请求已有不同的决定记录',
            '不能对同一个等待决定提交不同的结果',
          ),
        );
      decisions.set(key, wanted);
    }
    await mkdir(workspaceDirOfId(member), { recursive: true, mode: 0o700 });
    const frame = {
      owner: member,
      op,
      version,
      config: configFrame(),
      configVersion,
      workspace: workspaceDirOfId(member),
      limits: { concurrencyLimit },
      mcpDelegation: {
        token: delegationFor(names.get(member) ?? member),
        url: hub.mcpUrl,
      },
      memberSecrets: memberCopies(member),
      ...(keyHeader !== undefined ? { memberSecretKey: keyHeader } : {}),
    };
    frames.push({ member, frame });
    const result = await callHost(frame);
    if (result.status >= 400) {
      const mapped = mapHostError(result.status, result.body);
      return reply(response, mapped.status, {
        code: mapped.code,
        message: mapped.message,
      });
    }
    let body = result.body;
    if (
      op.action === 'discover' &&
      result.status === 200 &&
      profile &&
      isRecord(body)
    )
      body = {
        ...body,
        name: profile.name,
        capabilities: [
          'sessions',
          'member_secrets',
          'mode_switch',
          'decide',
          'queue_status',
        ],
        concurrency_limit: concurrencyLimit,
      };
    const serialized = JSON.stringify(body);
    if (
      (profile && serialized.includes(profile.key)) ||
      serialized.includes('cbd_') ||
      (keyHeader !== undefined && serialized.includes(keyHeader))
    )
      return reply(
        response,
        502,
        botError(
          'BOT_UPSTREAM_UNAVAILABLE',
          '机器人响应异常',
          '请管理员检查机器人模型配置后稍后重试',
        ),
      );
    return reply(response, result.status, body);
  }

  async function filesRoute(
    request: IncomingMessage,
    response: ServerResponse,
    sha: string,
  ) {
    const member = authenticate(request, response);
    if (!member) return;
    if (!BOT_SHA256.test(sha)) {
      request.resume();
      return reply(
        response,
        404,
        botError(
          'BOT_NOT_FOUND',
          '文件摘要不存在或格式无效',
          '请提供有效的 64 位小写十六进制 SHA-256 文件摘要',
        ),
      );
    }
    if (request.method === 'GET') {
      request.resume();
      const bytes = await verifiedFile(member, sha);
      if (!bytes)
        return reply(
          response,
          404,
          botError(
            'BOT_NOT_FOUND',
            '文件不存在或校验失败',
            '请核对文件摘要，若已过期请重新上传',
          ),
        );
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': bytes.length,
        'content-disposition': 'attachment',
        etag: '"' + sha + '"',
      });
      response.end(bytes);
      return;
    }
    if (request.method !== 'PUT') {
      request.resume();
      return reply(
        response,
        405,
        botError(
          'BOT_INVALID_REQUEST',
          '只允许 GET 或 PUT',
          '请改用 GET 下载或 PUT 上传文件',
        ),
        { allow: 'GET, PUT' },
      );
    }
    const length = request.headers['content-length'];
    if (typeof length !== 'string' || !/^\d+$/.test(length)) {
      request.resume();
      return reply(
        response,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '需要有效的文件长度',
          '请在请求头中提供非负整数 Content-Length 后重试',
        ),
      );
    }
    const bytes = await readBytes(request, 100 * 1024 * 1024);
    if (
      bytes === 'too_large' ||
      bytes.length !== Number(length) ||
      createHash('sha256').update(bytes).digest('hex') !== sha
    )
      return reply(
        response,
        422,
        botError(
          'BOT_INVALID_REQUEST',
          '文件摘要或长度不一致',
          '请重新计算 SHA-256 与文件长度并完整上传',
        ),
      );
    await mkdir(filesDirOfId(member), { recursive: true, mode: 0o700 });
    await writeFile(join(filesDirOfId(member), sha), bytes, { mode: 0o600 });
    return reply(response, 200, { sha256: sha, size: bytes.length });
  }

  /**
   * handleBotMemberSecrets of hub/server/bot-sync.ts: the member's own copies of the secrets he saved in his own Circle (GET the list,
   * PUT one, DELETE one by name). The Hub keeps what it is given and reads none of it; one member's copies are not another's.
   */
  async function secretsRoute(
    request: IncomingMessage,
    response: ServerResponse,
    rest: string,
  ) {
    // The member's own access token (authenticateAccessOnly): the credential the host acts with is for the Hub's MCP endpoint only
    const bearer = /^Bearer (.+)$/.exec(
      request.headers.authorization ?? '',
    )?.[1];
    const member =
      bearer !== undefined && hub.tokens.has(bearer)
        ? tokenMember.get(bearer)
        : undefined;
    if (!member) {
      request.resume();
      return reply(response, 401, botError('BOT_UNAUTHENTICATED'), {
        'www-authenticate': 'Bearer',
      });
    }
    const name =
      rest === '' || rest === '/' ? null : decodeURIComponent(rest.slice(1));
    if (request.method === 'GET' && name === null) {
      request.resume();
      return reply(response, 200, { secrets: memberCopies(member) });
    }
    if (request.method === 'DELETE' && name !== null) {
      request.resume();
      if (!BOT_SECRET_NAME.test(name))
        return reply(
          response,
          400,
          botError(
            'BOT_INVALID_REQUEST',
            '秘密名称格式无效',
            '仅支持大写字母、数字与下划线',
          ),
        );
      if (!secretCopies.get(member)?.delete(name))
        return reply(
          response,
          404,
          botError(
            'BOT_NOT_FOUND',
            '没有找到该成员加密秘密',
            '请核对秘密名称后重试',
          ),
        );
      return reply(response, 200, { deleted: true, name });
    }
    if (request.method === 'PUT') {
      if (
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers['content-type'] ?? '',
        )
      ) {
        request.resume();
        return reply(
          response,
          415,
          botError(
            'BOT_INVALID_REQUEST',
            '需要 JSON',
            '请将 Content-Type 设为 application/json 后重试',
          ),
        );
      }
      const bytes = await readBytes(request, 2 * 1024 * 1024);
      if (bytes === 'too_large')
        return reply(
          response,
          413,
          botError(
            'BOT_INVALID_REQUEST',
            '同步请求体超过 2 MiB 上限',
            '请拆分较长会话后重试',
          ),
        );
      let input: unknown;
      try {
        input = JSON.parse(bytes.toString('utf8'));
      } catch {
        return reply(
          response,
          400,
          botError(
            'BOT_INVALID_REQUEST',
            'JSON 格式无效',
            '请发送合法的 JSON 请求体后重试',
          ),
        );
      }
      const merged =
        isRecord(input) && name && input.name === undefined
          ? { ...input, name }
          : input;
      const parsed = parseSealedSecret(merged);
      if (!parsed || (name && parsed.name !== name))
        return reply(
          response,
          400,
          botError(
            'BOT_INVALID_REQUEST',
            '成员秘密密文信封格式无效',
            '秘密名称须为大写标识符并携带 encrypted-blob@1 密文信封',
          ),
        );
      let own = secretCopies.get(member);
      if (!own) secretCopies.set(member, (own = new Map()));
      own.set(parsed.name, parsed);
      return reply(response, 200, {
        name: parsed.name,
        updated_at: parsed.updatedAt,
      });
    }
    request.resume();
    return reply(
      response,
      405,
      botError(
        'BOT_INVALID_REQUEST',
        '不支持的成员秘密请求方法',
        '请使用 GET、PUT 或 DELETE',
      ),
    );
  }

  // ---- the channel door -----------------------------------------------------------------------------------------------------
  // POST /api/bot-channel/v1 (authorize, inbound, decide, next, receipt, bind-code) and GET or PUT /api/bot-channel/v1/files/<sha256>: what the
  // adapter of the messaging service (WeChat Work) reaches of the Hub. Written from the Hub's own sources, never from the adapter's
  // reading of them:
  //  - hub/server/personal-bot.ts: handleBotChannel (a POST of JSON with no Origin, the channel token, the channel saved and
  //    enabled), channelInput (strict objects: authorize, inbound, decide, next, receipt), the member an account is bound to
  //    (CHANNEL_IDENTITY_UNBOUND, 403, for one that is bound to none), handleChannelInbound (the request is made from the platform
  //    message, the staged files are verified and committed to the member's file area and linked into his workspace, one frame to
  //    the host with the route of the channel), handleChannelNext (the host's claim, held against the bound member, the intent kept
  //    by its receipt), handleChannelReceipt (the outcome kept, the host told) and handleChannelFile (staging by PUT, a download
  //    only against a kept intent).
  //  - hub/server/bot-files.ts: bot-runtime/<files|channel-staging|workspaces>/<sha256 of the member id>.
  //  - contracts/generated/protocol.ts: CHANNEL_IDENTITY_UNBOUND, BOT_CLIENT_FORBIDDEN and their texts.
  const sha256Of = (value: string | Uint8Array): string =>
    createHash('sha256').update(value).digest('hex');
  const stagingDirOfId = (id: string) =>
    join(hostDir, 'channel-staging', ownerHash(id));
  const bindings = new Map<string, string>();
  // The binding codes the Hub issued, each for the account that was refused as unbound, and the one that still waits for each account
  interface IssuedCode {
    code: string;
    subject: string;
    expires: number;
  }
  const bindCodes = new Map<string, IssuedCode>();
  const codeOfSubject = new Map<string, IssuedCode>();
  const intents = new Map<
    string,
    { member: string; subject: string; fileSha256: string | null }
  >();
  const inbounds = new Map<string, string>();
  const channelRequests: ChannelRequestRecord[] = [];
  const channelReceipts = new Map<string, string>();
  let channelState:
    | {
        options: FakeHubChannelOptions;
        token: string;
        enabled: boolean;
        issuer: string;
        channelId: string;
      }
    | undefined;
  let channelHandle: FakeHubChannel | undefined;

  const channelWord = (value: unknown): value is string =>
    typeof value === 'string' &&
    value.trim().length >= 1 &&
    value.length <= 256 &&
    /^[^\p{Cc}]+$/u.test(value);

  /** channelInput of hub/server/personal-bot.ts: the operation as the Hub accepts it, or undefined. */
  function parseChannelInput(
    input: unknown,
  ): Record<string, unknown> | undefined {
    if (!isRecord(input)) return undefined;
    const keys = Object.keys(input);
    const shape = (allowed: string[], required: string[]) =>
      keys.every((key) => allowed.includes(key)) &&
      required.every((key) => input[key] !== undefined);
    const uuid = (value: unknown) =>
      typeof value === 'string' && BOT_UUID.test(value);
    const decision = (value: unknown) =>
      ['allow_once', 'allow_session', 'deny', 'answer'].includes(String(value));
    const answers = (value: unknown) =>
      value === undefined ||
      (isRecord(value) &&
        Object.entries(value).every(
          ([key, one]) =>
            key.length > 0 &&
            (typeof one === 'string' ||
              (Array.isArray(one) &&
                one.every((item) => typeof item === 'string'))),
        ));
    const file = (value: unknown) =>
      isRecord(value) &&
      Object.keys(value).every((key) =>
        ['sha256', 'size', 'name'].includes(key),
      ) &&
      typeof value.sha256 === 'string' &&
      BOT_SHA256.test(value.sha256) &&
      typeof value.size === 'number' &&
      Number.isInteger(value.size) &&
      value.size >= 0 &&
      value.size <= 100 * 1024 * 1024 &&
      typeof value.name === 'string' &&
      value.name.length >= 1 &&
      value.name.length <= 255 &&
      /^[^/\\\p{Cc}]+$/u.test(value.name) &&
      value.name !== '.' &&
      value.name !== '..';
    switch (input.action) {
      case 'authorize':
        return shape(['action', 'subject'], ['action', 'subject']) &&
          channelWord(input.subject)
          ? input
          : undefined;
      // Written from the brief of the change that adds it: the operation is a subject and nothing else
      case 'bind-code':
        return shape(['action', 'subject'], ['action', 'subject']) &&
          channelWord(input.subject)
          ? input
          : undefined;
      case 'inbound': {
        if (
          !shape(
            ['action', 'subject', 'platformId', 'text', 'files', 'interaction'],
            ['action', 'subject', 'platformId', 'text'],
          ) ||
          !channelWord(input.subject) ||
          !channelWord(input.platformId) ||
          typeof input.text !== 'string' ||
          input.text.length > 16000
        )
          return undefined;
        if (
          input.files !== undefined &&
          !(
            Array.isArray(input.files) &&
            input.files.length <= 8 &&
            input.files.every(file)
          )
        )
          return undefined;
        const interaction = input.interaction;
        if (
          interaction !== undefined &&
          !(
            isRecord(interaction) &&
            Object.keys(interaction).every((key) =>
              ['conversation', 'interactionId', 'decision', 'answers'].includes(
                key,
              ),
            ) &&
            (interaction.conversation === undefined ||
              uuid(interaction.conversation)) &&
            typeof interaction.interactionId === 'string' &&
            interaction.interactionId.length >= 1 &&
            interaction.interactionId.length <= 128 &&
            decision(interaction.decision) &&
            answers(interaction.answers)
          )
        )
          return undefined;
        return input;
      }
      case 'decide':
        return shape(
          [
            'action',
            'subject',
            'platformId',
            'conversation',
            'interactionId',
            'decision',
            'answers',
          ],
          [
            'action',
            'subject',
            'platformId',
            'conversation',
            'interactionId',
            'decision',
          ],
        ) &&
          channelWord(input.subject) &&
          channelWord(input.platformId) &&
          uuid(input.conversation) &&
          typeof input.interactionId === 'string' &&
          input.interactionId.length >= 1 &&
          input.interactionId.length <= 128 &&
          decision(input.decision) &&
          answers(input.answers)
          ? input
          : undefined;
      case 'next':
        return shape(['action'], ['action']) ? input : undefined;
      case 'receipt': {
        if (
          !shape(
            [
              'action',
              'receipt',
              'state',
              'acknowledgment',
              'reached_target',
              'missing',
              'next',
            ],
            ['action', 'receipt', 'state', 'reached_target'],
          ) ||
          !uuid(input.receipt) ||
          !['issued', 'unknown', 'target_rejected', 'not_dispatched'].includes(
            String(input.state),
          ) ||
          !(
            input.reached_target === null ||
            typeof input.reached_target === 'boolean'
          )
        )
          return undefined;
        const ack = input.acknowledgment;
        if (
          ack !== undefined &&
          !(
            isRecord(ack) &&
            Object.keys(ack).every((key) =>
              ['request', 'code'].includes(key),
            ) &&
            typeof ack.request === 'string' &&
            BOT_SHA256.test(ack.request) &&
            typeof ack.code === 'number' &&
            Number.isInteger(ack.code)
          )
        )
          return undefined;
        if (
          input.missing !== undefined &&
          !(
            Array.isArray(input.missing) &&
            input.missing.length >= 1 &&
            input.missing.every(
              (item) => typeof item === 'string' && item.length >= 1,
            )
          )
        )
          return undefined;
        if (
          input.next !== undefined &&
          !(typeof input.next === 'string' && input.next.length >= 1)
        )
          return undefined;
        return input;
      }
      default:
        return undefined;
    }
  }

  /** What the host is given to act as a member: callBot's frame in hub/server/personal-bot.ts. */
  const hostFrameFor = (
    member: string,
    op: Record<string, unknown>,
    route?: Record<string, unknown>,
  ) => ({
    owner: member,
    op,
    config: configFrame(),
    configVersion,
    ...(route ? { route } : {}),
    workspace: workspaceDirOfId(member),
    limits: { concurrencyLimit },
    mcpDelegation: {
      token: delegationFor(names.get(member) ?? member),
      url: hub.mcpUrl,
    },
    // A message of the chat platform comes with no key of his: the Hub has none to give
    memberSecrets: memberCopies(member),
  });

  /** An answer of the channel door, kept in the record of what the adapter asked. */
  const channelReply = (
    response: ServerResponse,
    action: string,
    subject: string | undefined,
    status: number,
    value: unknown,
  ) => {
    const code = isRecord(value) ? value.code : undefined;
    channelRequests.push({
      action,
      ...(subject !== undefined ? { subject } : {}),
      status,
      ...(typeof code === 'string' ? { code } : {}),
    });
    reply(response, status, value);
  };

  /** A staged file of this member, as verifyFileInDir of hub/server/bot-files.ts reads it: its size and digest are as announced. */
  const stagedBytes = async (id: string, sha: string, size: number) => {
    try {
      const bytes = await readFile(join(stagingDirOfId(id), sha));
      return bytes.length === size && sha256Of(bytes) === sha
        ? bytes
        : undefined;
    } catch {
      return undefined;
    }
  };

  async function channelFile(
    request: IncomingMessage,
    response: ServerResponse,
    sha: string,
  ) {
    const state = channelState!;
    const subjectHeader = request.headers['bot-member-subject'];
    if (
      typeof subjectHeader !== 'string' ||
      subjectHeader.length === 0 ||
      subjectHeader.length > 1024
    ) {
      request.resume();
      return channelReply(
        response,
        'file',
        undefined,
        403,
        botError(
          'BOT_CLIENT_FORBIDDEN',
          '缺少有效的通道成员身份头',
          '请在请求头中提供有效的 Bot-Member-Subject 后重试',
        ),
      );
    }
    const subject = Buffer.from(subjectHeader, 'base64url').toString('utf8');
    const member = bindings.get(subject);
    if (!member) {
      request.resume();
      return channelReply(
        response,
        'file',
        subject,
        403,
        botError(
          'CHANNEL_IDENTITY_UNBOUND',
          '外部身份未绑定有效成员',
          '请成员在控制台设置页扫码绑定外部身份并确认账号启用后重试',
        ),
      );
    }
    if (!BOT_SHA256.test(sha)) {
      request.resume();
      return channelReply(
        response,
        'file',
        subject,
        404,
        botError(
          'BOT_NOT_FOUND',
          '文件摘要不存在或格式无效',
          '请提供有效的 64 位小写十六进制 SHA-256 文件摘要',
        ),
      );
    }
    if (request.method === 'PUT') {
      const length = request.headers['content-length'];
      if (typeof length !== 'string' || !/^\d+$/.test(length)) {
        request.resume();
        return channelReply(
          response,
          'file',
          subject,
          400,
          botError(
            'BOT_INVALID_REQUEST',
            '需要有效的文件长度',
            '请在请求头中提供非负整数 Content-Length 后重试',
          ),
        );
      }
      const bytes = await readBytes(request, 100 * 1024 * 1024);
      if (
        bytes === 'too_large' ||
        bytes.length !== Number(length) ||
        sha256Of(bytes) !== sha
      )
        return channelReply(
          response,
          'file',
          subject,
          422,
          botError(
            'BOT_INVALID_REQUEST',
            '文件摘要或长度不一致',
            '请重新计算 SHA-256 与文件长度并完整上传',
          ),
        );
      await mkdir(stagingDirOfId(member), { recursive: true, mode: 0o700 });
      await writeFile(join(stagingDirOfId(member), sha), bytes, {
        mode: 0o600,
      });
      return channelReply(response, 'file', subject, 200, {
        sha256: sha,
        size: bytes.length,
      });
    }
    if (request.method !== 'GET') {
      request.resume();
      return channelReply(
        response,
        'file',
        subject,
        405,
        botError(
          'BOT_INVALID_REQUEST',
          '只允许 GET 或 PUT',
          '请改用 GET 下载或 PUT 上传通道附件',
        ),
      );
    }
    request.resume();
    const receipt = request.headers['bot-delivery-receipt'];
    const intent =
      typeof receipt === 'string' && BOT_UUID.test(receipt)
        ? intents.get(receipt)
        : undefined;
    if (
      !intent ||
      intent.member !== member ||
      intent.subject !== sha256Of(JSON.stringify([state.issuer, subject])) ||
      intent.fileSha256 !== sha
    )
      return channelReply(
        response,
        'file',
        subject,
        403,
        botError(
          'BOT_CLIENT_FORBIDDEN',
          '未找到匹配当前成员与投递意图的附件',
          '请核对投递回执、成员身份及附件摘要是否一致',
        ),
      );
    const bytes = await verifiedFile(member, sha);
    if (!bytes)
      return channelReply(
        response,
        'file',
        subject,
        404,
        botError(
          'BOT_NOT_FOUND',
          '文件不存在或校验失败',
          '请核对文件摘要，若已过期请重新上传',
        ),
      );
    channelRequests.push({ action: 'file', subject, status: 200 });
    response.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': bytes.length,
      'content-disposition': 'attachment',
      etag: '"' + sha + '"',
    });
    response.end(bytes);
  }

  /** computeIntentPayload of hub/server/personal-bot.ts. */
  const intentPayload = (
    text: string,
    file?: { sha256: string; size: number; name: string },
  ) => {
    const textBytes = Buffer.from(text, 'utf8');
    const text_size = textBytes.length;
    const text_sha256 = text_size > 0 ? sha256Of(textBytes) : null;
    const file_sha256 = file ? file.sha256 : null;
    const file_size = file ? file.size : null;
    const name_sha256 = file ? sha256Of(Buffer.from(file.name, 'utf8')) : null;
    const size = text_size + (file_size ?? 0);
    const sha256 = sha256Of(
      JSON.stringify({
        file_sha256,
        file_size,
        name_sha256,
        text_sha256,
        text_size,
      }),
    );
    return {
      sha256,
      size,
      text_sha256,
      text_size,
      file_sha256,
      file_size,
      name_sha256,
    };
  };

  async function channelDoor(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ) {
    const state = channelState;
    if (!state) {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    const sha = url.pathname.startsWith('/api/bot-channel/v1/files/')
      ? decodeURIComponent(
          url.pathname.slice('/api/bot-channel/v1/files/'.length),
        )
      : undefined;
    if (sha === undefined && url.pathname !== '/api/bot-channel/v1') {
      request.resume();
      response.writeHead(404).end();
      return;
    }
    if (
      sha === undefined &&
      (request.method !== 'POST' ||
        request.headers.origin !== undefined ||
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers['content-type'] ?? '',
        ))
    ) {
      request.resume();
      return channelReply(
        response,
        'door',
        undefined,
        403,
        botError(
          'BOT_CLIENT_FORBIDDEN',
          '通道入口请求不被允许',
          '请使用不带 Origin 的 POST application/json 请求访问通道入口',
        ),
      );
    }
    const supplied = Buffer.from(request.headers.authorization ?? '');
    const expected = Buffer.from('Bearer ' + state.token);
    if (
      !state.enabled ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      request.resume();
      return channelReply(
        response,
        'door',
        undefined,
        401,
        botError(
          'BOT_UNAUTHENTICATED',
          '通道凭证无效或已停用',
          '请核对当前启用的私聊通道令牌后重试',
        ),
      );
    }
    if (sha !== undefined) return channelFile(request, response, sha);
    const bytes = await readBytes(request, 72 * 1024);
    if (bytes === 'too_large')
      return channelReply(
        response,
        'door',
        undefined,
        413,
        botError(
          'BOT_INVALID_REQUEST',
          '请求体超过 72 KiB 大小上限',
          '请精简请求内容至 72 KiB 以内后重试',
        ),
      );
    let data: unknown;
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch {
      return channelReply(
        response,
        'door',
        undefined,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '通道请求格式无效',
          '请发送合法的 JSON 请求体后重试',
        ),
      );
    }
    const op = parseChannelInput(data);
    if (!op)
      return channelReply(
        response,
        'door',
        undefined,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '通道请求字段无效',
          '请核对通道操作类型与必填字段后重试',
        ),
      );
    const action = String(op.action);
    const route = (subject: string) => ({
      source: 'channel',
      issuer: state.issuer,
      subject,
    });

    if (action === 'receipt') {
      const receipt = String(op.receipt);
      const intent = intents.get(receipt);
      if (!intent)
        return channelReply(
          response,
          action,
          undefined,
          404,
          botError(
            'BOT_NOT_FOUND',
            '未找到对应的投递意图记录',
            '请核对回执编号与所属通道后重试',
          ),
        );
      // The outcome the Hub keeps is the one the adapter's evidence supports: handleChannelReceipt
      const acknowledgment = op.acknowledgment as { code: number } | undefined;
      let outcome = String(op.state);
      if (outcome === 'issued')
        outcome =
          acknowledgment &&
          acknowledgment.code === 0 &&
          op.reached_target === true
            ? 'issued'
            : 'unknown';
      else if (outcome === 'target_rejected')
        outcome =
          acknowledgment &&
          acknowledgment.code !== 0 &&
          op.reached_target === true
            ? 'target_rejected'
            : 'unknown';
      else if (outcome === 'not_dispatched')
        outcome = op.reached_target === false ? 'not_dispatched' : 'unknown';
      const prior = channelReceipts.get(receipt);
      if (prior === undefined || prior === 'unknown')
        channelReceipts.set(receipt, outcome);
      const effective = channelReceipts.get(receipt)!;
      const result = await callHost({
        owner: 'channel',
        op: { action: 'receipt', receipt, state: effective },
        config: configFrame(),
        configVersion,
      });
      if (result.status >= 400) {
        const mapped = mapHostError(result.status, result.body);
        return channelReply(response, action, undefined, mapped.status, {
          code: mapped.code,
          message: mapped.message,
        });
      }
      return channelReply(
        response,
        action,
        undefined,
        result.status,
        result.body,
      );
    }

    if (action === 'next') {
      const claimed = await callHost({
        owner: 'channel',
        op: { action: 'claim', issuer: state.issuer },
        config: configFrame(),
        configVersion,
      });
      if (claimed.status !== 200) {
        const mapped = mapHostError(claimed.status, claimed.body);
        return channelReply(response, action, undefined, mapped.status, {
          code: mapped.code,
          message: mapped.message,
        });
      }
      const raw = isRecord(claimed.body) ? claimed.body.delivery : undefined;
      if (raw === undefined || raw === null)
        return channelReply(response, action, undefined, 200, {
          delivery: null,
        });
      const item = raw as {
        id: string;
        owner: string;
        subject: string;
        receipt: string;
        role: string;
        code?: string;
        text: string;
        file?: { sha256: string; size: number; name: string };
      };
      const refuse = (status: number, body: unknown) =>
        callHost({
          owner: 'channel',
          op: {
            action: 'receipt',
            receipt: item.receipt,
            state: 'not_dispatched',
          },
          config: configFrame(),
          configVersion,
        }).then(() =>
          channelReply(response, action, item.subject, status, body),
        );
      const member = bindings.get(item.subject);
      if (!member || member !== item.owner)
        return refuse(200, { delivery: null });
      if (
        item.file &&
        !(await verifiedFile(member, item.file.sha256, item.file.size))
      )
        return refuse(
          409,
          botError(
            'BOT_CONFLICT',
            '待投递的附件与当前本地文件状态冲突',
            '已向宿主回写未发出状态，请核对附件后重新发起发送',
          ),
        );
      const intent = intentPayload(item.text, item.file);
      if (intents.has(item.receipt))
        return channelReply(response, action, item.subject, 200, {
          delivery: null,
        });
      intents.set(item.receipt, {
        member,
        subject: sha256Of(JSON.stringify([state.issuer, item.subject])),
        fileSha256: intent.file_sha256,
      });
      return channelReply(response, action, item.subject, 200, {
        delivery: {
          subject: item.subject,
          receipt: item.receipt,
          role: item.role,
          ...(item.code ? { code: item.code } : {}),
          text: item.text,
          sha256: intent.sha256,
          size: intent.size,
          file: item.file ?? null,
          intent,
        },
      });
    }

    const subject = String(op.subject);
    if (action === 'bind-code') {
      // The code for an account the adapter was refused for, to be entered in the console: the one that still waits for the account,
      // else a new one that is good for ten minutes. 200 { code, expires_at }
      let issued = codeOfSubject.get(subject);
      if (issued === undefined || issued.expires <= Date.now()) {
        let code: string;
        do code = String(100000 + (randomBytes(4).readUInt32BE() % 900000));
        while (bindCodes.has(code));
        issued = { code, subject, expires: Date.now() + 600_000 };
        bindCodes.set(code, issued);
        codeOfSubject.set(subject, issued);
      }
      return channelReply(response, action, subject, 200, {
        code: issued.code,
        expires_at: new Date(issued.expires).toISOString(),
      });
    }
    const member = bindings.get(subject);
    if (!member)
      return channelReply(
        response,
        action,
        subject,
        403,
        botError(
          'CHANNEL_IDENTITY_UNBOUND',
          '外部身份未绑定有效成员',
          '请成员在控制台设置页扫码绑定外部身份并确认账号启用后重试',
        ),
      );
    if (action === 'authorize')
      return channelReply(response, action, subject, 200, { bound: true });
    if (!profile || !isEnabled(member))
      return channelReply(response, action, subject, 503, botDisabledBody());

    if (action === 'decide') {
      const key = [member, op.conversation, op.interactionId].join('|');
      const wanted = JSON.stringify([op.decision, op.answers ?? null]);
      const prior = decisions.get(key);
      if (prior !== undefined && prior !== wanted)
        return channelReply(
          response,
          action,
          subject,
          409,
          botError(
            'BOT_CONFLICT',
            '该交互请求已有不同的决定记录',
            '不能对同一个等待决定提交不同的结果',
          ),
        );
      decisions.set(key, wanted);
      await mkdir(workspaceDirOfId(member), { recursive: true, mode: 0o700 });
      const result = await callHost(
        hostFrameFor(
          member,
          {
            action: 'decide',
            conversation: op.conversation,
            interactionId: op.interactionId,
            decision: op.decision,
            ...(op.answers ? { answers: op.answers } : {}),
          },
          route(subject),
        ),
      );
      if (result.status >= 400) {
        const mapped = mapHostError(result.status, result.body);
        return channelReply(response, action, subject, mapped.status, {
          code: mapped.code,
          message: mapped.message,
        });
      }
      return channelReply(
        response,
        action,
        subject,
        result.status,
        result.body,
      );
    }

    // inbound
    const files = (op.files ?? []) as {
      sha256: string;
      size: number;
      name: string;
    }[];
    if (String(op.text).trim() === '' && files.length === 0)
      return channelReply(
        response,
        action,
        subject,
        400,
        botError(
          'BOT_INVALID_REQUEST',
          '入站消息内容与附件不能同时为空',
          '请提供非空消息文本或至少一个有效附件后重试',
        ),
      );
    // RFC 9562 version 8 request id made from the message's identity
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          state.issuer,
          state.options.bot,
          subject,
          op.platformId,
        ]),
      )
      .digest();
    hash[6] = (hash[6]! & 15) | 0x80;
    hash[8] = (hash[8]! & 63) | 0x80;
    const hex = hash.subarray(0, 16).toString('hex');
    const requestId = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20),
    ].join('-');
    const fingerprint = JSON.stringify([member, op.text, files]);
    const known = inbounds.get(requestId);
    if (known !== undefined && known !== fingerprint)
      return channelReply(
        response,
        action,
        subject,
        409,
        botError(
          'BOT_CONFLICT',
          '入站消息请求与既有记录不一致',
          '请核对平台消息编号与内容，勿用同一消息编号提交不同载荷',
        ),
      );
    await mkdir(filesDirOfId(member), { recursive: true, mode: 0o700 });
    for (const file of files) {
      const staged = await stagedBytes(member, file.sha256, file.size);
      if (!staged && !(await verifiedFile(member, file.sha256, file.size)))
        return channelReply(
          response,
          action,
          subject,
          400,
          botError(
            'BOT_INVALID_REQUEST',
            '附件尚未暂存或校验失败',
            '请先将附件完整上传至通道暂存区后再发送入站消息',
          ),
        );
    }
    inbounds.set(requestId, fingerprint);
    // The staged files become the member's own (his file area) and appear in his workspace
    for (const file of files) {
      const stagedPath = join(stagingDirOfId(member), file.sha256);
      const destPath = join(filesDirOfId(member), file.sha256);
      if (await stagedBytes(member, file.sha256, file.size)) {
        await link(stagedPath, destPath).catch(() => undefined);
        await rm(stagedPath, { force: true });
      }
      const inbox = join(workspaceDirOfId(member), 'inbox');
      await mkdir(inbox, { recursive: true, mode: 0o700 });
      const safe =
        file.name.replace(/[^\p{L}\p{N}._-]/gu, '_').slice(0, 120) || 'file';
      await link(
        destPath,
        join(inbox, file.sha256.slice(0, 16) + '_' + safe),
      ).catch(() => undefined);
    }
    await mkdir(workspaceDirOfId(member), { recursive: true, mode: 0o700 });
    const result = await callHost(
      hostFrameFor(
        member,
        {
          action: 'inbound',
          request: requestId,
          text: op.text,
          files: op.files,
          ...(op.interaction ? { interaction: op.interaction } : {}),
        },
        route(subject),
      ),
    );
    if (result.status >= 400) {
      const mapped = mapHostError(result.status, result.body);
      return channelReply(response, action, subject, mapped.status, {
        code: mapped.code,
        message: mapped.message,
      });
    }
    return channelReply(response, action, subject, result.status, {
      accepted: result.status === 200,
    });
  }

  /** What the Hub tells the adapter over its own socket (channel.sock): refreshChannel of hub/server/personal-bot.ts. */
  const callChannelSocket = (frame: unknown) =>
    new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const bytes = Buffer.from(JSON.stringify(frame));
      const req = httpRequest(
        {
          socketPath: join(hostDir, 'channel.sock'),
          path: '/chat',
          method: 'POST',
          signal: AbortSignal.timeout(20000),
          headers: {
            'content-type': 'application/json',
            'content-length': bytes.length,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('error', reject);
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            try {
              resolve({
                status: res.statusCode ?? 503,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              });
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on('error', reject);
      req.end(bytes);
    });

  function enableChannel(options: FakeHubChannelOptions): FakeHubChannel {
    // Without an application the bot itself stands for the enterprise
    const issuer = sha256Of(
      JSON.stringify(['bot-identity-v1', options.tenant ?? options.bot]),
    );
    const state = {
      options,
      token: randomBytes(32).toString('base64url'),
      enabled: true,
      issuer,
      channelId: sha256Of(JSON.stringify([issuer, options.bot])),
    };
    channelState = state;
    const configureFrame = () => ({
      action: 'configure',
      ...(options.tenant !== undefined
        ? {
            identity: {
              tenant: options.tenant,
              application: options.application,
              secret: options.applicationSecret,
            },
          }
        : {}),
      channel: {
        bot: options.bot,
        secret: options.botSecret,
        token: state.token,
        hub: hub.origin,
      },
    });
    const handle: FakeHubChannel = {
      token: state.token,
      configureFrame,
      async sync() {
        const result = await callChannelSocket(configureFrame());
        if (result.status !== 200)
          throw new Error(
            'the channel adapter did not take the configuration: ' +
              JSON.stringify(result.body),
          );
      },
      disable() {
        state.enabled = false;
      },
      bind(subject, member) {
        bindings.set(subject, idOf(member));
      },
      async enterCode(member, code) {
        const issued = bindCodes.get(code);
        if (issued === undefined || issued.expires <= Date.now()) return false;
        bindCodes.delete(code);
        codeOfSubject.delete(issued.subject);
        bindings.set(issued.subject, idOf(member));
        const told = await callChannelSocket({
          action: 'notify',
          subject: issued.subject,
          code: 'bound',
          member,
        });
        return (
          told.status === 200 &&
          (told.body as { sent?: unknown } | null)?.sent === true
        );
      },
      unbind(subject) {
        bindings.delete(subject);
      },
      requests: channelRequests,
      receipts: channelReceipts,
    };
    channelHandle = handle;
    return handle;
  }

  return {
    dataDir: options.dataDir,
    hostDir,
    memberId: idOf,
    signIn(name, label = randomUUID().slice(0, 8)) {
      const id = idOf(name);
      const token =
        'bot-token-' + name + '-' + label + '-' + randomUUID().slice(0, 8);
      hub.tokens.set(token, 'synthetic-client');
      tokenMember.set(token, id);
      return token;
    },
    revokeToken(token) {
      hub.tokens.delete(token);
      tokenMember.delete(token);
    },
    setEnabled: (name, enabled) => void enablement.set(idOf(name), enabled),
    setScope: (next) => void (scope = next),
    setConcurrencyLimit: (limit) => void (concurrencyLimit = limit),
    async setModel(next) {
      profile = next;
      configVersion++;
      await tellHost();
    },
    syncHost: tellHost,
    deny(name, tool) {
      const id = idOf(name);
      refusals.set(id, (refusals.get(id) ?? new Set()).add(tool));
    },
    hold(tool) {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>(
        (resolve) => (reached = resolve),
      );
      const released = new Promise<void>((resolve) => (release = resolve));
      releases.push(release);
      holds.set(tool, { reached, released });
      return { reached: reachedPromise, release };
    },
    releaseHolds() {
      for (const release of releases) release();
    },
    frames,
    sent,
    workspaceDir: (name) => workspaceDirOfId(idOf(name)),
    sealedSecrets: (name) => memberCopies(idOf(name)),
    async handle(request, response, url) {
      if (url.pathname === '/api/bot/v1') return chat(request, response);
      if (
        url.pathname === '/api/bot/v1/member-secrets' ||
        url.pathname.startsWith('/api/bot/v1/member-secrets/')
      )
        return secretsRoute(
          request,
          response,
          url.pathname.slice('/api/bot/v1/member-secrets'.length),
        );
      if (url.pathname.startsWith('/api/bot/v1/files/'))
        return filesRoute(
          request,
          response,
          decodeURIComponent(url.pathname.slice('/api/bot/v1/files/'.length)),
        );
      request.resume();
      response.writeHead(404).end();
    },
    enableChannel,
    get channel() {
      return channelHandle;
    },
    handleChannel: channelDoor,
    memberOfAuthorization,
    isDenied: (member, tool) => refusals.get(member)?.has(tool) === true,
    async waitHold(tool) {
      const held = holds.get(tool);
      if (!held) return;
      holds.delete(tool);
      held.reached();
      await held.released;
    },
  };
}

// A stand-in for a Circle Hub on loopback, written for the story tests. It is only what Circle can see of a Hub:
// the discovery document a person's address leads to, the MCP authorization of any server (registration, a sign-in
// page that approves at once, PKCE, tokens, revocation), the MCP endpoint with a few tools, and the /local-tools
// routes a pack's client files are served from. Every address is loopback or example.test; every name is synthetic.
// The answers of list_task_packs are the Hub's contracts: a tool result is two blocks of text for a person (a layout,
// not JSON, then a note on quoting), the structure, and isError; the structure is a strict object (call_result, errors,
// trace, packs of PackSummary, index of PackIndexRow), a pack's digest is the SHA-256 of its manifest in canonical JSON,
// and local_tools has count, files and install, nothing else.
import { createHash, randomUUID } from 'node:crypto';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Server as TlsServer } from 'node:tls';
import { join } from 'node:path';
import { writePrivateJson } from '../../../src/settings.js';
import { cleanupServer } from '../../helpers.js';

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
  calls: { tool: string; authorization?: string }[];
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
  /** Presents another certificate from now on (a Hub served over HTTPS). */
  replaceCertificate(tls: {
    key: string | Buffer;
    cert: string | Buffer;
  }): void;
}

export interface FakeHubOptions {
  /** Serve HTTPS with this key and certificate. */
  tls?: { key: string | Buffer; cert: string | Buffer };
  /** Packs listed from the start. */
  packs?: PublishedPack[];
  /** The lowest Circle the Hub needs, as its discovery document says (MAJOR.MINOR.PATCH). */
  minCircleVersion?: string;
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
    const signedIn = bearer !== undefined && hub.tokens.has(bearer);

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
        structured: { call_result: 'ok' | 'error' } & Record<string, unknown>,
        layout: string,
        note: string,
      ) => ({
        content: [
          { type: 'text', text: layout },
          { type: 'text', text: note },
        ],
        structuredContent: structured,
        isError: structured.call_result === 'error',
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
          tools: ['list_task_packs', 'get_nodes'].map((name) => ({
            name,
            description: `Synthetic ${name}.`,
            inputSchema: { type: 'object', properties: {} },
            annotations: { readOnlyHint: true },
          })),
        };
      else if (rpc.method === 'tools/call') {
        const tool = String(rpc.params?.name);
        hub.calls.push({ tool, ...(authorization ? { authorization } : {}) });
        if (tool === 'list_task_packs') {
          const rows = [...listed.values()];
          result = toolResult(
            {
              call_result: 'ok',
              errors: [],
              trace: randomUUID(),
              packs: rows.map((pack) => pack.summary),
              index: rows.map((pack) => pack.row),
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

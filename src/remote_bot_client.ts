import { parseBearerChallenge } from './mcp_auth.js';
import {
  buildMcpConnections,
  backgroundMcpConnection,
  type McpBearerConnection,
} from './mcp_loader.js';
import { loadSettings } from './settings.js';
import { loadSecrets } from './secrets.js';
import { HUB_SERVER } from './hub_connection.js';
import { MEMBER_SECRET_KEY_HEADER } from './member_secret_seal.js';
import { prepareMemberSecrets, type HubRequest } from './remote_bot_secrets.js';
import { buildVersion } from './build_info.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const BOT_CODE_FALLBACKS: Readonly<Record<string, string>> = {
  BOT_VERSION_MISMATCH: 'client version outdated',
  BOT_VERSION_INVALID: 'invalid bot client version',
  BOT_DISABLED: 'remote bot disabled',
  BOT_CLIENT_FORBIDDEN: 'oauth client token rejected',
  BOT_UNAUTHENTICATED: 'bot sign-in expired',
  BOT_NOT_FOUND: 'remote bot resource not found',
  BOT_CONFLICT: 'remote bot state conflict',
  BOT_QUOTA_EXCEEDED: 'bot attachment quota exceeded',
  BOT_INVALID_REQUEST: 'invalid remote bot request',
  BOT_BUSY: 'remote bot busy',
  BOT_REQUEST_TIMEOUT: 'remote bot request timed out',
  BOT_UPSTREAM_UNAVAILABLE: 'remote bot unavailable',
};

export interface BotHistoryEvent {
  cursor: number;
  id: string;
  request: string;
  role: string;
  code?: string;
  text: string;
  at: string;
  delivery?: string | null;
  files?: { name: string; size: number; sha256: string }[];
}

export interface BotHistoryResponse {
  binding: string;
  queued: { request: string; at: string; text: string }[];
  fileDeliveries?: { id: string; slot: number; state: string }[];
  question: string | null;
  deliveries?: { id: string; state: string }[];
  events: BotHistoryEvent[];
  active: { request: string; draft: string } | null;
}

export interface BotDiscoverResponse {
  id: string;
  current: string;
  version?: string;
  binding: string;
}

export class RemoteBotError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly remoteMessage?: string;
  readonly scope?: string;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      remoteMessage?: string;
      scope?: string;
    },
  ) {
    super(message);
    this.name = 'RemoteBotError';
    if (options?.status !== undefined) this.status = options.status;
    if (options?.code !== undefined) this.code = options.code;
    if (options?.remoteMessage !== undefined)
      this.remoteMessage = options.remoteMessage;
    if (options?.scope !== undefined) this.scope = options.scope;
  }
}

/** Reject plain HTTP endpoints beyond loopback before sending Bearer tokens or files. */
export function botServerUrl(server: string, path: string): URL {
  let url: URL;
  try {
    url = new URL(path, server);
  } catch {
    throw new Error('invalid remote bot server');
  }
  const protocol = url.protocol.toLowerCase();
  const hostname = url.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (protocol !== 'https:' && !(protocol === 'http:' && isLoopback)) {
    throw new Error('remote bot requires https or loopback http');
  }
  return url;
}

export async function parseRemoteBotError(
  response: Response,
  fallbackMessage: string,
): Promise<RemoteBotError> {
  let code: string | undefined;
  let remoteMessage: string | undefined;
  const contentType = response.headers.get('content-type') ?? '';
  if (/json/i.test(contentType)) {
    try {
      const text = await response.text();
      const parsed = JSON.parse(text) as {
        code?: unknown;
        message?: unknown;
      } | null;
      if (typeof parsed?.code === 'string' && parsed.code) code = parsed.code;
      if (typeof parsed?.message === 'string' && parsed.message)
        remoteMessage = parsed.message;
    } catch {
      // Ignore malformed JSON payloads and fall back to status/generic message.
    }
  } else {
    await response.body?.cancel();
  }
  const scope =
    response.status === 403
      ? parseBearerChallenge(response.headers.get('www-authenticate')).scope
      : undefined;
  const message =
    remoteMessage ??
    (code ? BOT_CODE_FALLBACKS[code] : undefined) ??
    fallbackMessage;
  return new RemoteBotError(message, {
    status: response.status,
    code,
    remoteMessage,
    scope,
  });
}

export function remoteBotPort(home: string, binding?: string) {
  const connection = buildMcpConnections(
    loadSettings(home).mcpServers,
  ).connections.find((c) => c.name === HUB_SERVER);
  if (!connection) throw new Error('remote bot unavailable');
  const port = backgroundMcpConnection(home, connection, () =>
    loadSecrets(home),
  );
  if (binding !== undefined && port.binding !== binding)
    throw new Error('remote bot connection changed');
  return port;
}

export async function fetchWithRefresh(
  port: McpBearerConnection,
  signal: AbortSignal,
  attempt: (token: string) => Promise<Response>,
) {
  const send = (token: string) => {
    port.assertActive();
    return attempt(token);
  };
  const token = await port.token(signal);
  let response = await send(token);
  if (response.status === 401) {
    await response.body?.cancel();
    response = await send(await port.token(signal, token));
  }
  port.assertActive();
  return response;
}

/**
 * What the Hub's contract (ChatOperationV2) calls what a window asks of the bot. A window says `list`, `search` and
 * `approve`; on the wire they are `list_conversations` and `decide`. The contract has no `switch`, `deliverables` or
 * `read_deliverable`: a conversation is opened by reading it, and a delivered file is downloaded from the member's file area.
 */
const WIRE_OPERATIONS = new Set([
  'discover',
  'history',
  'list_conversations',
  'send',
  'stop',
  'new',
  'set_mode',
  'decide',
  'queue_status',
]);
const WINDOW_OPERATIONS = new Set(['list', 'search', 'approve']);
/** The decisions a window offers on an approval, and what the contract calls them. */
const DECISIONS: Readonly<Record<string, string>> = {
  approve: 'allow_once',
  always: 'allow_session',
  reject: 'deny',
};
/** The contract's page of a list: at most this many conversations, and the cursor of the next page. */
const LIST_PAGE = 100;

interface Planned {
  wire: Record<string, unknown>;
  /** A list the window asks whole: every page is read. */
  everyPage?: boolean;
  /** The contract has no time condition for a search: the pages are read and the conversations kept here. */
  window?: { after?: number; before?: number };
}

function instant(name: string, value: unknown): number | undefined {
  if (value === undefined) return undefined;
  const at = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  if (!Number.isFinite(at)) throw new Error(`invalid time in search: ${name}`);
  return at;
}

function plan(op: Record<string, unknown>): Planned {
  const action = String(op.action);
  if (WIRE_OPERATIONS.has(action)) return { wire: op };
  if (!WINDOW_OPERATIONS.has(action))
    throw new Error('unknown remote bot operation');
  if (action === 'approve') {
    const { approval_id, decision, ...rest } = op;
    const named =
      typeof decision === 'string' ? DECISIONS[decision] : undefined;
    if (typeof approval_id !== 'string' || !approval_id || !named)
      throw new Error('invalid approval decision');
    const { action: _action, ...kept } = rest;
    return {
      wire: {
        action: 'decide',
        ...kept,
        interactionId: approval_id,
        decision: named,
      },
    };
  }
  const { action: _action, query, file, after, before, ...rest } = op;
  const window = {
    after: instant('after', after),
    before: instant('before', before),
  };
  return {
    wire: {
      action: 'list_conversations',
      ...rest,
      ...(query !== undefined ? { query } : {}),
      ...(file !== undefined ? { file } : {}),
    },
    everyPage: true,
    ...(window.after !== undefined || window.before !== undefined
      ? { window }
      : {}),
  };
}

/**
 * One call to the Hub's routes for the secrets he saved in his own Circle (/api/bot/v1/member-secrets), signed in and renewed
 * as every call of this Circle to his bot is.
 */
function memberSecretRoute(
  port: McpBearerConnection,
  fetcher: typeof fetch,
): HubRequest {
  return async (method, path, body) => {
    const url = botServerUrl(port.server, path);
    const signal = AbortSignal.timeout(15000);
    const response = await fetchWithRefresh(port, signal, (token) =>
      fetcher(url, {
        method,
        redirect: 'error',
        signal,
        headers: {
          authorization: 'Bearer ' + token,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    if (!response.ok)
      throw await parseRemoteBotError(response, 'remote bot unavailable');
    return response.json();
  };
}

/** `key` is the key his own Circle seals the secrets he saved with: it goes with every call, and the Hub keeps it nowhere. */
async function post(
  port: McpBearerConnection,
  wire: Record<string, unknown>,
  fetcher: typeof fetch,
  key?: string,
): Promise<any> {
  const url = botServerUrl(port.server, '/api/bot/v1');
  const signal = AbortSignal.timeout(25000);
  const response = await fetchWithRefresh(port, signal, (token) =>
    fetcher(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'bot-client-version': buildVersion(),
        ...(key !== undefined ? { [MEMBER_SECRET_KEY_HEADER]: key } : {}),
      },
      body: JSON.stringify(wire),
    }),
  );
  if (!response.ok) {
    throw await parseRemoteBotError(response, 'remote bot unavailable');
  }
  return response.json();
}

interface ListedConversation {
  updatedAt?: unknown;
}

/** The whole list of conversations, page after page, and only those inside the time window when there is one. */
async function listed(
  port: McpBearerConnection,
  planned: Planned,
  fetcher: typeof fetch,
  key?: string,
): Promise<any> {
  const kept: ListedConversation[] = [];
  let first: Record<string, unknown> | undefined;
  let next: string | undefined;
  const seenCursors = new Set<string>(
    typeof planned.wire.cursor === 'string' && planned.wire.cursor
      ? [planned.wire.cursor]
      : [],
  );
  for (;;) {
    const result = await post(
      port,
      {
        limit: LIST_PAGE,
        ...planned.wire,
        ...(next !== undefined ? { cursor: next } : {}),
      },
      fetcher,
      key,
    );
    first ??= result;
    const items = Array.isArray(result.conversations)
      ? (result.conversations as ListedConversation[])
      : [];
    kept.push(...items);
    const cursor =
      typeof result.nextCursor === 'string' && result.nextCursor
        ? result.nextCursor
        : undefined;
    if (cursor === undefined || seenCursors.has(cursor)) {
      next = cursor !== undefined ? cursor : undefined;
      break;
    }
    seenCursors.add(cursor);
    next = cursor;
  }
  const { after, before } = planned.window ?? {};
  const conversations =
    after === undefined && before === undefined
      ? kept
      : kept.filter((item) => {
          const at =
            typeof item.updatedAt === 'string'
              ? Date.parse(item.updatedAt)
              : Number.NaN;
          // A conversation whose time is not known cannot be said to lie inside a window
          if (!Number.isFinite(at)) return false;
          return (
            (after === undefined || at >= after) &&
            (before === undefined || at <= before)
          );
        });
  const { nextCursor: _read, ...rest } = first ?? {};
  return {
    ...rest,
    conversations,
    // A list longer than the pages read says so instead of passing for the whole
    ...(next !== undefined ? { nextCursor: next } : {}),
  };
}

export async function remoteBotRequest(
  port: McpBearerConnection,
  payload: Record<string, unknown>,
  fetcher = fetch,
) {
  const { binding, ...op } = payload;
  if (op.action !== 'discover' && binding !== port.binding)
    throw new Error('remote bot connection changed');
  const planned = plan(op);
  // The secrets he saved in his own Circle are kept sealed on the Hub for his bot, and the key goes with the call
  const key = await prepareMemberSecrets(
    port,
    String(planned.wire.action),
    memberSecretRoute(port, fetcher),
  );
  const result = planned.everyPage
    ? await listed(port, planned, fetcher, key)
    : await post(port, planned.wire, fetcher, key);
  return { ...result, binding: port.binding };
}

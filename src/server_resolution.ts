import { parseStrictJson } from './knowledge/strict-json.js';
import { validateAnswer } from './knowledge/protocol.js';
import { parseMinCircleVersion } from './circle_version_gate.js';
import { untrustedCertificateOf } from './tls_trust.js';

export const SYNC_V1_TEMPLATE_PREFIX = '/api/sync/v1';
export const DISCOVERY_PATH = '/.well-known/knowledge-sync';

export interface McpToolUse {
  tool: string;
  argument: string;
  fixed?: Record<string, string | boolean>;
}
export interface ProtectedResourceMetadata {
  resource: string;
  resourceMetadata: string | null;
  bearerMethodsSupported: string[] | null;
}
export const SYNC_ITEM_KINDS = Object.freeze(['pack_manifest'] as const);

export interface ServerDiscovery {
  source: 'document' | 'fallback';
  origin: string;
  syncBase: string;
  capabilities: readonly string[];
  /** Sync object kinds declared by the server for v1; omitted when the server does not send `object_kinds`. */
  objectKinds?: readonly string[];
  localToolsBase: string;
  mcp: Readonly<Record<string, McpToolUse>>;
  minCircleVersion?: string;
  authorization?: ProtectedResourceMetadata;
}

/** Item kinds synced over `/api/sync/v1`. Absent `objectKinds` defaults to `SYNC_ITEM_KINDS` (`['pack_manifest']`). */
export function syncedItemKinds(
  discovery: Pick<ServerDiscovery, 'objectKinds'> | undefined,
): readonly string[] {
  if (!discovery || discovery.objectKinds === undefined) return SYNC_ITEM_KINDS;
  const declared = new Set(discovery.objectKinds);
  return SYNC_ITEM_KINDS.filter((kind) => declared.has(kind));
}
export class DiscoveryError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'DiscoveryError';
  }
}

const trimSlashes = (path: string): string => path.replace(/\/+$/, '');
export function serverBaseUrl(url: string): string {
  const trimmed = trimSlashes(url.trim());
  return trimmed.endsWith('/mcp') ? trimmed.slice(0, -4) : trimmed;
}
export function safeServerUrl(value: string, allowHttp = false): URL {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !['https:', 'http:'].includes(url.protocol) ||
    (url.protocol === 'http:' &&
      !allowHttp &&
      !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
  )
    throw Error(
      'server URL must be HTTPS or loopback HTTP without credentials',
    );
  return url;
}

export function fallbackDiscovery(
  entry: string,
  allowHttp = false,
): ServerDiscovery {
  const url = safeServerUrl(entry, allowHttp),
    base = serverBaseUrl(url.href);
  return Object.freeze({
    source: 'fallback',
    origin: url.origin,
    syncBase: base + SYNC_V1_TEMPLATE_PREFIX,
    capabilities: Object.freeze([]),
    localToolsBase: base + '/local-tools',
    // Without a discovery document, no MCP capabilities are declared.
    mcp: Object.freeze({}),
  });
}

export function parseDiscovery(
  value: unknown,
  entry: string,
  allowHttp = false,
): ServerDiscovery {
  try {
    validateAnswer('knowledge-sync-discovery@1', value);
  } catch {
    throw new DiscoveryError(
      'discovery document is not knowledge-sync-discovery@1',
      false,
    );
  }
  const doc = value as {
    issuer: string;
    sync: {
      versions: {
        version: string;
        base_url: string;
        capabilities: string[];
        object_kinds?: unknown;
      }[];
    };
    local_tools: { base_url: string };
    min_circle_version?: unknown;
    mcp?: { endpoint: string };
    authorization?: {
      resource: string;
      resource_metadata?: string | null;
      resourceMetadata?: string | null;
      bearer_methods_supported?: string[] | null;
      bearerMethodsSupported?: string[] | null;
    };
  };
  const origin = safeServerUrl(entry, allowHttp).origin;
  const sameOrigin = (url: string): string => {
    const parsed = safeServerUrl(url, allowHttp);
    if (parsed.origin !== origin)
      throw new DiscoveryError(
        'discovery document names another origin',
        false,
      );
    return trimSlashes(parsed.href);
  };
  if (trimSlashes(new URL(doc.issuer).href) !== origin)
    throw new DiscoveryError(
      'discovery issuer is not the requested origin',
      false,
    );
  const v1 = doc.sync.versions.find((v) => v.version === 'v1');
  if (!v1)
    throw new DiscoveryError('server offers no knowledge-sync v1', false);
  let objectKinds: readonly string[] | undefined;
  if (v1.object_kinds !== undefined) {
    if (
      !Array.isArray(v1.object_kinds) ||
      v1.object_kinds.some(
        (kind) => typeof kind !== 'string' || kind.length === 0,
      ) ||
      !v1.object_kinds.every(
        (kind, i, list) => i === 0 || (list[i - 1] as string) < kind,
      )
    )
      throw new DiscoveryError(
        'discovery object_kinds must be sorted unique non-empty strings',
        false,
      );
    objectKinds = Object.freeze([...v1.object_kinds]);
  }
  const mcp: Record<string, McpToolUse> = {};
  const metaUrl =
    doc.authorization?.resource_metadata ??
    doc.authorization?.resourceMetadata ??
    null;
  const methods =
    doc.authorization?.bearer_methods_supported ??
    doc.authorization?.bearerMethodsSupported ??
    null;
  const minCircleVersion = parseMinCircleVersion(doc.min_circle_version);
  return Object.freeze({
    source: 'document',
    origin,
    syncBase: sameOrigin(v1.base_url),
    capabilities: Object.freeze([...v1.capabilities]),
    ...(objectKinds !== undefined ? { objectKinds } : {}),
    localToolsBase: sameOrigin(doc.local_tools.base_url),
    mcp: Object.freeze(mcp),
    ...(minCircleVersion ? { minCircleVersion } : {}),
    ...(doc.authorization
      ? {
          authorization: Object.freeze({
            resource: sameOrigin(doc.authorization.resource),
            resourceMetadata: metaUrl ? sameOrigin(metaUrl) : null,
            bearerMethodsSupported: methods ? [...methods] : null,
          }),
        }
      : {}),
  });
}

export async function discoverServer(
  entry: string,
  options: {
    fetcher?: typeof fetch;
    signal?: AbortSignal;
    timeoutMs?: number;
    allowHttp?: boolean;
  } = {},
): Promise<ServerDiscovery> {
  const allowHttp = options.allowHttp ?? false;
  const origin = safeServerUrl(entry, allowHttp).origin;
  const signal = AbortSignal.any([
    options.signal ?? new AbortController().signal,
    AbortSignal.timeout(options.timeoutMs ?? 15000),
  ]);
  let response: Response;
  try {
    response = await (options.fetcher ?? fetch)(origin + DISCOVERY_PATH, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (untrustedCertificateOf(error)) throw error;
    throw new DiscoveryError('discovery document unavailable', true);
  }
  if (response.status === 404 || response.status === 410) {
    await response.body?.cancel();
    return fallbackDiscovery(entry, allowHttp);
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new DiscoveryError(
      `discovery document unavailable (HTTP ${response.status})`,
      response.status >= 500 || response.status === 429,
    );
  }
  const chunks: Uint8Array[] = [];
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        chunks.push(part.value);
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof DiscoveryError) throw error;
      throw new DiscoveryError('discovery document unavailable', true);
    } finally {
      await reader.cancel().catch(() => {});
    }
  }
  if (
    !/^application\/(?:[\w.+-]+\+)?json(?:;|$)/i.test(
      response.headers.get('content-type') ?? '',
    )
  )
    throw new DiscoveryError('discovery document is not JSON', false);
  let value: unknown;
  try {
    value = parseStrictJson(
      new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        Buffer.concat(chunks),
      ),
    );
  } catch {
    throw new DiscoveryError('discovery document is not JSON', false);
  }
  return parseDiscovery(value, entry, allowHttp);
}

export function mcpOperation(
  discovery: Pick<ServerDiscovery, 'mcp'>,
  capability: string,
  members: Record<string, unknown>,
): { tool: string; args: Record<string, unknown> } | null {
  const use = discovery.mcp[capability];
  if (!use) return null;
  return {
    tool: use.tool,
    args: { [use.argument]: { ...members, ...(use.fixed ?? {}) } },
  };
}

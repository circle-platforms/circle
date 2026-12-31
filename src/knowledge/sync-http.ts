import {
  isNodeBufferBoundaryError,
  isV8StringBoundaryError,
  nodeBufferBoundaryError,
  SYNC_PROTOCOL,
  v8BoundaryError,
  validateAnswer,
} from './protocol.js';
import { parseStrictJson } from './strict-json.js';
import { formatJcs, sha256 } from './canonical.js';
import { wellFormedText } from './unicode.js';
import {
  DiscoveryError,
  fallbackDiscovery,
  safeServerUrl,
  SYNC_V1_TEMPLATE_PREFIX,
  type ServerDiscovery,
} from '../server_resolution.js';

export const operationDigest = (
  route: string,
  session: string | null,
  body: unknown,
): string =>
  sha256(
    formatJcs(
      session === null
        ? {
            path: SYNC_PROTOCOL.routes[route]!.path,
            ...(route === 'mode' ? { request: body } : { batch: body }),
          }
        : route === 'upload'
          ? { path: SYNC_PROTOCOL.routes[route]!.path, session, batch: body }
          : { path: SYNC_PROTOCOL.routes[route]!.path, session, request: body },
    ),
  );
export interface PurgeConfirmation {
  url: string;
  expiresAt: string;
}
export class SyncHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly state?: unknown,
    readonly retryAfterSeconds = 0,
    readonly detail?: string,
    readonly confirmation?: PurgeConfirmation,
  ) {
    super(`knowledge sync request failed: ${code}`);
  }
  get unknownCode(): boolean {
    return !SYNC_PROTOCOL.codes.includes(this.code);
  }
}
export function serverDetail(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.trim().length > 0 &&
    wellFormedText(value)
    ? value
    : undefined;
}
export function confirmationOf(value: unknown): PurgeConfirmation | undefined {
  const v = value as { url?: unknown; expires_at?: unknown } | undefined;
  if (
    !v ||
    typeof v.url !== 'string' ||
    typeof v.expires_at !== 'string' ||
    !Number.isFinite(Date.parse(v.expires_at))
  )
    return undefined;
  try {
    const url = new URL(v.url);
    if (
      !['https:', 'http:'].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return undefined;
    return { url: url.href, expiresAt: v.expires_at };
  } catch {
    return undefined;
  }
}
export interface SyncTransport {
  readonly discovery?: ServerDiscovery;
  resolve?(signal: AbortSignal): Promise<ServerDiscovery>;
  request<T>(
    route: string,
    options: {
      id?: string;
      query?: Record<string, string>;
      body?: unknown;
      schema?: string;
      signal: AbortSignal;
    },
  ): Promise<T>;
}
export class SyncHttp implements SyncTransport {
  readonly origin: string;
  private resolved?: ServerDiscovery;
  private resolving?: Promise<ServerDiscovery>;
  constructor(
    readonly server: string,
    private readonly token: (signal: AbortSignal) => Promise<string>,
    private readonly fetcher: typeof fetch = fetch,
    private readonly discover?: (
      signal: AbortSignal,
    ) => Promise<ServerDiscovery>,
  ) {
    try {
      this.origin = safeServerUrl(server).origin;
    } catch {
      throw Error(
        'sync requires HTTPS or loopback HTTP without URL credentials',
      );
    }
    if (!discover) this.resolved = fallbackDiscovery(server);
  }
  get discovery(): ServerDiscovery | undefined {
    return this.resolved;
  }
  async resolve(signal: AbortSignal): Promise<ServerDiscovery> {
    if (this.resolved) return this.resolved;
    this.resolving ??= this.discover!(signal).finally(() => {
      this.resolving = undefined;
    });
    try {
      this.resolved = await this.resolving;
    } catch (error) {
      signal.throwIfAborted();
      // Retried later, as the server being away is; `detail` is the server's own text, and there is none
      if (error instanceof DiscoveryError && error.retryable)
        throw new SyncHttpError(0, 'SOURCE_RETRYABLE');
      throw new TypeError(
        error instanceof Error ? error.message : 'discovery document invalid',
      );
    }
    return this.resolved;
  }
  async request<T>(
    route: string,
    options: {
      id?: string;
      query?: Record<string, string>;
      body?: unknown;
      schema?: string;
      signal: AbortSignal;
    },
  ): Promise<T> {
    const def = SYNC_PROTOCOL.routes[route];
    if (!def) throw Error('unknown sync route');
    if (options.id !== undefined && !/^[A-Za-z0-9_-]+$/.test(options.id))
      throw Error('invalid sync route identity');
    if (!def.path.startsWith(SYNC_V1_TEMPLATE_PREFIX + '/'))
      throw Error('unknown sync route template');
    const discovery = await this.resolve(options.signal);
    const url = new URL(
      discovery.syncBase +
        def.path
          .slice(SYNC_V1_TEMPLATE_PREFIX.length)
          .replace('{id}', options.id ?? ''),
    );
    if (url.origin !== this.origin) throw Error('sync base changed origin');
    for (const [k, v] of Object.entries(options.query ?? {}))
      url.searchParams.set(k, v);
    const bearer = await this.token(options.signal);
    options.signal.throwIfAborted();
    if (!bearer || /[\r\n]/.test(bearer))
      throw Error('sync bearer unavailable');
    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      try {
        serializedBody = JSON.stringify(options.body);
      } catch (error) {
        if (isV8StringBoundaryError(error))
          throw v8BoundaryError('sync HTTP request body', undefined, 'utf8');
        throw error;
      }
    }
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: def.method,
        headers: {
          authorization: `Bearer ${bearer}`,
          accept: 'application/json',
          'cache-control': 'no-store',
          ...(options.body === undefined
            ? {}
            : { 'content-type': 'application/json' }),
        },
        body: serializedBody,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        signal: options.signal,
      });
    } catch {
      options.signal.throwIfAborted();
      throw new SyncHttpError(0, 'SOURCE_RETRYABLE');
    }
    const chunks: Uint8Array[] = [];
    if (!response.body) throw new TypeError('sync response missing');
    const reader = response.body.getReader();
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        chunks.push(part.value);
      }
    } catch {
      options.signal.throwIfAborted();
      throw new SyncHttpError(0, 'SOURCE_RETRYABLE');
    } finally {
      await reader.cancel().catch(() => {});
    }
    let rawBytes: Buffer;
    try {
      rawBytes = Buffer.concat(chunks);
    } catch (error) {
      const totalBytes = chunks.reduce((n, c) => n + c.byteLength, 0);
      if (isNodeBufferBoundaryError(error))
        throw nodeBufferBoundaryError('sync HTTP response body', totalBytes);
      if (isV8StringBoundaryError(error))
        throw v8BoundaryError('sync HTTP response body', totalBytes, 'utf8');
      throw error;
    }
    let value: unknown;
    try {
      const text = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(rawBytes);
      value = parseStrictJson(text);
    } catch (error) {
      if (isV8StringBoundaryError(error))
        throw v8BoundaryError(
          'sync HTTP response body',
          rawBytes.byteLength,
          'utf8',
        );
      throw new TypeError('invalid sync JSON response');
    }
    if (!response.ok) {
      validateAnswer('personal-sync-error@1', value);
      const error = value as {
        code: string;
        state?: unknown;
        detail?: unknown;
        confirmation?: unknown;
      };
      const header = response.headers.get('retry-after');
      const seconds = header
        ? /^\d+$/.test(header)
          ? Number(header)
          : Math.max(0, Math.ceil((Date.parse(header) - Date.now()) / 1000))
        : 0;
      throw new SyncHttpError(
        response.status,
        error.code,
        error.state,
        Number.isFinite(seconds) ? seconds : 0,
        serverDetail(error.detail),
        error.code === 'SYNC_PURGE_CONFIRMATION_REQUIRED'
          ? confirmationOf(error.confirmation)
          : undefined,
      );
    }
    if (
      !/^application\/json(?:;|$)/i.test(
        response.headers.get('content-type') ?? '',
      )
    )
      throw new TypeError('invalid sync response media type');
    if (options.schema) validateAnswer(options.schema, value);
    return value as T;
  }
}

import { createHash, X509Certificate, type BinaryLike } from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { TrustedCertificates } from './browser/certificates.js';
import { privateHost } from './browser/hosts.js';
import { isCertificateError } from './net.js';
import { canonicalPath, ensureHome } from './paths.js';

const TRUSTED_CERTS_FILE = 'trusted-certificates.json';
const sessionTrustedByHome = new Map<string, Set<string>>();

export interface UntrustedCertificateChallenge {
  url: string;
  /** Normalized `host:port` (lowercase, brackets retained for IPv6). */
  host: string;
  /** Unpadded `SHA256:<base64>` digest of the leaf certificate DER bytes. */
  fingerprint: string;
  /** Colon-separated hex SHA-256 fingerprint reported by OpenSSL/Node X509. */
  fingerprint256: string;
  subject: string;
  issuer: string;
  validTo: string;
  privateHost: boolean;
  reason: string;
}

export class UntrustedCertificateError extends Error {
  readonly code = 'UNTRUSTED_CERTIFICATE';
  readonly challenge: UntrustedCertificateChallenge;

  constructor(challenge: UntrustedCertificateChallenge, cause?: unknown) {
    super(
      `TLS certificate for ${challenge.host} is not trusted (${challenge.fingerprint})`,
      cause ? { cause } : undefined,
    );
    this.name = 'UntrustedCertificateError';
    this.challenge = challenge;
  }
}

export function normalizeTlsHost(rawHostOrUrl: string): string {
  const trimmed = rawHostOrUrl.trim();
  if (!trimmed) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    const port = parsed.port || (parsed.protocol === 'http:' ? '80' : '443');
    const hostname = parsed.hostname.toLowerCase();
    return `${hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname}:${port}`;
  }
  const lower = trimmed.toLowerCase();
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(lower);
  if (bracketed) {
    return `[${bracketed[1]}]:${bracketed[2] ?? '443'}`;
  }
  if (lower.includes(':') && isIP(lower) === 6) {
    return `[${lower}]:443`;
  }
  const colon = lower.lastIndexOf(':');
  if (colon > 0 && /^\d+$/.test(lower.slice(colon + 1))) {
    return `${lower.slice(0, colon)}:${lower.slice(colon + 1)}`;
  }
  return `${lower}:443`;
}

export function certificateSha256Base64(raw: BinaryLike): string {
  return (
    'SHA256:' +
    createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')
  );
}

function storeKey(host: string, fingerprint: string): string {
  return `${normalizeTlsHost(host)}\n${fingerprint}`;
}

function homeScopeKey(home?: string): string {
  return home ? canonicalPath(ensureHome(home)) : '__memory__';
}

function sessionSet(home?: string): Set<string> {
  const key = homeScopeKey(home);
  let set = sessionTrustedByHome.get(key);
  if (!set) {
    set = new Set<string>();
    sessionTrustedByHome.set(key, set);
  }
  return set;
}

export function trustedCertificatesPath(home: string): string {
  return join(ensureHome(home), TRUSTED_CERTS_FILE);
}

export function isCertificateTrusted(
  home: string | undefined,
  host: string,
  fingerprint: string,
): boolean {
  if (!host || !fingerprint) return false;
  const normalized = normalizeTlsHost(host);
  if (sessionSet(home).has(storeKey(normalized, fingerprint))) return true;
  if (!home) return false;
  return new TrustedCertificates(trustedCertificatesPath(home)).has(
    normalized,
    fingerprint,
  );
}

/**
 * Records user trust for a specific `(host, SHA256:<base64>)` certificate.
 * Session trust works immediately in-process without restart; persistent storage
 * (`0600` inside `0700`) is written ONLY when `permanent && privateHost(host)`.
 */
export function trustCertificate(
  home: string | undefined,
  host: string,
  fingerprint: string,
  permanent: boolean,
): { host: string; fingerprint: string; persisted: boolean } {
  const normalized = normalizeTlsHost(host);
  if (!normalized || !fingerprint) {
    throw new Error('certificate host and fingerprint are required');
  }
  sessionSet(home).add(storeKey(normalized, fingerprint));
  const persisted = Boolean(permanent && home && privateHost(normalized));
  if (persisted && home) {
    new TrustedCertificates(trustedCertificatesPath(home)).add(
      normalized,
      fingerprint,
    );
  }
  return { host: normalized, fingerprint, persisted };
}

export function untrustedCertificateOf(
  error: unknown,
): UntrustedCertificateChallenge | undefined {
  let current: unknown = error;
  for (let depth = 0; current && depth < 10; depth++) {
    if (current instanceof UntrustedCertificateError) return current.challenge;
    if (typeof current === 'object' && current !== null) {
      const record = current as { cause?: unknown };
      current = record.cause;
    } else {
      break;
    }
  }
  return undefined;
}

function leafDetailsFromCert(
  url: string,
  raw: Buffer,
  reason: string,
): UntrustedCertificateChallenge {
  const x509 = new X509Certificate(raw);
  const parsed = new URL(url);
  const host = normalizeTlsHost(parsed.href);
  const bare = parsed.hostname.replace(/^\[|\]$/g, '');
  return {
    url,
    host,
    fingerprint: certificateSha256Base64(x509.raw),
    fingerprint256: x509.fingerprint256,
    subject: x509.subject.replace(/\s*\n\s*/g, ', ') || parsed.hostname,
    issuer: x509.issuer.replace(/\s*\n\s*/g, ', ') || 'unknown',
    validTo: x509.validTo,
    privateHost: privateHost(bare),
    reason,
  };
}

function toNodeHeaders(
  headersInit?: HeadersInit,
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  if (!headersInit) return result;
  const headers = new Headers(headersInit);
  headers.forEach((value, name) => {
    const existing = result[name];
    if (existing === undefined) result[name] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else result[name] = [existing, value];
  });
  return result;
}

async function toReadableBody(
  body: RequestInit['body'],
): Promise<Buffer | Readable | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (Buffer.isBuffer(body)) return body;
  if (ArrayBuffer.isView(body))
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (body instanceof URLSearchParams)
    return Buffer.from(body.toString(), 'utf8');
  if (typeof (body as { getReader?: unknown }).getReader === 'function')
    return Readable.fromWeb(body as import('node:stream/web').ReadableStream);
  const response = new Response(body);
  return Buffer.from(await response.arrayBuffer());
}

function fromIncomingMessage(
  res: import('node:http').IncomingMessage,
): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  const status = res.statusCode ?? 200;
  const nullBody = status === 204 || status === 205 || status === 304;
  const body = nullBody
    ? null
    : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
  return new Response(body, {
    status,
    statusText: res.statusMessage ?? '',
    headers,
  });
}

async function probeLeafCertificate(
  url: URL,
  reason: string,
  signal?: AbortSignal,
): Promise<UntrustedCertificateChallenge | undefined> {
  const bare = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || '443');
  return new Promise((resolve) => {
    let settled = false;
    const done = (value?: UntrustedCertificateChallenge) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => done(undefined);
    const socket = tls.connect(
      {
        host: bare,
        port,
        ...(isIP(bare) === 0 ? { servername: bare } : {}),
        rejectUnauthorized: false,
      },
      () => {
        try {
          const peer = socket.getPeerCertificate(false);
          if (peer?.raw) {
            done(leafDetailsFromCert(url.href, peer.raw, reason));
            return;
          }
        } catch {
          /* Ignore inspection failures; caller rethrows original error. */
        }
        done(undefined);
      },
    );
    socket.setTimeout(5_000, () => done(undefined));
    socket.on('error', () => done(undefined));
    if (signal) {
      if (signal.aborted) {
        done(undefined);
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function connectPinnedTlsSocket(
  url: URL,
  bare: string,
  port: number,
  home: string | undefined,
  hostKey: string,
  signal?: AbortSignal,
): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    let handedOff = false;
    const fail = (err: unknown) => {
      if (handedOff) return;
      handedOff = true;
      signal?.removeEventListener('abort', onAbort);
      reject(err);
    };
    const onAbort = () => {
      const reason =
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException('The operation was aborted.', 'AbortError');
      sock.destroy(reason);
      fail(reason);
    };
    const sock = tls.connect(
      {
        host: bare,
        port,
        ...(isIP(bare) === 0 ? { servername: bare } : {}),
        rejectUnauthorized: false,
      },
      () => {
        try {
          const peer = sock.getPeerCertificate(false);
          if (!peer?.raw) {
            const err = new Error('missing TLS certificate');
            sock.destroy(err);
            fail(err);
            return;
          }
          const fp = certificateSha256Base64(peer.raw);
          if (sock.authorized || isCertificateTrusted(home, hostKey, fp)) {
            handedOff = true;
            signal?.removeEventListener('abort', onAbort);
            resolve(sock);
            return;
          }
          const challenge = leafDetailsFromCert(
            url.href,
            peer.raw,
            String(sock.authorizationError || 'untrusted certificate'),
          );
          const err = new UntrustedCertificateError(challenge);
          sock.destroy(err);
          fail(err);
        } catch (err) {
          sock.destroy(err instanceof Error ? err : new Error(String(err)));
          fail(err);
        }
      },
    );
    sock.once('error', fail);
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function httpsFetchWithPinning(
  url: URL,
  init: RequestInit | undefined,
  home: string | undefined,
  probeChallenge: boolean,
): Promise<Response> {
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  const hostKey = normalizeTlsHost(url.href);
  const bare = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || '443');
  const method = (init?.method ?? 'GET').toUpperCase();
  const headers = toNodeHeaders(init?.headers);
  const body = await toReadableBody(init?.body);
  const sendRequest = async (
    allowTrustedPinning: boolean,
  ): Promise<Response> => {
    const pinnedSock = allowTrustedPinning
      ? await connectPinnedTlsSocket(url, bare, port, home, hostKey, signal)
      : undefined;
    const pinnedAgent = pinnedSock
      ? Object.assign(new https.Agent({ keepAlive: false }), {
          createConnection: () => pinnedSock,
        })
      : false;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        if (pinnedSock && !pinnedSock.destroyed) pinnedSock.destroy();
        reject(err);
      };
      const succeed = (response: Response) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        resolve(response);
      };
      const req = https.request(
        {
          protocol: 'https:',
          hostname: bare,
          port,
          path: url.pathname + url.search,
          method,
          headers,
          agent: pinnedAgent,
          ...(pinnedSock ? {} : { rejectUnauthorized: true }),
        },
        (res) => {
          const status = res.statusCode ?? 200;
          if (
            init?.redirect === 'error' &&
            status >= 300 &&
            status < 400 &&
            res.headers.location
          ) {
            res.resume();
            fail(new TypeError('redirect blocked'));
            return;
          }
          succeed(fromIncomingMessage(res));
        },
      );
      const onAbort = () => {
        const reason =
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException('The operation was aborted.', 'AbortError');
        req.destroy(reason);
        fail(reason);
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      req.on('error', fail);
      // Wait for TLS verification before streaming any credentials or body bytes.
      const sendBody = () => {
        if (body === undefined) {
          req.end();
        } else if (Buffer.isBuffer(body)) {
          req.end(body);
        } else {
          body.on('error', (err) => {
            req.destroy(err);
            fail(err);
          });
          body.pipe(req);
        }
      };
      req.once('socket', (sock) => {
        if (pinnedSock) {
          sendBody();
          return;
        }
        const tlsSock = sock as tls.TLSSocket;
        if (tlsSock.encrypted) {
          tlsSock.once('secureConnect', sendBody);
        } else {
          sendBody();
        }
      });
    });
  };

  try {
    return await sendRequest(false);
  } catch (error) {
    signal?.throwIfAborted();
    if (!isCertificateError(error)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    const challenge = await probeLeafCertificate(url, reason, signal);
    if (!challenge) throw error;
    if (isCertificateTrusted(home, hostKey, challenge.fingerprint)) {
      return await sendRequest(true);
    }
    if (!probeChallenge) throw error;
    throw new UntrustedCertificateError(challenge, error);
  }
}

/**
 * Returns a `fetch`-compatible function that honors system CAs and Circle's
 * trusted `(host, SHA256:<base64>)` store (persisted `0600` only for `privateHost`).
 * Unverified HTTPS certificates surface as `UntrustedCertificateError`.
 */
export function tlsAwareFetch(
  options: {
    home?: string;
    baseFetch?: typeof fetch;
  } = {},
): typeof fetch {
  const baseFetch = options.baseFetch ?? globalThis.fetch;
  return async (input, init) => {
    const rawUrl =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return baseFetch(input, init);
    }
    if (parsed.protocol !== 'https:') {
      return baseFetch(input, init);
    }
    const mergedInit: RequestInit | undefined =
      typeof input === 'string' || input instanceof URL
        ? init
        : {
            method: init?.method ?? input.method,
            headers: init?.headers ?? input.headers,
            body: init?.body ?? input.body,
            redirect: init?.redirect ?? input.redirect,
            signal: init?.signal ?? input.signal,
          };
    return httpsFetchWithPinning(parsed, mergedInit, options.home, true);
  };
}

/** Formats a multi-line summary of an untrusted certificate for terminal prompts. */
export function formatCertificatePrompt(
  challenge: UntrustedCertificateChallenge,
): string {
  return [
    'Circle encountered an untrusted HTTPS certificate',
    `host: ${challenge.host}`,
    `site: ${challenge.url}`,
    `issued to: ${challenge.subject}`,
    `issued by: ${challenge.issuer}`,
    `valid until: ${challenge.validTo}`,
    `sha256: ${challenge.fingerprint256 || challenge.fingerprint}`,
    ...(!challenge.privateHost
      ? ['scope: public address (session-only trust, never saved to disk)']
      : []),
  ].join('\n');
}

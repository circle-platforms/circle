import { createHash } from 'node:crypto';
import { validateLocalSyncObject } from './local-objects.js';
import {
  isObjectId,
  isV8StringBoundaryError,
  V8_MAX_UTF8_BYTES,
  v8BoundaryError,
  validateSync,
} from './protocol.js';
import { parseStrictJson } from './strict-json.js';
import type { SyncObject } from './types.js';
import { wellFormedText } from './unicode.js';

export const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');
export function normalizeSyncText(value: string): string {
  if (!wellFormedText(value)) throw new TypeError('malformed Unicode');
  return value
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .normalize('NFC');
}
export function formatJcs(
  value: unknown,
  options: { normalizeText?: boolean } = {},
  seen: WeakSet<object> = new WeakSet(),
): string {
  if (value === null) return 'null';
  if (typeof value === 'string')
    return JSON.stringify(
      options.normalizeText ? normalizeSyncText(value) : value,
    );
  if (typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('sync nesting cycle');
    seen.add(value);
    try {
      return (
        '[' + value.map((v) => formatJcs(v, options, seen)).join(',') + ']'
      );
    } finally {
      seen.delete(value);
    }
  }
  if (
    value &&
    typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    if (seen.has(value)) throw new TypeError('sync nesting cycle');
    seen.add(value);
    try {
      if (!options.normalizeText)
        return (
          '{' +
          Object.keys(value)
            .sort()
            .map(
              (key) =>
                JSON.stringify(key) +
                ':' +
                formatJcs(
                  (value as Record<string, unknown>)[key],
                  options,
                  seen,
                ),
            )
            .join(',') +
          '}'
        );
      const mapped = new Map<string, unknown>();
      for (const [key, item] of Object.entries(value)) {
        const normalized = normalizeSyncText(key);
        if (mapped.has(normalized))
          throw new TypeError('normalized member collision');
        mapped.set(normalized, item);
      }
      return (
        '{' +
        [...mapped.keys()]
          .sort()
          .map(
            (key) =>
              JSON.stringify(key) +
              ':' +
              formatJcs(mapped.get(key), options, seen),
          )
          .join(',') +
        '}'
      );
    } finally {
      seen.delete(value);
    }
  }
  throw new TypeError('non-JSON sync value');
}
export function encodeSyncObject(
  input: unknown,
  options: { wire?: boolean } = {},
): Buffer {
  let json: string;
  try {
    json = formatJcs(input, { normalizeText: true });
  } catch (error) {
    if (isV8StringBoundaryError(error))
      throw v8BoundaryError('sync object JSON', undefined, 'utf8');
    throw error;
  }
  const bytes = Buffer.from(json);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (error) {
    if (isV8StringBoundaryError(error))
      throw v8BoundaryError('sync object JSON', bytes.length, 'utf8');
    throw error;
  }
  if (options.wire) validateSync('personal-sync-object@1', parsed);
  else validateLocalSyncObject(parsed);
  return bytes;
}
export const computeObjectDigest = (input: unknown): string =>
  sha256(encodeSyncObject(input));
export function decodeSyncObject(
  bytes: Uint8Array,
  expected: string,
  options: { wire?: boolean } = {},
): SyncObject {
  if (!isObjectId(expected)) throw new TypeError('invalid object identity');
  if (bytes.byteLength > V8_MAX_UTF8_BYTES)
    throw v8BoundaryError('sync object UTF-8', bytes.byteLength, 'utf8');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch (error) {
    if (isV8StringBoundaryError(error))
      throw v8BoundaryError('sync object UTF-8', bytes.byteLength, 'utf8');
    throw error;
  }
  const value = parseStrictJson(text);
  const encoded = encodeSyncObject(value, options);
  if (!Buffer.from(bytes).equals(encoded))
    throw new TypeError('noncanonical sync object');
  if (sha256(encoded) !== expected)
    throw new TypeError('sync object hash mismatch');
  return value as SyncObject;
}

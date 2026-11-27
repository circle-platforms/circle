import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  scryptSync,
} from 'node:crypto';

export const SYNC_BLOB_SCHEMA = 'encrypted-blob@1' as const;
export const SYNC_WRAP_SCHEMA = 'wrapped-sync-key@1' as const;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface SyncBlobAadParts {
  userId: string;
  kind: string;
  itemId: string;
  epoch: number;
}

export interface EncryptedSyncBlob {
  schema: typeof SYNC_BLOB_SCHEMA;
  alg: 'A256GCM';
  key_id: string;
  epoch: number;
  iv_b64: string;
  tag_b64: string;
  ciphertext_b64: string;
}

export interface WrappedSyncKey {
  schema: typeof SYNC_WRAP_SCHEMA;
  alg: 'SCRYPT-A256GCM';
  key_id: string;
  salt_b64: string;
  iv_b64: string;
  tag_b64: string;
  wrapped_b64: string;
}

export class SyncCryptoError extends Error {
  constructor(
    readonly code:
      | 'INVALID_KEY'
      | 'INVALID_AAD'
      | 'INVALID_BLOB'
      | 'AAD_MISMATCH'
      | 'DECRYPTION_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'SyncCryptoError';
  }
}

function assertKey(key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.byteLength !== KEY_BYTES) {
    throw new SyncCryptoError(
      'INVALID_KEY',
      `sync encryption key must be ${KEY_BYTES} bytes`,
    );
  }
}

function assertAadField(name: string, value: string): string {
  if (
    typeof value !== 'string' ||
    !value.length ||
    value.length > 512 ||
    /[:\r\n\0]/.test(value)
  ) {
    throw new SyncCryptoError('INVALID_AAD', `invalid sync AAD field: ${name}`);
  }
  return value;
}

/** Encodes canonical authenticated associated data `<userId>:<kind>:<itemId>:<epoch>`. */
export function formatSyncAad(parts: SyncBlobAadParts): Buffer {
  const userId = assertAadField('userId', parts.userId);
  const kind = assertAadField('kind', parts.kind);
  const itemId = assertAadField('itemId', parts.itemId);
  if (!Number.isSafeInteger(parts.epoch) || parts.epoch < 0) {
    throw new SyncCryptoError('INVALID_AAD', 'invalid sync AAD epoch');
  }
  return Buffer.from(`${userId}:${kind}:${itemId}:${parts.epoch}`, 'utf8');
}

export function generateSyncKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

/** Derives a 256-bit key using HKDF-SHA256 for domain-separated sync encryption. */
export function deriveMemberSyncKey(
  masterSecret: Uint8Array | string,
  salt: Uint8Array | string,
  info = 'circle-e2e-sync@1',
): Buffer {
  const ikm =
    typeof masterSecret === 'string'
      ? Buffer.from(masterSecret, 'utf8')
      : masterSecret;
  if (!ikm.byteLength) {
    throw new SyncCryptoError('INVALID_KEY', 'master secret cannot be empty');
  }
  const saltBuf = typeof salt === 'string' ? Buffer.from(salt, 'utf8') : salt;
  return Buffer.from(
    hkdfSync('sha256', ikm, saltBuf, Buffer.from(info, 'utf8'), KEY_BYTES),
  );
}

export function keyFingerprint(key: Uint8Array): string {
  assertKey(key);
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

export function encryptSyncBytes(
  plaintext: Uint8Array,
  key: Uint8Array,
  aad: SyncBlobAadParts,
  keyId: string,
): EncryptedSyncBlob {
  assertKey(key);
  if (!keyId || typeof keyId !== 'string') {
    throw new SyncCryptoError('INVALID_KEY', 'keyId is required');
  }
  const aadBuf = formatSyncAad(aad);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(aadBuf);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    schema: SYNC_BLOB_SCHEMA,
    alg: 'A256GCM',
    key_id: keyId,
    epoch: aad.epoch,
    iv_b64: iv.toString('base64'),
    tag_b64: tag.toString('base64'),
    ciphertext_b64: ciphertext.toString('base64'),
  };
}

export function decryptSyncBytes(
  blob: EncryptedSyncBlob,
  key: Uint8Array,
  expectedAad: SyncBlobAadParts,
): Buffer {
  assertKey(key);
  if (
    !blob ||
    typeof blob !== 'object' ||
    blob.schema !== SYNC_BLOB_SCHEMA ||
    blob.alg !== 'A256GCM'
  ) {
    throw new SyncCryptoError('INVALID_BLOB', 'invalid encrypted sync blob');
  }
  const aadBuf = formatSyncAad(expectedAad);
  if (blob.epoch !== expectedAad.epoch) {
    throw new SyncCryptoError(
      'AAD_MISMATCH',
      `encrypted blob epoch mismatch: expected ${expectedAad.epoch}, got ${blob.epoch}`,
    );
  }
  const iv = Buffer.from(blob.iv_b64, 'base64');
  const tag = Buffer.from(blob.tag_b64, 'base64');
  const ciphertext = Buffer.from(blob.ciphertext_b64, 'base64');
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new SyncCryptoError('INVALID_BLOB', 'invalid AES-GCM iv or tag');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(aadBuf);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new SyncCryptoError(
      'DECRYPTION_FAILED',
      'failed to decrypt or authenticate sync blob',
    );
  }
}

export function encryptSyncPayload(
  value: unknown,
  key: Uint8Array,
  aad: SyncBlobAadParts,
  keyId: string,
): EncryptedSyncBlob {
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  return encryptSyncBytes(bytes, key, aad, keyId);
}

export function decryptSyncPayload<T = unknown>(
  blob: EncryptedSyncBlob,
  key: Uint8Array,
  expectedAad: SyncBlobAadParts,
): T {
  const bytes = decryptSyncBytes(blob, key, expectedAad);
  try {
    return JSON.parse(bytes.toString('utf8')) as T;
  } catch {
    throw new SyncCryptoError(
      'INVALID_BLOB',
      'decrypted sync payload is not valid JSON',
    );
  }
}

export function wrapSyncKeyWithPassphrase(
  syncKey: Uint8Array,
  passphrase: string,
  keyId: string,
): WrappedSyncKey {
  assertKey(syncKey);
  if (typeof passphrase !== 'string' || passphrase.length < 8) {
    throw new SyncCryptoError(
      'INVALID_KEY',
      'sync recovery passphrase must be at least 8 characters',
    );
  }
  const salt = randomBytes(16);
  const kek = scryptSync(passphrase, salt, KEY_BYTES, {
    N: 16384,
    r: 8,
    p: 1,
  });
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', kek, iv, {
    authTagLength: TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(`${SYNC_WRAP_SCHEMA}:${keyId}`, 'utf8'));
  const wrapped = Buffer.concat([cipher.update(syncKey), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    schema: SYNC_WRAP_SCHEMA,
    alg: 'SCRYPT-A256GCM',
    key_id: keyId,
    salt_b64: salt.toString('base64'),
    iv_b64: iv.toString('base64'),
    tag_b64: tag.toString('base64'),
    wrapped_b64: wrapped.toString('base64'),
  };
}

export function unwrapSyncKeyWithPassphrase(
  envelope: WrappedSyncKey,
  passphrase: string,
): Buffer {
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    envelope.schema !== SYNC_WRAP_SCHEMA ||
    envelope.alg !== 'SCRYPT-A256GCM'
  ) {
    throw new SyncCryptoError('INVALID_BLOB', 'invalid wrapped sync key');
  }
  const salt = Buffer.from(envelope.salt_b64, 'base64');
  const iv = Buffer.from(envelope.iv_b64, 'base64');
  const tag = Buffer.from(envelope.tag_b64, 'base64');
  const wrapped = Buffer.from(envelope.wrapped_b64, 'base64');
  const kek = scryptSync(passphrase, salt, KEY_BYTES, {
    N: 16384,
    r: 8,
    p: 1,
  });
  try {
    const decipher = createDecipheriv('aes-256-gcm', kek, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(
      Buffer.from(`${SYNC_WRAP_SCHEMA}:${envelope.key_id}`, 'utf8'),
    );
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(wrapped), decipher.final()]);
  } catch {
    throw new SyncCryptoError(
      'DECRYPTION_FAILED',
      'invalid passphrase or corrupted wrapped sync key',
    );
  }
}

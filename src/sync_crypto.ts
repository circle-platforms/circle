import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';

export const SYNC_BLOB_SCHEMA = 'encrypted-blob@1' as const;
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

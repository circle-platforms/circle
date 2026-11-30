// The sealed copy of a saved secret, as his own Circle makes it and as the bot host opens it. A secret saved in the member's own
// Circle (the store /secrets fills) is sealed with a key of its own, never the key that protects his synced sessions: made by his
// Circle on his own computer, kept in its home (remote_bot_secrets.ts) and sent with each call he makes to his bot. The Hub keeps
// the sealed copies and never the key. The shape is the Hub's bot-member-secret@1 holding its encrypted-blob@1
// (contracts/src/bot.ts); the cipher is the one of sync_crypto.ts (AES-256-GCM).
import {
  decryptSyncBytes,
  encryptSyncBytes,
  formatSyncAad,
  generateSyncKey,
  keyFingerprint,
  type EncryptedSyncBlob,
  type SyncBlobAadParts,
} from './sync_crypto.js';

export const MEMBER_SECRET_SCHEMA = 'bot-member-secret@1' as const;
const BLOB_SCHEMA = 'encrypted-blob@1' as const;
/** The header of a call to the bot that carries the key; the Hub passes its value to the host and keeps it nowhere. */
export const MEMBER_SECRET_KEY_HEADER = 'bot-member-secret-key';
/** The names the Hub keeps copies under (MEMBER_SECRET_NAME of contracts/src/bot.ts): the names Circle saves are a subset. */
export const MEMBER_SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
/** The key as it is written in the header and in its file: a 32-byte key in base64url. */
const KEY_TEXT = /^[A-Za-z0-9_-]{43}$/;
const SEALED_KIND = 'member-secret';
const SEALED_EPOCH = 1;

export interface SealedBlob {
  schema: typeof BLOB_SCHEMA;
  alg: 'A256GCM';
  /** The id of the key that sealed it: what the key is fingerprinted as (memberSecretKeyId). */
  kid: string;
  iv: string;
  tag: string;
  aad: string;
  ciphertext: string;
}

/** What the Hub keeps for one saved secret of one member: its name, and the secret sealed. */
export interface SealedSecret {
  schema: typeof MEMBER_SECRET_SCHEMA;
  name: string;
  updatedAt: string;
  envelope: SealedBlob;
}

/** Why a copy did not open: sealed by a key that is not the one given, or not the copy the Hub was given (damaged or changed). */
export class MemberSecretOpenError extends Error {
  constructor(readonly code: 'other_key' | 'damaged') {
    super(
      code === 'other_key'
        ? 'the copy was sealed with another key'
        : 'the copy does not open with the key',
    );
    this.name = 'MemberSecretOpenError';
  }
}

export const newMemberSecretKey = (): Buffer => generateSyncKey();
/** What names a key in the copies it sealed: a fingerprint, so the host can tell from the key alone which copies are its. */
export const memberSecretKeyId = (key: Uint8Array): string =>
  keyFingerprint(key);
export const encodeMemberSecretKey = (key: Uint8Array): string =>
  Buffer.from(key).toString('base64url');
/** The key a text stands for: exactly 32 bytes written in base64url, or nothing. */
export function decodeMemberSecretKey(text: unknown): Buffer | undefined {
  if (typeof text !== 'string' || !KEY_TEXT.test(text)) return undefined;
  const key = Buffer.from(text, 'base64url');
  return key.length === 32 ? key : undefined;
}

/** What binds a copy to the key and the name it was made for: neither can be swapped for another without it failing to open. */
function aadParts(kid: string, name: string): SyncBlobAadParts {
  return { userId: kid, kind: SEALED_KIND, itemId: name, epoch: SEALED_EPOCH };
}
const base64FromUrl = (text: string): string =>
  Buffer.from(text, 'base64url').toString('base64');
const urlFromBase64 = (text: string): string =>
  Buffer.from(text, 'base64').toString('base64url');

export function sealMemberSecret(
  name: string,
  value: string,
  key: Uint8Array,
  at: Date = new Date(),
): SealedSecret {
  if (!MEMBER_SECRET_NAME.test(name))
    throw new Error('not a name the Hub keeps a secret under');
  if (!value) throw new Error('a secret to seal has a value');
  const kid = memberSecretKeyId(key);
  const parts = aadParts(kid, name);
  const blob = encryptSyncBytes(Buffer.from(value, 'utf8'), key, parts, kid);
  return {
    schema: MEMBER_SECRET_SCHEMA,
    name,
    updatedAt: at.toISOString(),
    envelope: {
      schema: BLOB_SCHEMA,
      alg: 'A256GCM',
      kid,
      iv: urlFromBase64(blob.iv_b64),
      tag: urlFromBase64(blob.tag_b64),
      aad: formatSyncAad(parts).toString('utf8'),
      ciphertext: urlFromBase64(blob.ciphertext_b64),
    },
  };
}

/** The value a copy holds, opened with this key; a copy sealed by another key, or one that was changed, throws MemberSecretOpenError. */
export function openMemberSecret(
  copy: Pick<SealedSecret, 'name' | 'envelope'>,
  key: Uint8Array,
): string {
  const { envelope } = copy;
  if (envelope.kid !== memberSecretKeyId(key))
    throw new MemberSecretOpenError('other_key');
  // The name and key the copy is opened for are the ones it was made for, never what its own words say
  const parts = aadParts(envelope.kid, copy.name);
  if (envelope.aad !== formatSyncAad(parts).toString('utf8'))
    throw new MemberSecretOpenError('damaged');
  const blob: EncryptedSyncBlob = {
    schema: BLOB_SCHEMA,
    alg: 'A256GCM',
    key_id: envelope.kid,
    epoch: SEALED_EPOCH,
    iv_b64: base64FromUrl(envelope.iv),
    tag_b64: base64FromUrl(envelope.tag),
    ciphertext_b64: base64FromUrl(envelope.ciphertext),
  };
  try {
    return decryptSyncBytes(blob, key, parts).toString('utf8');
  } catch {
    throw new MemberSecretOpenError('damaged');
  }
}

/** Whether a value is a copy as the Hub keeps it: the shape alone, nothing is opened. */
export function isSealedSecret(value: unknown): value is SealedSecret {
  if (typeof value !== 'object' || value === null) return false;
  const copy = value as Record<string, unknown>;
  const blob = copy.envelope as Record<string, unknown> | null | undefined;
  const text = (item: unknown, max: number) =>
    typeof item === 'string' && item.length > 0 && item.length <= max;
  return (
    typeof copy.name === 'string' &&
    MEMBER_SECRET_NAME.test(copy.name) &&
    typeof blob === 'object' &&
    blob !== null &&
    blob.schema === BLOB_SCHEMA &&
    blob.alg === 'A256GCM' &&
    text(blob.kid, 128) &&
    text(blob.iv, 64) &&
    text(blob.tag, 64) &&
    text(blob.aad, 512) &&
    text(blob.ciphertext, 64 * 1024)
  );
}

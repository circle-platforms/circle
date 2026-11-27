import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SyncCryptoError,
  decryptSyncPayload,
  deriveMemberSyncKey,
  encryptSyncPayload,
  formatSyncAad,
  generateSyncKey,
  keyFingerprint,
  unwrapSyncKeyWithPassphrase,
  wrapSyncKeyWithPassphrase,
} from '../src/sync_crypto.js';

test('encryptSyncPayload / decryptSyncPayload encrypts conversation snapshots cleanly and binds strict AAD', () => {
  const key = generateSyncKey();
  const payload = {
    conversation: 'conv-101',
    title: 'OSPF fault triage',
    events: [
      { role: 'user', text: 'check neighbor flap on ge-0/0/1' },
      { role: 'assistant', text: 'interface MTU mismatch detected' },
    ],
  };
  const aad = {
    userId: 'user-alice',
    kind: 'conversation',
    itemId: 'conv-101',
    epoch: 3,
  };

  const blob = encryptSyncPayload(payload, key, aad, 'k-alice-3');
  assert.equal(blob.schema, 'encrypted-blob@1');
  assert.equal(blob.alg, 'A256GCM');
  assert.equal(blob.epoch, 3);

  const wire = JSON.stringify(blob);
  assert.doesNotMatch(wire, /OSPF fault triage|neighbor flap|MTU mismatch/);

  const decrypted = decryptSyncPayload<typeof payload>(blob, key, aad);
  assert.deepEqual(decrypted, payload);

  // Cross-member, cross-kind, cross-item, or cross-epoch AAD tampering must fail closed.
  assert.throws(
    () =>
      decryptSyncPayload(blob, key, {
        ...aad,
        userId: 'user-bob',
      }),
    (err: unknown) =>
      err instanceof SyncCryptoError && err.code === 'DECRYPTION_FAILED',
  );
  assert.throws(
    () =>
      decryptSyncPayload(blob, key, {
        ...aad,
        kind: 'secret',
      }),
    (err: unknown) =>
      err instanceof SyncCryptoError && err.code === 'DECRYPTION_FAILED',
  );
  assert.throws(
    () =>
      decryptSyncPayload(blob, key, {
        ...aad,
        epoch: 4,
      }),
    (err: unknown) =>
      err instanceof SyncCryptoError && err.code === 'AAD_MISMATCH',
  );

  // Ciphertext tamper must fail tag check.
  const tamperedCipher = Buffer.from(blob.ciphertext_b64, 'base64');
  tamperedCipher[0] = tamperedCipher[0]! ^ 0xff;
  assert.throws(
    () =>
      decryptSyncPayload(
        { ...blob, ciphertext_b64: tamperedCipher.toString('base64') },
        key,
        aad,
      ),
    (err: unknown) =>
      err instanceof SyncCryptoError && err.code === 'DECRYPTION_FAILED',
  );

  // Key separation via HKDF + passphrase wrapping for cross-device sync.
  const derivedA = deriveMemberSyncKey(key, 'salt-device-1');
  const derivedB = deriveMemberSyncKey(key, 'salt-device-2');
  assert.notEqual(keyFingerprint(derivedA), keyFingerprint(derivedB));

  const wrapped = wrapSyncKeyWithPassphrase(
    key,
    'synthetic-recovery-pass-1',
    'k-alice-3',
  );
  const restored = unwrapSyncKeyWithPassphrase(
    wrapped,
    'synthetic-recovery-pass-1',
  );
  assert.equal(restored.equals(key), true);

  assert.throws(
    () => unwrapSyncKeyWithPassphrase(wrapped, 'wrong-passphrase'),
    (err: unknown) =>
      err instanceof SyncCryptoError && err.code === 'DECRYPTION_FAILED',
  );
  assert.throws(
    () =>
      formatSyncAad({
        userId: 'bad:id',
        kind: 'conversation',
        itemId: 'x',
        epoch: 0,
      }),
    SyncCryptoError,
  );
});

// The sealed copy of a secret he saved in his own Circle: what the Hub keeps, and what only the key of his Circle opens.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MEMBER_SECRET_NAME,
  MemberSecretOpenError,
  decodeMemberSecretKey,
  encodeMemberSecretKey,
  isSealedSecret,
  memberSecretKeyId,
  newMemberSecretKey,
  openMemberSecret,
  sealMemberSecret,
} from '../src/member_secret_seal.js';
import { VARIABLE_NAME } from '../src/settings.js';

const PASSWORD = 'sw1pass-never-shown-to-the-model';

test('a secret is sealed in the shape the Hub keeps, with nothing of its value in it, and opens with the key that sealed it', () => {
  const key = newMemberSecretKey();
  const copy = sealMemberSecret(
    'DEVICE_PASS',
    PASSWORD,
    key,
    new Date('2026-11-28T05:15:00.000Z'),
  );
  assert.equal(copy.schema, 'bot-member-secret@1');
  assert.equal(copy.name, 'DEVICE_PASS');
  assert.equal(copy.updatedAt, '2026-11-28T05:15:00.000Z');
  // The Hub's contract (contracts/src/bot.ts): an encrypted-blob@1 of AES-256-GCM, base64url, an aad of its own
  const { envelope } = copy;
  assert.deepEqual(Object.keys(envelope).sort(), [
    'aad',
    'alg',
    'ciphertext',
    'iv',
    'kid',
    'schema',
    'tag',
  ]);
  assert.equal(envelope.schema, 'encrypted-blob@1');
  assert.equal(envelope.alg, 'A256GCM');
  assert.equal(envelope.kid, memberSecretKeyId(key));
  for (const field of [envelope.iv, envelope.tag, envelope.ciphertext])
    assert.match(field, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(envelope.iv, 'base64url').length, 12);
  assert.equal(Buffer.from(envelope.tag, 'base64url').length, 16);
  assert.ok(envelope.aad.length >= 1 && envelope.aad.length <= 512);
  assert.ok(isSealedSecret(copy));
  const wire = JSON.stringify(copy);
  assert.doesNotMatch(wire, new RegExp(PASSWORD));
  assert.ok(!wire.includes(encodeMemberSecretKey(key)), 'nor of the key');
  assert.equal(openMemberSecret(copy, key), PASSWORD);
  // Sealed twice, it is not the same bytes: the Hub learns nothing from two copies being alike
  assert.notEqual(
    sealMemberSecret('DEVICE_PASS', PASSWORD, key).envelope.ciphertext +
      sealMemberSecret('DEVICE_PASS', PASSWORD, key).envelope.iv,
    envelope.ciphertext + envelope.iv,
  );
});

test('a copy opens only with the key and the name it was made for, and says which of the two ways it failed', () => {
  const key = newMemberSecretKey();
  const other = newMemberSecretKey();
  const copy = sealMemberSecret('DEVICE_PASS', PASSWORD, key);
  const failure = (open: () => unknown): string | undefined => {
    try {
      open();
    } catch (error) {
      return error instanceof MemberSecretOpenError
        ? error.code
        : String(error);
    }
    return undefined;
  };
  assert.equal(
    failure(() => openMemberSecret(copy, other)),
    'other_key',
  );
  // A copy moved to another name does not open: the Hub cannot hand the password of one device as another's
  assert.equal(
    failure(() => openMemberSecret({ ...copy, name: 'JUMP_PASS' }, key)),
    'damaged',
  );
  // Nor does one whose own words were changed to say it is another's
  assert.equal(
    failure(() =>
      openMemberSecret(
        {
          ...copy,
          envelope: { ...copy.envelope, aad: 'x:member-secret:JUMP_PASS:1' },
        },
        key,
      ),
    ),
    'damaged',
  );
  const flipped = (field: 'iv' | 'tag' | 'ciphertext') => {
    const bytes = Buffer.from(copy.envelope[field], 'base64url');
    bytes[0] = bytes[0]! ^ 0xff;
    return {
      ...copy,
      envelope: { ...copy.envelope, [field]: bytes.toString('base64url') },
    };
  };
  for (const field of ['iv', 'tag', 'ciphertext'] as const)
    assert.equal(
      failure(() => openMemberSecret(flipped(field), key)),
      'damaged',
      field,
    );
  assert.equal(
    failure(() =>
      openMemberSecret(
        { ...copy, envelope: { ...copy.envelope, iv: 'AAAA' } },
        key,
      ),
    ),
    'damaged',
    'a short iv',
  );
  // The words of the failure name no value and no key
  const error = new MemberSecretOpenError('damaged');
  assert.doesNotMatch(error.message, new RegExp(PASSWORD));
});

test('the names Circle saves are names the Hub keeps, and a secret that cannot be kept is refused before it is sealed', () => {
  for (const name of ['A', 'DEVICE_PASS', 'X' + '0'.repeat(63)])
    assert.ok(VARIABLE_NAME.test(name) && MEMBER_SECRET_NAME.test(name), name);
  const key = newMemberSecretKey();
  for (const name of ['device', '1X', 'A-B', '', 'A'.repeat(129)])
    assert.throws(() => sealMemberSecret(name, 'x', key), /name/);
  assert.throws(() => sealMemberSecret('OK', '', key), /value/);
  // 4096 characters, the most a secret holds, fits what the Hub takes in a copy
  const longest = sealMemberSecret('OK', 'x'.repeat(4096), key);
  assert.ok(longest.envelope.ciphertext.length <= 16 * 1024);
  assert.equal(openMemberSecret(longest, key), 'x'.repeat(4096));
  // A value that is not ASCII comes back as it was written
  assert.equal(
    openMemberSecret(sealMemberSecret('OK', '密码-é-🔑', key), key),
    '密码-é-🔑',
  );
});

test('the key is written as 43 characters of base64url and read back only from exactly that', () => {
  const key = newMemberSecretKey();
  const text = encodeMemberSecretKey(key);
  assert.match(text, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(decodeMemberSecretKey(text), key);
  assert.equal(memberSecretKeyId(key).length, 16);
  assert.notEqual(
    memberSecretKeyId(key),
    memberSecretKeyId(newMemberSecretKey()),
  );
  for (const wrong of [
    undefined,
    null,
    7,
    '',
    text.slice(1),
    text + 'A',
    text.slice(0, 42) + '!',
    text.slice(0, 42) + '=',
    ' ' + text.slice(1),
  ])
    assert.equal(decodeMemberSecretKey(wrong), undefined, String(wrong));
});

test("a value is a copy of the Hub only when its shape is the Hub's", () => {
  const copy = sealMemberSecret('DEVICE_PASS', PASSWORD, newMemberSecretKey());
  assert.ok(isSealedSecret(copy));
  for (const wrong of [
    null,
    'text',
    { ...copy, name: 'lower' },
    { ...copy, envelope: null },
    { ...copy, envelope: { ...copy.envelope, alg: 'A128GCM' } },
    { ...copy, envelope: { ...copy.envelope, schema: 'encrypted-blob@2' } },
    { ...copy, envelope: { ...copy.envelope, iv: '' } },
    { ...copy, envelope: { ...copy.envelope, kid: 7 } },
    {
      ...copy,
      envelope: { ...copy.envelope, ciphertext: 'x'.repeat(70 * 1024) },
    },
  ])
    assert.equal(
      isSealedSecret(wrong),
      false,
      JSON.stringify(wrong).slice(0, 80),
    );
});

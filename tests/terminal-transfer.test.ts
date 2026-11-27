import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOfflineScpPlan,
  OFFLINE_SCP_GUIDE,
  validateOfflineScpCommand,
} from '../src/terminal/transfer.js';

const SECRET_VALUE = 'synthetic-jump-secret-value';
const SECRETS = { JUMP_PASS: SECRET_VALUE };

test('11-1: buildOfflineScpPlan emits BatchMode/StrictHostKeyChecking scp command without secrets', () => {
  const plan = buildOfflineScpPlan(
    {
      localPath: './dist/gateway-bundle.tgz',
      remotePath: '/tmp/gateway-bundle.tgz',
      host: '192.0.2.50:2222',
      user: 'operator',
      keyPath: '~/.ssh/id_ed25519',
      knownHostsFile: '/tmp/circle-home/known_hosts',
    },
    { secrets: SECRETS, requireHostKeyPinning: true },
  );
  assert.equal(plan.target, '192.0.2.50:2222');
  assert.match(plan.command, /^scp /);
  assert.match(plan.command, /BatchMode=yes/);
  assert.match(plan.command, /StrictHostKeyChecking=yes/);
  assert.match(plan.command, /-P 2222/);
  assert.equal(plan.command.includes(SECRET_VALUE), false);
  assert.equal(validateOfflineScpCommand(plan.command, SECRETS).ok, true);
  assert.match(OFFLINE_SCP_GUIDE, /scp/);
  assert.match(OFFLINE_SCP_GUIDE, /rules_identity/);
});

test('11-1: offline scp plan & validator block secret literals, sshpass, shell metacharacters, and unpinned host keys', () => {
  assert.throws(
    () =>
      buildOfflineScpPlan(
        {
          localPath: './pkg.tgz',
          remotePath: `/tmp/${SECRET_VALUE}.tgz`,
          host: '192.0.2.50',
        },
        { secrets: SECRETS },
      ),
    (err: Error) =>
      /must not contain plaintext secret values/.test(err.message) &&
      !err.message.includes(SECRET_VALUE),
  );
  assert.throws(
    () =>
      buildOfflineScpPlan(
        {
          localPath: './pkg.tgz',
          remotePath: '/tmp/pkg.tgz',
          host: '192.0.2.50',
        },
        { requireHostKeyPinning: true },
      ),
    /knownHostsFile/,
  );
  assert.equal(
    validateOfflineScpCommand(`sshpass -p ${SECRET_VALUE} scp a b`, SECRETS).ok,
    false,
  );
  assert.equal(
    validateOfflineScpCommand(
      `scp -o StrictHostKeyChecking=no ./a.tgz op@192.0.2.50:/tmp/${SECRET_VALUE}`,
      SECRETS,
    ).ok,
    false,
  );
  assert.equal(
    validateOfflineScpCommand(
      'scp ./a.tgz op@192.0.2.50:/tmp/a && rm -rf /',
      SECRETS,
    ).ok,
    false,
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOREIGN_ACTIVITY_SCHEMA,
  foreignActivityScan,
  gateForeignActivity,
  isReadOnlyForeignScanCommand,
} from '../src/foreign_activity.js';

const SECRET_TOKEN = 'secret-jump-password-value';

test('11-4: foreignActivityScan uses read-only probes only, redacts secrets, and pauses for confirmation even in autoMode', async () => {
  const executed: string[] = [];
  const report = await foreignActivityScan({
    endpoint: '192.0.2.50:22',
    secrets: { JUMP_PASS: SECRET_TOKEN },
    ignoreUsers: ['root'],
    runReadOnly: async (command) => {
      executed.push(command);
      if (command.startsWith('ps ')) {
        return [
          '  1 root     systemd          /sbin/init',
          `4201 alice    python3          python3 runner.py --token=${SECRET_TOKEN}`,
          '4399 bob      bash             -bash',
        ].join('\n');
      }
      return 'alice pts/1 2026-11-27 10:00 (192.0.2.80)';
    },
    observed: [
      {
        kind: 'lock',
        summary: '现有上机锁',
        user: 'alice',
        detail: 'bed-lock active since 10:00',
      },
    ],
  });

  assert.equal(report.schema, FOREIGN_ACTIVITY_SCHEMA);
  assert.equal(report.read_only, true);
  assert.equal(report.detected, true);
  assert.equal(report.requires_confirmation, true);
  assert.equal(executed.length, 2);
  assert.ok(executed.every((cmd) => isReadOnlyForeignScanCommand(cmd)));

  // Root process ignored; alice python3, bob bash, who session, and lock preserved verbatim without secret literal
  assert.equal(report.activities.length, 4);
  assert.equal(report.disclosure_zh.includes(SECRET_TOKEN), false);
  assert.match(report.disclosure_zh, /%JUMP_PASS%/);
  assert.match(report.disclosure_zh, /alice/);
  assert.match(report.disclosure_zh, /未触动任何他人进程/);

  // Gate pauses when unconfirmed even in autoMode, and proceeds only after explicit confirmation
  const blocked = gateForeignActivity(report, {
    confirmed: false,
    autoMode: true,
  });
  assert.equal(blocked.proceed, false);
  assert.equal(blocked.requires_confirmation, true);

  const allowed = gateForeignActivity(report, {
    confirmed: true,
    autoMode: false,
  });
  assert.equal(allowed.proceed, true);
});

test('11-4: foreignActivityScan rejects non-read-only probe commands and lets clean hosts pass directly', async () => {
  await assert.rejects(
    foreignActivityScan({
      endpoint: '192.0.2.50:22',
      probes: ['kill -9 4201'],
      runReadOnly: async () => '',
    }),
    /non-read-only/,
  );
  assert.equal(isReadOnlyForeignScanCommand('ps -ef | kill 1'), false);
  assert.equal(isReadOnlyForeignScanCommand('ps -eo pid= > /tmp/x'), false);

  const clean = await foreignActivityScan({
    endpoint: '192.0.2.51:22',
    runReadOnly: async () => '',
  });
  assert.equal(clean.detected, false);
  assert.equal(clean.requires_confirmation, false);
  assert.equal(gateForeignActivity(clean, { confirmed: false }).proceed, true);
});

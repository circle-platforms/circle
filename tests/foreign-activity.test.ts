import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOREIGN_ACTIVITY_SCHEMA,
  foreignActivityScan,
  gateForeignActivity,
  isReadOnlyForeignScanCommand,
  parseForeignProcessOutput,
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

  // A host that was read and shows only the member's own login is clean; one that printed nothing was not read (below)
  const clean = await foreignActivityScan({
    endpoint: '192.0.2.51:22',
    ignoreUsers: ['operator'],
    runReadOnly: async (command) =>
      command.startsWith('ps ')
        ? '  310 operator sshd sshd: operator'
        : 'operator pts/0 2026-11-27 10:00 (192.0.2.80)',
  });
  assert.equal(clean.looked, true);
  assert.equal(clean.detected, false);
  assert.equal(clean.requires_confirmation, false);
  assert.match(clean.disclosure_zh, /未发现其他正在运行的进程/);
  const gate = gateForeignActivity(clean, { confirmed: false });
  assert.equal(gate.proceed, true);
  assert.equal(gate.looked, true);
});

// Not looked at is not known: a scan that read nothing says so, and never says that nothing runs there.

test('11-4: a scan with no console to read through looked at nothing, says what is missing, and never lets onboarding go on', async () => {
  const scan = await foreignActivityScan({
    endpoint: '192.0.2.52:22',
    unreadReason: '没有给终端',
  });
  assert.equal(scan.looked, false);
  assert.equal(scan.detected, false);
  assert.equal(scan.requires_confirmation, false);
  assert.match(scan.disclosure_zh, /没有读到 192\.0\.2\.52:22/);
  assert.match(scan.disclosure_zh, /没有给终端/);
  assert.doesNotMatch(scan.disclosure_zh, /未发现/);
  // Not even the person's agreement stands in for a read he was not shown
  for (const confirmed of [false, true]) {
    const gate = gateForeignActivity(scan, { confirmed });
    assert.equal(gate.proceed, false);
    assert.equal(gate.looked, false);
    assert.equal(gate.requires_confirmation, false);
  }
  // Without a reason of its own it still says it did not look
  const bare = await foreignActivityScan({ endpoint: '192.0.2.52:22' });
  assert.equal(bare.looked, false);
  assert.match(bare.disclosure_zh, /没有读到/);
});

test('11-4: what a model says it saw is a claim, listed as such, and does not make a scan count as looked', async () => {
  const scan = await foreignActivityScan({
    endpoint: '192.0.2.53:22',
    observed: [
      {
        kind: 'process',
        summary: 'test-runner (PID 4242)',
        detail: 'test-runner --suite nightly',
        user: 'someone-else',
        pid: 4242,
      },
    ],
  });
  assert.equal(scan.looked, false);
  assert.equal(scan.detected, true);
  assert.equal(scan.requires_confirmation, false);
  assert.match(scan.disclosure_zh, /不完整，不能当作这套环境上的全部/);
  assert.match(scan.disclosure_zh, /test-runner/);
  assert.equal(gateForeignActivity(scan, { confirmed: true }).proceed, false);
});

test('11-4: a console that printed nothing, or failed, was not read', async () => {
  const silent = await foreignActivityScan({
    endpoint: '192.0.2.54:22',
    runReadOnly: async () => '  \n',
  });
  assert.equal(silent.looked, false);
  assert.match(silent.disclosure_zh, /没有返回任何内容/);
  assert.equal(gateForeignActivity(silent).proceed, false);

  const failing = await foreignActivityScan({
    endpoint: '192.0.2.54:22',
    secrets: { JUMP_PASS: SECRET_TOKEN },
    runReadOnly: async () => {
      throw new Error('no terminal t9 in this conversation, ' + SECRET_TOKEN);
    },
  });
  assert.equal(failing.looked, false);
  assert.match(failing.disclosure_zh, /读取时出错：no terminal t9/);
  assert.equal(failing.disclosure_zh.includes(SECRET_TOKEN), false);

  // One probe answering and the next failing leaves what came in, and still no clean answer
  let probes = 0;
  const half = await foreignActivityScan({
    endpoint: '192.0.2.54:22',
    runReadOnly: async () => {
      if (probes++ === 0) return '4201 alice python3 python3 runner.py';
      throw new Error('the console closed');
    },
  });
  assert.equal(half.looked, false);
  assert.equal(half.detected, true);
  assert.equal(gateForeignActivity(half, { confirmed: true }).proceed, false);

  // A call that was stopped is a stop, not an environment nobody read
  const stop = new AbortController();
  await assert.rejects(
    foreignActivityScan({
      endpoint: '192.0.2.54:22',
      signal: stop.signal,
      runReadOnly: async () => {
        stop.abort(new Error('stopped'));
        throw stop.signal.reason;
      },
    }),
    /stopped/,
  );
});

test('11-4: no probe line is typed once any of them is refused, and a listing read twice names each activity once', async () => {
  const typed: string[] = [];
  await assert.rejects(
    foreignActivityScan({
      endpoint: '192.0.2.55:22',
      probes: ['ps -eo pid=,user=,comm=,args=', 'kill 4242'],
      runReadOnly: async (command) => {
        typed.push(command);
        return '';
      },
    }),
    /non-read-only/,
  );
  assert.deepEqual(typed, []);

  const twice = await foreignActivityScan({
    endpoint: '192.0.2.55:22',
    runReadOnly: async () => '4201 alice python3 python3 runner.py',
  });
  assert.equal(twice.looked, true);
  assert.equal(twice.activities.length, 1);
});

test('11-4: the lines a console shows around a listing (its banner, its prompt, the line typed) are not logins', () => {
  const found = parseForeignProcessOutput(
    [
      'jump-host banner',
      'Last login: Sat Nov 28 10:00:00 2026 from 192.0.2.5',
      'operator@jump:~$ who',
      'someone-else pts/1 2026-11-28 10:02 (192.0.2.81)',
      'operator@jump:~$',
    ].join('\n'),
    {},
  );
  assert.deepEqual(
    found.map((item) => [item.kind, item.user]),
    [['session', 'someone-else']],
  );
});

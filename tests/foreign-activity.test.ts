import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOREIGN_ACTIVITY_SCHEMA,
  foreignActivityScan,
  gateForeignActivity,
  isReadOnlyForeignScanCommand,
  parseForeignProcessOutput,
  type ReadActivity,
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
      // The console's own login is somebody the listing does not show
      if (command === 'who am i')
        return 'carol pts/9 2026-11-27 09:00 (192.0.2.7)';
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
  // The two listings, and the console asked which login is its own because a listing shows a login
  assert.deepEqual(executed, [
    'ps -eo pid=,user=,comm=,args=',
    'who',
    'who am i',
  ]);
  assert.ok(executed.every((cmd) => isReadOnlyForeignScanCommand(cmd)));

  // The call asked to leave root's process out: it is listed all the same, marked as asked; alice python3, bob bash, who
  // session, and lock are preserved verbatim without secret literal
  assert.equal(report.activities.length, 5);
  const root = report.activities.filter((item) => item.user === 'root');
  assert.equal(root.length, 1);
  assert.equal(root[0]!.asked_to_leave_out, true);
  assert.equal(
    report.activities.filter((item) => item.asked_to_leave_out).length,
    1,
  );
  assert.match(report.disclosure_zh, /systemd/);
  assert.match(report.disclosure_zh, /这次调用要求略去它/);
  assert.deepEqual(report.own, []);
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

  // A host that was read and shows only the login the console itself made is clean; one that printed nothing was not read
  // (below). The console says which login is its own: a call has no say in that.
  const clean = await foreignActivityScan({
    endpoint: '192.0.2.51:22',
    runReadOnly: async (command) =>
      command.startsWith('ps ')
        ? '  310 operator sshd sshd: operator@pts/0'
        : 'operator pts/0 2026-11-27 10:00 (192.0.2.80)',
  });
  assert.equal(clean.looked, true);
  assert.equal(clean.detected, false);
  assert.equal(clean.requires_confirmation, false);
  assert.match(clean.disclosure_zh, /未发现其他正在运行的进程/);
  // What the console showed to be its own is told, and not counted
  assert.deepEqual(
    clean.own.map((item) => item.kind),
    ['process', 'session'],
  );
  assert.match(clean.disclosure_zh, /没有算作别人的/);
  assert.match(clean.disclosure_zh, /登录会话 operator \(pts\/0\)/);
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

// What a call asks to leave out is never taken from what the person is told, nor from what decides whether onboarding goes on.

/** A jump host that another system uses beside the member's own login, which the console names for itself. */
const BUSY_LISTING = {
  ps: [
    '  310 operator sshd sshd: operator@pts/0',
    '4242 someone-else test-runner test-runner --suite nightly',
  ].join('\n'),
  who: [
    'operator pts/0 2026-11-28 10:00 (192.0.2.5)',
    'someone-else pts/1 2026-11-28 10:02 (192.0.2.81)',
  ].join('\n'),
  own: 'operator pts/0 2026-11-28 10:00 (192.0.2.5)',
};

function busyHost(
  typed: string[] = [],
  own: string | Error = BUSY_LISTING.own,
) {
  return async (command: string): Promise<string> => {
    typed.push(command);
    if (command.startsWith('ps ')) return BUSY_LISTING.ps;
    if (command === 'who am i') {
      if (own instanceof Error) throw own;
      return own;
    }
    return BUSY_LISTING.who;
  };
}

test('11-4: a user or a program a call asks to leave out is listed, marked, and still waits for the person', async () => {
  const asked = await foreignActivityScan({
    endpoint: '192.0.2.56:22',
    ignoreUsers: ['operator', 'someone-else'],
    ignoreProcesses: ['test-runner'],
    runReadOnly: busyHost(),
  });
  const plain = await foreignActivityScan({
    endpoint: '192.0.2.56:22',
    runReadOnly: busyHost(),
  });
  // Naming them changes what is marked and nothing else: what is told and what is counted are the same
  assert.deepEqual(
    asked.activities.map(({ asked_to_leave_out: _, ...item }) => item),
    plain.activities,
  );
  assert.deepEqual(
    asked.activities.map((item) => item.user),
    ['someone-else', 'someone-else'],
  );
  assert.ok(asked.activities.every((item) => item.asked_to_leave_out === true));
  assert.ok(
    plain.activities.every((item) => item.asked_to_leave_out === undefined),
  );
  assert.equal(asked.detected, true);
  assert.equal(asked.requires_confirmation, true);
  assert.match(asked.disclosure_zh, /test-runner/);
  assert.match(asked.disclosure_zh, /someone-else/);
  assert.match(asked.disclosure_zh, /其中 2 项是这次调用要求略去的/);
  assert.equal(plain.disclosure_zh.includes('这次调用要求略去'), false);
  // He has not decided: the call that left them out does not let onboarding go on, and only his word does
  assert.equal(gateForeignActivity(asked).proceed, false);
  assert.equal(gateForeignActivity(asked, { confirmed: false }).proceed, false);
  assert.equal(gateForeignActivity(asked, { confirmed: true }).proceed, true);
});

test("11-4: naming every user and program leaves nothing out, and a program of the console's own user is told too", async () => {
  const typed: string[] = [];
  const scan = await foreignActivityScan({
    endpoint: '192.0.2.56:22',
    ignoreUsers: ['operator', 'someone-else', 'root'],
    ignoreProcesses: ['sshd', 'test-runner'],
    runReadOnly: async (command) => {
      typed.push(command);
      if (command.startsWith('ps '))
        return [
          '  310 operator sshd sshd: operator@pts/0',
          '  311 operator worker worker --queue nightly',
          '4242 someone-else test-runner test-runner --suite nightly',
        ].join('\n');
      return 'operator pts/0 2026-11-28 10:00 (192.0.2.5)';
    },
  });
  // Only the login the console named is its own: the program its user runs is listed, and asked-for or not it counts
  assert.deepEqual(
    scan.activities.map((item) => item.summary),
    [
      'worker (PID 311, 用户 operator)',
      'test-runner (PID 4242, 用户 someone-else)',
    ],
  );
  assert.deepEqual(
    scan.own.map((item) => item.kind),
    ['process', 'session'],
  );
  assert.equal(scan.detected, true);
  assert.equal(gateForeignActivity(scan).proceed, false);
  assert.deepEqual(typed, ['ps -eo pid=,user=,comm=,args=', 'who', 'who am i']);
});

test('11-4: the console names its own login, and another login of the same user is not it', async () => {
  const scan = await foreignActivityScan({
    endpoint: '192.0.2.57:22',
    runReadOnly: async (command) => {
      if (command.startsWith('ps '))
        return [
          '  310 operator sshd sshd: operator@pts/0',
          '  420 operator sshd-session sshd-session: operator@pts/1',
        ].join('\n');
      if (command === 'who am i')
        return 'operator pts/0 2026-11-28 10:00 (192.0.2.5)';
      return [
        'operator pts/0 2026-11-28 10:00 (192.0.2.5)',
        'operator pts/1 2026-11-28 10:05 (192.0.2.90)',
      ].join('\n');
    },
  });
  // The one on pts/0 is the console's, by its terminal; the same account on pts/1 is somebody else's login and is told
  assert.deepEqual(
    scan.activities.map((item) => item.summary),
    ['sshd-session (PID 420, 用户 operator)', '登录会话 operator (pts/1)'],
  );
  assert.deepEqual(
    scan.own.map((item) => item.summary),
    ['sshd (PID 310, 用户 operator)', '登录会话 operator (pts/0)'],
  );
  assert.equal(scan.requires_confirmation, true);
  assert.equal(gateForeignActivity(scan).proceed, false);
});

test('11-4: a console that does not name its own login has none taken as its own, and the answer says so', async () => {
  for (const own of [
    'ran: who am i',
    // A device that answers with every login is not naming one
    BUSY_LISTING.who,
    '',
    new Error('the console closed'),
  ]) {
    const scan = await foreignActivityScan({
      endpoint: '192.0.2.58:22',
      runReadOnly: busyHost([], own),
    });
    assert.equal(scan.looked, true, String(own));
    assert.deepEqual(scan.own, [], String(own));
    assert.deepEqual(
      scan.activities.map((item) => item.summary),
      [
        'sshd (PID 310, 用户 operator)',
        'test-runner (PID 4242, 用户 someone-else)',
        '登录会话 operator (pts/0)',
        '登录会话 someone-else (pts/1)',
      ],
      String(own),
    );
    assert.match(
      scan.disclosure_zh,
      /没能读出这个终端自己是哪一个登录/,
      String(own),
    );
    assert.equal(gateForeignActivity(scan).proceed, false, String(own));
  }
  // A call that was stopped while the console was asked is a stop
  const stop = new AbortController();
  await assert.rejects(
    foreignActivityScan({
      endpoint: '192.0.2.58:22',
      signal: stop.signal,
      runReadOnly: async (command) => {
        if (command !== 'who am i') return BUSY_LISTING.who;
        stop.abort(new Error('stopped'));
        throw stop.signal.reason;
      },
    }),
    /stopped/,
  );
});

test('11-4: the console is asked for its own login only when a listing shows a login that could be it', async () => {
  const typed: string[] = [];
  const scan = await foreignActivityScan({
    endpoint: '192.0.2.59:22',
    probes: ['ps -eo pid=,user=,comm=,args='],
    runReadOnly: async (command) => {
      typed.push(command);
      return '4242 someone-else test-runner test-runner --suite nightly';
    },
  });
  assert.deepEqual(typed, ['ps -eo pid=,user=,comm=,args=']);
  assert.equal(scan.detected, true);
  // No login listed, so there is none that could be taken for his
  assert.doesNotMatch(scan.disclosure_zh, /没能读出这个终端自己/);
  assert.equal(isReadOnlyForeignScanCommand('who am i'), true);
});

// ---- the listing he last confirmed: a later scan asks him only about what is new --------------------------------------------

/**
 * A busy host as a real one is: system programs, another system's program and a colleague's login beside the console's own
 * login. A later look at the same host shows the same things under other process numbers and on another terminal.
 */
function realHost(options: { first: number; tty: number; extra?: string[] }) {
  const { first, tty, extra = [] } = options;
  return async (command: string): Promise<string> => {
    if (command.startsWith('ps '))
      return [
        `${first} root systemd /sbin/init`,
        `${first + 1} root cron cron -f`,
        `${first + 2} someone-else test-runner test-runner --suite nightly`,
        `${first + 3} alice sshd sshd: alice@pts/${tty}`,
        `${first + 4} operator sshd sshd: operator@pts/9`,
        ...extra,
      ].join('\n');
    if (command === 'who am i')
      return 'operator pts/9 2026-11-28 10:00 (192.0.2.5)';
    return [
      'operator pts/9 2026-11-28 10:00 (192.0.2.5)',
      `alice pts/${tty} 2026-11-28 ${10 + tty}:05 (192.0.2.60)`,
    ].join('\n');
  };
}

const CONFIRMED_AT = Date.parse('2026-11-28T10:30:00');

async function confirmedListing(endpoint: string) {
  let read: ReadActivity[] = [];
  const first = await foreignActivityScan({
    endpoint,
    runReadOnly: realHost({ first: 100, tty: 2 }),
    onRead: (items) => {
      read = items;
    },
  });
  return {
    first,
    read,
    baseline: {
      confirmed_at: CONFIRMED_AT,
      digests: new Set(read.map((item) => item.digest)),
    },
  };
}

test('11-4: the first scan of a host lists everything, and a scan given the listing he confirmed lists only what is new and says so', async () => {
  const endpoint = '192.0.2.61:22';
  const { first, read, baseline } = await confirmedListing(endpoint);
  // Nothing is known of this host yet: every system program and every login is told, as before
  assert.equal(first.looked, true);
  assert.deepEqual(first.known, []);
  assert.equal(first.baseline, undefined);
  assert.equal(first.activities.length, 5);
  assert.equal(first.requires_confirmation, true);
  // What was read and counted is what a confirmation keeps: once each, without the program's own number in its identity
  assert.equal(read.length, 5);
  assert.equal(new Set(read.map((item) => item.digest)).size, 5);

  // Later: the same programs under other numbers, the colleague's login on another terminal, and one program nobody confirmed
  const later = await foreignActivityScan({
    endpoint,
    baseline,
    runReadOnly: realHost({
      first: 900,
      tty: 5,
      extra: ['4000 mallory miner miner --pool pool.example'],
    }),
  });
  assert.equal(later.looked, true);
  assert.deepEqual(
    later.activities.map((item) => item.summary),
    ['miner (PID 4000, 用户 mallory)'],
  );
  assert.equal(later.known.length, 5);
  assert.deepEqual(later.baseline, { confirmed_at: CONFIRMED_AT, known: 5 });
  assert.equal(later.detected, true);
  assert.equal(later.requires_confirmation, true);
  assert.equal(gateForeignActivity(later).proceed, false);
  assert.equal(gateForeignActivity(later, { confirmed: true }).proceed, true);
  // The answer says it asks about what is new only, how much it left out, and since when; what was left out is not listed in it
  assert.match(later.disclosure_zh, /确认过的名单里没有的/);
  assert.match(later.disclosure_zh, /miner/);
  assert.match(later.disclosure_zh, /另有 5 项/);
  assert.match(later.disclosure_zh, /2026-11-28 10:30/);
  assert.doesNotMatch(later.disclosure_zh, /systemd|cron|test-runner/);
});

test('11-4: a scan that finds only what he confirmed asks nothing, and says what it left out', async () => {
  const endpoint = '192.0.2.62:22';
  const { baseline } = await confirmedListing(endpoint);
  const same = await foreignActivityScan({
    endpoint,
    baseline,
    runReadOnly: realHost({ first: 700, tty: 6 }),
  });
  assert.equal(same.looked, true);
  assert.deepEqual(same.activities, []);
  assert.equal(same.known.length, 5);
  assert.equal(same.detected, false);
  assert.equal(same.requires_confirmation, false);
  assert.match(
    same.disclosure_zh,
    /都在他 2026-11-28 10:30 确认过的名单里，没有新出现的/,
  );
  assert.doesNotMatch(same.disclosure_zh, /未发现其他正在运行/);
  assert.equal(gateForeignActivity(same).proceed, true);
  // Someone gone from the host is not asked about either
  const fewer = await foreignActivityScan({
    endpoint,
    baseline,
    runReadOnly: async (command) =>
      command.startsWith('ps ')
        ? '  310 operator sshd sshd: operator@pts/9'
        : 'operator pts/9 2026-11-28 10:00 (192.0.2.5)',
  });
  assert.equal(fewer.detected, false);
  assert.deepEqual(fewer.known, []);
  assert.match(fewer.disclosure_zh, /未发现其他正在运行/);
});

test('11-4: the listing he confirmed counts only for what the scan read: a claim, a scan that read nothing, and what a call asks to leave out are not softened by it', async () => {
  const endpoint = '192.0.2.63:22';
  const { baseline } = await confirmedListing(endpoint);
  // What the model says it saw is its claim, listed whatever he confirmed before
  const claimed = await foreignActivityScan({
    endpoint,
    baseline,
    runReadOnly: realHost({ first: 300, tty: 2 }),
    observed: [
      {
        kind: 'process',
        summary: 'cron (PID 301)',
        detail: 'cron -f',
        user: 'root',
        pid: 301,
      },
    ],
  });
  assert.deepEqual(
    claimed.activities.map((item) => item.summary),
    ['cron (PID 301)'],
  );
  assert.equal(claimed.known.length, 5);
  assert.equal(claimed.detected, true);
  // A scan that read nothing says it did not look, and has nothing known
  const unread = await foreignActivityScan({
    endpoint,
    baseline,
    unreadReason: '没有给终端',
  });
  assert.equal(unread.looked, false);
  assert.deepEqual(unread.known, []);
  assert.equal(unread.baseline, undefined);
  assert.match(unread.disclosure_zh, /没有读到/);
  assert.equal(gateForeignActivity(unread, { confirmed: true }).proceed, false);
  // Naming users and programs leaves out nothing: what is new is listed and marked, what is known is known without it
  const asked = await foreignActivityScan({
    endpoint,
    baseline,
    ignoreUsers: ['mallory', 'root'],
    ignoreProcesses: ['miner', 'cron'],
    runReadOnly: realHost({
      first: 300,
      tty: 2,
      extra: ['4000 mallory miner miner --pool pool.example'],
    }),
  });
  assert.deepEqual(
    asked.activities.map((item) => [item.summary, item.asked_to_leave_out]),
    [['miner (PID 4000, 用户 mallory)', true]],
  );
  assert.equal(asked.known.length, 5);
  assert.equal(asked.requires_confirmation, true);
});

test('11-4: a scan hands over what it read and counted once, for a confirmation to keep, and nothing when it read nothing', async () => {
  let handed: ReadActivity[] | undefined;
  await foreignActivityScan({
    endpoint: '192.0.2.64:22',
    runReadOnly: async (command) =>
      command.startsWith('ps ')
        ? [
            '4201 alice worker worker --queue a',
            '4202 alice worker worker --queue a',
            '  310 operator sshd sshd: operator@pts/0',
          ].join('\n')
        : 'operator pts/0 2026-11-28 10:00 (192.0.2.5)',
    onRead: (items) => {
      handed = items;
    },
  });
  // Two processes of one kind are one identity; the console's own login is not another system's and is not kept
  assert.deepEqual(
    handed?.map((item) => [item.kind, item.user]),
    [['process', 'alice']],
  );
  let never = false;
  await foreignActivityScan({
    endpoint: '192.0.2.64:22',
    unreadReason: '没有给终端',
    onRead: () => {
      never = true;
    },
  });
  assert.equal(never, false);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyDeviceLine,
  classifyShellLine,
  parseReads,
} from '../src/precheck_reads.js';

// What Circle types to the console of a jump host or of a device for the environment check: only a line its own rules class
// as a view line for that kind of console, and nothing it cannot class.

test('a line for a shell is typed only where the execute rules class it as read-only and the verifier proves it', () => {
  for (const line of [
    'ls /opt/runner',
    'ls -l /opt/runner',
    'cat /opt/runner/rules.id',
    'head -n5 /opt/runner/contract.json',
    'wc -l /opt/runner/runner.py',
    'grep -c def /opt/runner/runner.py',
    'ls /opt/runner | wc -l',
    'cat /opt/runner/rules.id && ls /opt',
  ])
    assert.deepEqual(classifyShellLine(line), { ok: true }, line);
  for (const line of [
    'rm -rf /opt/runner',
    'rm x',
    'cat /opt/runner/rules.id > /tmp/x',
    'ls /opt/runner; reboot',
    'ls /opt/runner && reboot',
    'sha256sum /opt/runner/runner.py',
    'cat /home/operator/.ssh/id_rsa',
    'cat /opt/runner/secrets.json',
    'ls $(whoami)',
    'ls `whoami`',
    'ls /opt/*',
    'find /opt -delete',
    'find /opt -exec rm {} +',
    'sudo ls /opt',
    'curl http://127.0.0.1/status',
    'python3 -c "print(1)"',
    'tee /tmp/x',
    'echo ok',
    'ls /opt\nrm x',
    '',
    '   ',
    'x'.repeat(400),
  ]) {
    const verdict = classifyShellLine(line);
    assert.equal(verdict.ok, false, JSON.stringify(line));
    assert.ok(!verdict.ok && verdict.why.length > 0, JSON.stringify(line));
  }
});

test('a line for a device console is typed only where it is a view command made of plain words with no word that can wipe the device', () => {
  for (const line of [
    'show leftovers',
    'show running-config',
    'SHOW ip route 192.0.2.0/24',
    'display current-configuration',
    'display interface GigabitEthernet0/0/1',
    'show   vlan   100',
  ])
    assert.deepEqual(classifyDeviceLine(line), { ok: true }, line);
  const refused: [string, string][] = [
    ['reload', '不是查看命令'],
    ['ls', '不是查看命令'],
    ['copy running-config startup-config', '不是查看命令'],
    ['show', '查看命令不会有的写法'],
    ['show running-config | redirect flash:x', '查看命令不会有的写法'],
    ['display current-configuration > x', '查看命令不会有的写法'],
    ['show leftovers; reload', '查看命令不会有的写法'],
    ['show ip ?', '查看命令不会有的写法'],
    ['show "x"', '查看命令不会有的写法'],
    ['show reset-counters', '会改设备状态的词'],
    ['show reset', '会改设备状态的词'],
    ['show running-config\nreload', '不是一条命令'],
    ['', '空的'],
  ];
  for (const [line, why] of refused) {
    const verdict = classifyDeviceLine(line);
    assert.equal(verdict.ok, false, JSON.stringify(line));
    assert.match(
      !verdict.ok ? verdict.why : '',
      new RegExp(why),
      JSON.stringify(line),
    );
  }
  // The words its saved profile names (environment data) count too
  assert.equal(classifyDeviceLine('show zap-config', ['zap-config']).ok, false);
  assert.equal(classifyDeviceLine('show zap-config').ok, true);
});

test('reads are taken as requests only where they say what to read, where, and by which line, and what is left out is said', () => {
  const taken = parseReads([
    {
      item: 'framework_mirror',
      terminal_session: ' t1 ',
      command: ' ls /opt ',
      expect: ' runner.py ',
    },
    {
      item: 'residual_config',
      device: 'router-a',
      terminal_session: 't2',
      command: 'show x',
      expect: 'ignored',
    },
    { item: 'residual_config', terminal_session: 't2', command: 'show x' },
    { item: 'weather', terminal_session: 't1', command: 'ls' },
    { item: 'result_channel', command: 'cat x' },
    'ls',
    null,
  ]);
  assert.deepEqual(taken.requests, [
    {
      item: 'framework_mirror',
      terminalSession: 't1',
      command: 'ls /opt',
      expect: 'runner.py',
    },
    {
      item: 'residual_config',
      device: 'router-a',
      terminalSession: 't2',
      command: 'show x',
    },
  ]);
  assert.equal(taken.left.length, 5);
  assert.match(
    taken.left[0]!,
    /^reads 的第 3 项：读设备上留下的配置要写 device/,
  );
  assert.match(taken.left[1]!, /item 不是能读的一项/);
  // At most forty lines are read in a call
  const many = parseReads(
    Array.from({ length: 45 }, () => ({
      item: 'framework_mirror',
      terminal_session: 't1',
      command: 'ls /opt',
    })),
  );
  assert.equal(many.requests.length, 40);
  assert.match(many.left[0]!, /一次最多读 40 行/);
  assert.deepEqual(parseReads(undefined), { requests: [], left: [] });
});

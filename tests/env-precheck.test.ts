import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_FIX_REGISTRY,
  assertAutoFixBindings,
  ENV_PRECHECK_SCHEMA,
  executeResidualCleanup,
  formatEnvPrecheckReport,
  PRECHECK_CHECKLIST_VERSION,
  PRECHECK_ITEM_TITLES,
  PRECHECK_REMEDIATION_KINDS,
  PRECHECK_SEVERITIES,
  residualItemLine,
  runEnvPrecheck,
} from '../src/env_precheck.js';

const SECRET_VAL = 'top-secret-precheck-password';

test('11-3: runEnvPrecheck aggregates Layer 1 Circle items non-fail-fast with closed enums and N/A web_terminal_env', async () => {
  const report = await runEnvPrecheck({
    bed_id: 'bed-1127',
    jumpHost: { host: '192.0.2.50:22', hostKeyTrusted: false },
    devices: [
      {
        name: 'dut-1',
        managementIp: '192.0.2.101',
        credentialRef: 'DUT1_PASS',
      },
      { name: 'dut-2' },
    ],
    serialResetConfigured: false,
    checkResultChannel: async () => ({
      exportPathReachable: false,
      statusQueryReachable: false,
    }),
    autoFixChecks: [
      {
        key: 'framework_mirror',
        check: async () => ({
          ok: false,
          evidence: '网关上缺少运行器源码文件',
        }),
      },
      {
        key: 'framework_projection',
        check: async () => ({
          ok: true,
          evidence: 'rules_identity 与派生规则投影一致',
        }),
      },
    ],
    secrets: { JUMP_PASS: SECRET_VAL },
  });

  assert.equal(report.schema, ENV_PRECHECK_SCHEMA);
  assert.equal(report.checklist_version, PRECHECK_CHECKLIST_VERSION);
  assert.equal(report.ready, false);
  assert.equal(report.auto_remediation_attempted, false);

  for (const f of report.findings) {
    assert.ok(PRECHECK_SEVERITIES.includes(f.severity));
    assert.ok(PRECHECK_REMEDIATION_KINDS.includes(f.remediation_kind));
    assert.equal(f.title_zh, PRECHECK_ITEM_TITLES[f.key]);
    assert.ok(f.next_action.length > 0);
  }

  // Non-fail-fast: both dut-1 and dut-2 plus jumphost, framework_mirror, serial_reset_channel, web_terminal_env, result_channel reported together
  assert.ok(
    report.findings.some(
      (f) => f.key === 'jumphost' && f.severity === '严重问题',
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.key === 'device_env' && f.device === 'dut-1' && f.severity === '正常',
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.key === 'device_env' && f.device === 'dut-2' && f.severity === '警告',
    ),
  );
  assert.ok(
    report.findings.some(
      (f) => f.key === 'serial_reset_channel' && f.severity === '警告',
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.key === 'web_terminal_env' && f.owner_component === 'not_applicable',
    ),
  );
  assert.ok(
    report.findings.some(
      (f) => f.key === 'result_channel' && f.severity === '严重问题',
    ),
  );
  assert.ok(
    report.findings.some(
      (f) =>
        f.key === 'framework_mirror' &&
        f.remediation_kind === 'auto_fix' &&
        f.auto_fix_action === AUTO_FIX_REGISTRY.framework_mirror!.action_id,
    ),
  );

  // Rule #8: internal keys stay off formatted screen output
  const rendered = formatEnvPrecheckReport(report);
  assert.equal(rendered.includes('web_terminal_env'), false);
  assert.equal(rendered.includes('result_channel'), false);
  assert.match(rendered, /上机结果回读通道/);
});

test('11-3 Rules #5/#7/#9: checker exceptions turn unknown & blocking without stack leak; auto_fix registry guard catches unbound items', async () => {
  class SecretCrashError extends Error {
    override name = 'ProbeTransportError';
  }
  const report = await runEnvPrecheck({
    bed_id: 'bed-crash',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    devices: [
      {
        name: 'dut-1',
        managementIp: '192.0.2.101',
        credentialRef: 'DUT1_PASS',
      },
    ],
    serialResetConfigured: true,
    checkResultChannel: async () => {
      throw new SecretCrashError(
        `raw crash /Users/private/secrets.json token=${SECRET_VAL}`,
      );
    },
    secrets: { JUMP_PASS: SECRET_VAL },
  });

  assert.equal(report.ready, false);
  const crashed = report.findings.find((f) => f.key === 'result_channel')!;
  assert.equal(crashed.unknown_from_checker_error, true);
  assert.equal(crashed.severity, '严重问题');
  assert.equal(crashed.evidence.includes(SECRET_VAL), false);
  assert.equal(crashed.evidence.includes('/Users/private'), false);
  assert.match(crashed.evidence, /checker_exception:ProbeTransportError/);

  assert.throws(
    () =>
      assertAutoFixBindings([
        {
          key: 'jumphost',
          title_zh: PRECHECK_ITEM_TITLES.jumphost!,
          owner_component: 'automation_platform',
          severity: '严重问题',
          remediation_kind: 'auto_fix',
          evidence: 'bad',
          next_action: 'fix',
        },
      ]),
    /ENV_PRECHECK_UNREGISTERED_AUTO_FIX/,
  );
});

test('11-3 residual cleanup: collects all devices at once and refuses cleanup until user_confirmed=true', async () => {
  const unconfirmed = await runEnvPrecheck({
    bed_id: 'bed-residual',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    devices: [
      {
        name: 'dut-1',
        managementIp: '192.0.2.101',
        credentialRef: 'DUT1_PASS',
      },
      {
        name: 'dut-2',
        managementIp: '192.0.2.102',
        credentialRef: 'DUT2_PASS',
      },
    ],
    checkResiduals: async () => [
      { device: 'dut-1', knownLedgerItems: ['vlan 100'] },
      { device: 'dut-2', foreignItems: ['acl external-99'] },
    ],
    residualUserConfirmed: false,
  });

  assert.equal(unconfirmed.ready, false);
  assert.equal(unconfirmed.residual_cleanup.detected, true);
  assert.deepEqual(unconfirmed.residual_cleanup.known_ledger_items, [
    'dut-1: vlan 100',
  ]);
  assert.deepEqual(unconfirmed.residual_cleanup.foreign_items_to_clear, [
    'dut-2: acl external-99',
  ]);

  let cleaned = 0;
  await assert.rejects(
    executeResidualCleanup(unconfirmed, async () => {
      cleaned++;
      return [];
    }),
    /ENV_PRECHECK_CLEANUP_UNCONFIRMED/,
  );
  assert.equal(cleaned, 0);

  const confirmed = await runEnvPrecheck({
    bed_id: 'bed-residual',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    devices: [
      {
        name: 'dut-1',
        managementIp: '192.0.2.101',
        credentialRef: 'DUT1_PASS',
      },
      {
        name: 'dut-2',
        managementIp: '192.0.2.102',
        credentialRef: 'DUT2_PASS',
      },
    ],
    checkResiduals: async () => [
      { device: 'dut-1', knownLedgerItems: ['vlan 100'] },
      { device: 'dut-2', foreignItems: ['acl external-99'] },
    ],
    residualUserConfirmed: true,
  });
  // The function reports as cleared what the clearing says it cleared, so a clearing that says all of it reports all of it
  const receipt = await executeResidualCleanup(confirmed, async (items) => {
    cleaned++;
    return items;
  });
  assert.equal(cleaned, 1);
  assert.deepEqual(receipt.cleared, [
    'dut-1: vlan 100',
    'dut-2: acl external-99',
  ]);
});

test('11-3 residual cleanup: reports as cleared only the listed items the clearing says it cleared', async () => {
  const report = await runEnvPrecheck({
    bed_id: 'bed-residual',
    checkResiduals: async () => [
      { device: 'dut-1', knownLedgerItems: ['vlan 100'] },
      { device: 'dut-2', foreignItems: ['acl external-99'] },
    ],
    residualUserConfirmed: true,
  });
  const listed = ['dut-1: vlan 100', 'dut-2: acl external-99'];

  // A clearing that cleared nothing, or that did not read the device back, reports nothing: the items stay listed, not done
  const none = await executeResidualCleanup(report, async () => []);
  assert.deepEqual(none.itemsToClear, listed);
  assert.deepEqual(none.cleared, []);

  // One of two: only that one, and a line that was never listed cannot be reported by the clearing
  const one = await executeResidualCleanup(report, async () => [
    'dut-2: acl external-99',
    'dut-3: vlan 7',
  ]);
  assert.deepEqual(one.cleared, ['dut-2: acl external-99']);
});

test('11-3 residual cleanup: the line a cleanup names an item by is the line the precheck lists it by', async () => {
  const report = await runEnvPrecheck({
    bed_id: 'bed-residual',
    checkResiduals: async () => [
      {
        device: 'dut-1',
        foreignItems: ['  ip route   192.0.2.0/24 192.0.2.1 '],
      },
    ],
    residualUserConfirmed: true,
    secrets: {},
  });
  assert.deepEqual(report.residual_cleanup.foreign_items_to_clear, [
    residualItemLine('dut-1', 'ip route 192.0.2.0/24 192.0.2.1'),
  ]);
});

// What a call only says is no reading: an item nobody read is not known, never fine, and the check is not ready with it.

test('11-3 rule 9: an item the check was asked about and nobody read is listed as not known, never as fine, and blocks', async () => {
  const report = await runEnvPrecheck({
    bed_id: 'bed-unread',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    devices: [
      { name: 'dut-1', managementIp: '192.0.2.101', credentialRef: 'D' },
    ],
    unread: [
      { key: 'framework_mirror', said: '没问题：镜像是全的' },
      { key: 'excel_template' },
      { key: 'result_channel', said: '结果导出路径通' },
      { key: 'serial_reset_channel', said: '已配置串口复位通道' },
      { key: 'residual_config', device: 'dut-1' },
    ],
    secrets: { JUMP_PASS: SECRET_VAL },
  });
  const unread = report.findings.filter((f) => f.not_read);
  assert.deepEqual(
    unread.map((f) => [f.key, f.device]),
    [
      ['framework_mirror', undefined],
      ['excel_template', undefined],
      ['serial_reset_channel', undefined],
      ['result_channel', 'jump-host'],
      ['residual_config', 'dut-1'],
    ],
  );
  for (const f of unread) {
    assert.notEqual(f.severity, '正常', f.key);
    assert.match(f.evidence, /^没有人读过/, f.key);
    assert.ok(f.next_action.length > 0 && f.next_action !== '无需处理', f.key);
    assert.notEqual(f.remediation_kind, 'auto_fix', f.key);
    assert.equal(f.title_zh, PRECHECK_ITEM_TITLES[f.key], f.key);
  }
  // The words of the call are shown as the call's, where it said any
  assert.match(
    unread[0]!.evidence,
    /调用里写的是「没问题：镜像是全的」，那只是调用的说法，不算检查/,
  );
  assert.doesNotMatch(unread[1]!.evidence, /调用里写的是/);
  // The serial channel is a warning in InfoTest, and an item nobody read still keeps the check from being ready
  assert.equal(unread[2]!.severity, '警告');
  assert.equal(report.ready, false);
  // One line for each, shown as not known: not as a failure, and no fine item among them
  const rendered = formatEnvPrecheckReport(report);
  assert.equal(
    rendered.split('\n').filter((line) => line.startsWith('- [未知')).length,
    5,
  );
  assert.match(rendered, /\[未知 \| dut-1\] 设备残留配置检查/);
  assert.match(rendered, /尚有阻断项/);
  // Only a reading makes an item fine: with none asked about, the same environment is ready
  const quiet = await runEnvPrecheck({
    bed_id: 'bed-unread',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    devices: [
      { name: 'dut-1', managementIp: '192.0.2.101', credentialRef: 'D' },
    ],
  });
  assert.equal(quiet.ready, true);
  assert.equal(
    quiet.findings.some((f) => f.not_read),
    false,
  );
});

test('11-3 rule 9: what the caller itself read stands, and a claim of the call does not take its place', async () => {
  const report = await runEnvPrecheck({
    bed_id: 'bed-read',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    // The caller ran these probes: they are readings, with the claims of the call beside them
    autoFixChecks: [
      {
        key: 'framework_projection',
        check: async () => ({ ok: true, evidence: '规则身份与运行器一致' }),
      },
    ],
    serialResetConfigured: true,
    checkResultChannel: async () => ({
      exportPathReachable: true,
      statusQueryReachable: false,
    }),
    unread: [
      { key: 'framework_projection', said: '有问题' },
      { key: 'serial_reset_channel', said: '已配置串口复位通道' },
      { key: 'result_channel', said: '结果导出路径不通' },
    ],
  });
  for (const key of [
    'framework_projection',
    'serial_reset_channel',
    'result_channel',
  ]) {
    const found = report.findings.filter((f) => f.key === key);
    assert.equal(found.length, 1, key);
    assert.equal(found[0]!.severity, '正常', key);
    assert.equal(found[0]!.not_read, undefined, key);
  }
  assert.equal(report.ready, true);
});

test('11-3 rule 9: a check of the leftovers that read no device found nothing out, and one that read some names them', async () => {
  const nothing = await runEnvPrecheck({
    bed_id: 'bed-residual',
    checkResiduals: async () => [],
  });
  const asked = nothing.findings.filter((f) => f.key === 'residual_config');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.not_read, true);
  assert.notEqual(asked[0]!.severity, '正常');
  assert.equal(nothing.ready, false);

  const read = await runEnvPrecheck({
    bed_id: 'bed-residual',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
    },
    checkResiduals: async () => [
      { device: 'dut-1', foreignItems: [] },
      { device: 'dut-2' },
      { device: 'dut-1' },
    ],
    // The one not read is listed beside the ones that were, and a device named twice is told once
    unread: [{ key: 'residual_config', device: 'dut-3' }],
  });
  const items = read.findings.filter((f) => f.key === 'residual_config');
  assert.deepEqual(
    items.map((f) => [f.device, f.severity, f.not_read]),
    [
      [undefined, '正常', undefined],
      ['dut-3', '严重问题', true],
    ],
  );
  assert.match(items[0]!.evidence, /dut-1、dut-2）/);
  assert.equal(read.ready, false);
});

test('11-3 rule 9: a jump host whose key only the call says is trusted is listed without it, and the answer says it was not counted', async () => {
  const claimed = await runEnvPrecheck({
    bed_id: 'bed-key',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: false,
      hostKeyClaimed: true,
    },
  });
  const key = claimed.findings.find((f) => f.key === 'jumphost')!;
  assert.equal(key.severity, '严重问题');
  assert.match(
    key.evidence,
    /缺少：主机密钥指纹确认；调用里写了「主机密钥已确认」，不算/,
  );
  assert.match(key.next_action, /terminal_connect/);
  assert.match(key.next_action, /trust for good/);
  assert.equal(claimed.ready, false);
  // Where something else is missing too, the next step is the one for what is missing
  const bare = await runEnvPrecheck({
    bed_id: 'bed-key',
    jumpHost: { host: '192.0.2.50:22', hostKeyTrusted: false },
  });
  assert.match(
    bare.findings.find((f) => f.key === 'jumphost')!.next_action,
    /terminal_profile_save/,
  );
  // The record of trusted keys is the reading: with it the claim is not even mentioned
  const read = await runEnvPrecheck({
    bed_id: 'bed-key',
    jumpHost: {
      host: '192.0.2.50:22',
      user: 'operator',
      credentialRef: 'JUMP_PASS',
      hostKeyTrusted: true,
      hostKeyClaimed: true,
    },
  });
  assert.equal(
    read.findings.find((f) => f.key === 'jumphost')!.severity,
    '正常',
  );
});

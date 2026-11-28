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

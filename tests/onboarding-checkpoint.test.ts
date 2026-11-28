import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { foreignActivityScan } from '../src/foreign_activity.js';
import {
  applyForeignActivityCheckpointGate,
  beginOrResumeOnboarding,
  loadOnboardingCheckpoint,
  ONBOARDING_CHECKPOINT_SCHEMA,
  onboardingCheckpointPath,
  pendingOnboardingDevices,
  recordOnboardingDeviceClaim,
  recordOnboardingDeviceProbe,
  recordOnboardingStepClaim,
  recordOnboardingStepCompleted,
  shouldRunOnboardingStep,
  toOnboardingCheckpointContract,
} from '../src/onboarding_checkpoint.js';
import { scratch } from './helpers.js';

const RULES_SHA = 'a'.repeat(64);
const SECRET_PASS = 'device-secret-never-persisted';

test('11-5 / S11-10: onboarding-checkpoint@1 resumes in a brand new session by bed_endpoint without repeating completed steps or reachable devices', async (t) => {
  const home = scratch(t);
  const endpoint = '192.0.2.50:22';
  const calls: string[] = [];

  // Session 1 completes jump_connect, foreign_scan, gateway_install, and device-a; device-b fails
  const first = beginOrResumeOnboarding(endpoint, {
    home,
    sessionId: 'session-one',
    devices: ['device-a', 'device-b'],
  });
  assert.equal(first.resumed, false);
  assert.equal(first.checkpoint.schema, ONBOARDING_CHECKPOINT_SCHEMA);
  assert.equal(first.checkpoint.current_step, 'jump_connect');

  if (shouldRunOnboardingStep(first.checkpoint, 'jump_connect')) {
    calls.push('jump_connect');
    recordOnboardingStepCompleted(endpoint, 'jump_connect', { home });
  }

  // A scan that read the environment through a console and found another user's program running
  const scanReport = await foreignActivityScan({
    endpoint,
    runReadOnly: async () => '4201 alice python3 python3 runner.py',
  });
  assert.equal(scanReport.looked, true);
  const blocked = applyForeignActivityCheckpointGate(endpoint, scanReport, {
    home,
    confirmed: false,
  });
  assert.equal(blocked.proceed, false);
  assert.equal(blocked.checkpoint.current_step, 'foreign_scan');
  assert.equal(blocked.checkpoint.foreign_activity_confirmed, false);

  const approved = applyForeignActivityCheckpointGate(endpoint, scanReport, {
    home,
    confirmed: true,
  });
  assert.equal(approved.proceed, true);
  assert.equal(approved.checkpoint.foreign_activity_confirmed, true);
  assert.equal(approved.checkpoint.current_step, 'gateway_install');

  calls.push('gateway_install');
  recordOnboardingStepCompleted(endpoint, 'gateway_install', {
    home,
    rulesIdentity: {
      sha256: RULES_SHA,
      id: 'gateway-rules-1',
      version: '1.0.0',
    },
  });

  recordOnboardingDeviceProbe(
    endpoint,
    'device-a',
    { status: 'reachable', target: '192.0.2.101:22', detail: 'ok' },
    { home, secrets: { DEV_PASS: SECRET_PASS } },
  );
  const afterFailure = recordOnboardingDeviceProbe(
    endpoint,
    'device-b',
    {
      status: 'unreachable',
      target: '192.0.2.102:22',
      detail: `ECONNREFUSED using ${SECRET_PASS}`,
    },
    { home, secrets: { DEV_PASS: SECRET_PASS } },
  );
  assert.deepEqual(afterFailure.failed_devices, ['device-b']);
  assert.equal(afterFailure.current_step, 'device_reachability');

  // Verify 0600 file permissions and zero secret leakage on disk
  const filePath = onboardingCheckpointPath(endpoint, home);
  if (process.platform !== 'win32') {
    assert.equal(statSync(filePath).mode & 0o077, 0);
  }
  assert.equal(readFileSync(filePath, 'utf8').includes(SECRET_PASS), false);

  // Brand new Session 2 loads strictly by bed_endpoint (with case/whitespace differences)
  const resumed = beginOrResumeOnboarding(' 192.0.2.50:22 ', {
    home,
    sessionId: 'session-two',
    devices: ['device-a', 'device-b'],
  });
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.checkpoint.session_id, 'session-two');
  assert.equal(
    resumed.checkpoint.checkpoint_id,
    first.checkpoint.checkpoint_id,
  );
  assert.equal(
    shouldRunOnboardingStep(resumed.checkpoint, 'jump_connect'),
    false,
  );
  assert.equal(
    shouldRunOnboardingStep(resumed.checkpoint, 'foreign_scan'),
    false,
  );
  assert.equal(
    shouldRunOnboardingStep(resumed.checkpoint, 'gateway_install'),
    false,
  );
  assert.equal(
    shouldRunOnboardingStep(resumed.checkpoint, 'device_reachability'),
    true,
  );
  assert.deepEqual(
    pendingOnboardingDevices(resumed.checkpoint, ['device-a', 'device-b']),
    ['device-b'],
  );

  // Only device-b is probed on resume; once reachable, onboarding advances to precheck
  const fixed = recordOnboardingDeviceProbe(
    endpoint,
    'device-b',
    { status: 'reachable', target: '192.0.2.102:22' },
    { home },
  );
  assert.deepEqual(fixed.failed_devices, []);
  const afterDevices = recordOnboardingStepCompleted(
    endpoint,
    'device_reachability',
    { home },
  );
  assert.equal(afterDevices.current_step, 'precheck');

  // Strict 8-key closed contract envelope matches design-automation-platform.md §2.1(e)
  const contract = toOnboardingCheckpointContract(
    loadOnboardingCheckpoint(endpoint, home)!,
  );
  assert.deepEqual(Object.keys(contract).sort(), [
    'bed_endpoint',
    'checkpoint_id',
    'completed_steps',
    'current_step',
    'failed_devices',
    'foreign_activity_confirmed',
    'rules_identity',
    'schema',
  ]);
  assert.equal(calls.filter((step) => step === 'jump_connect').length, 1);
});

test('S11-3: a scan that looked at nothing records no step and no agreement, whatever the person said', async (t) => {
  const home = scratch(t);
  const endpoint = '192.0.2.60:22';
  const unread = await foreignActivityScan({
    endpoint,
    observed: [
      {
        kind: 'process',
        summary: 'alice python3 (PID 4201)',
        pid: 4201,
        user: 'alice',
        detail: 'python3 runner.py',
      },
    ],
  });
  assert.equal(unread.looked, false);
  for (const confirmed of [false, true]) {
    const applied = applyForeignActivityCheckpointGate(endpoint, unread, {
      home,
      confirmed,
    });
    assert.equal(applied.proceed, false);
    assert.deepEqual(applied.checkpoint.completed_steps, []);
    assert.equal(applied.checkpoint.foreign_activity_confirmed, false);
    // Nothing was looked at, so the record is not moved on to the scan step either
    assert.equal(applied.checkpoint.current_step, 'jump_connect');
    assert.match(applied.disclosure_zh, /没有读到/);
  }
  assert.deepEqual(
    loadOnboardingCheckpoint(endpoint, home)?.completed_steps,
    [],
  );

  // A record that is further on is left as it is
  recordOnboardingStepCompleted(endpoint, 'jump_connect', { home });
  const later = applyForeignActivityCheckpointGate(endpoint, unread, {
    home,
    confirmed: true,
  });
  assert.equal(later.checkpoint.current_step, 'foreign_scan');
  assert.deepEqual(later.checkpoint.completed_steps, ['jump_connect']);
});

test('S11-3: a scan that looked and found nobody completes the step, and the record does not say anybody agreed to anything', async (t) => {
  const home = scratch(t);
  const endpoint = '192.0.2.61:22';
  // What runs is the login the console itself made: the console names it, and a call has no say in whose it is
  const clean = await foreignActivityScan({
    endpoint,
    runReadOnly: async (command) =>
      command.startsWith('ps ')
        ? '  310 operator sshd sshd: operator@pts/0'
        : 'operator pts/0 2026-11-27 10:00 (192.0.2.80)',
  });
  assert.equal(clean.looked, true);
  assert.equal(clean.detected, false);
  const applied = applyForeignActivityCheckpointGate(endpoint, clean, { home });
  assert.equal(applied.proceed, true);
  assert.deepEqual(applied.checkpoint.completed_steps, ['foreign_scan']);
  assert.equal(applied.checkpoint.foreign_activity_confirmed, false);
});

// ---- what the model says about a step Circle holds no evidence of: recorded as its word, shown as not confirmed, never as done ----

test('11-5: a step the model only says is done is kept as its word (未确认), never as completed, and nothing downstream treats it as done', (t) => {
  const home = scratch(t);
  const endpoint = '192.0.2.70:22';
  const said = recordOnboardingStepClaim(endpoint, 'gateway_install', {
    home,
    reason: '没有读过',
    rulesIdentity: { sha256: RULES_SHA, id: 'gateway-rules-1' },
  });
  // Not completed, and the step still comes next
  assert.deepEqual(said.completed_steps, []);
  assert.equal(said.current_step, 'jump_connect');
  assert.equal(shouldRunOnboardingStep(said, 'gateway_install'), true);
  assert.equal(said.unconfirmed_steps?.gateway_install?.reason, '没有读过');
  // What came with it is the model's word too: it is not the gateway's identity in the record
  assert.equal(said.rules_identity, undefined);
  assert.equal(
    said.unconfirmed_steps?.gateway_install?.rules_identity?.sha256,
    RULES_SHA,
  );
  // The closed contract does not move: its keys are the same, and the identity is not among them, since nothing recorded it
  const contract = toOnboardingCheckpointContract(said);
  assert.deepEqual(Object.keys(contract).sort(), [
    'bed_endpoint',
    'checkpoint_id',
    'completed_steps',
    'current_step',
    'failed_devices',
    'foreign_activity_confirmed',
    'schema',
  ]);
  assert.deepEqual(contract.completed_steps, []);
  // What was said survives a reload
  const loaded = loadOnboardingCheckpoint(endpoint, home)!;
  assert.deepEqual(Object.keys(loaded.unconfirmed_steps ?? {}), [
    'gateway_install',
  ]);
  // Where Circle holds the evidence later, the step is done and the word is gone
  const done = recordOnboardingStepCompleted(endpoint, 'gateway_install', {
    home,
    rulesIdentity: { sha256: RULES_SHA },
  });
  assert.deepEqual(done.completed_steps, ['gateway_install']);
  assert.equal(done.unconfirmed_steps?.gateway_install, undefined);
  assert.equal(done.rules_identity?.sha256, RULES_SHA);
});

test('11-5: a device the model only says is reachable stays to be reached, and a confirmed one is skipped on resume', (t) => {
  const home = scratch(t);
  const endpoint = '192.0.2.71:22';
  beginOrResumeOnboarding(endpoint, {
    home,
    devices: ['device-a', 'device-b'],
  });
  recordOnboardingDeviceClaim(
    endpoint,
    'device-a',
    { status: 'reachable', target: '192.0.2.101:22', detail: 'ok' },
    { home, reason: '没有终端' },
  );
  const after = loadOnboardingCheckpoint(endpoint, home)!;
  assert.equal(after.device_states['device-a']?.status, 'pending');
  assert.equal(after.device_states['device-a']?.unconfirmed?.said, 'reachable');
  assert.deepEqual(after.failed_devices, []);
  assert.deepEqual(pendingOnboardingDevices(after, ['device-a', 'device-b']), [
    'device-a',
    'device-b',
  ]);
  // Circle's own reading makes it reachable, and a word that comes later does not take that back
  recordOnboardingDeviceProbe(
    endpoint,
    'device-a',
    { status: 'reachable', target: '192.0.2.101:22' },
    { home },
  );
  recordOnboardingDeviceClaim(
    endpoint,
    'device-a',
    { status: 'unreachable' },
    { home, reason: '没有终端' },
  );
  const kept = loadOnboardingCheckpoint(endpoint, home)!;
  assert.equal(kept.device_states['device-a']?.status, 'reachable');
  assert.equal(
    kept.device_states['device-a']?.unconfirmed?.said,
    'unreachable',
  );
  assert.deepEqual(pendingOnboardingDevices(kept, ['device-a', 'device-b']), [
    'device-b',
  ]);
});

test('11-5: an unconfirmed word in a record that was damaged or written by hand is read as far as it is sound, and never as a step done', (t) => {
  const home = scratch(t);
  const endpoint = '192.0.2.72:22';
  recordOnboardingStepClaim(endpoint, 'gateway_install', { home, reason: 'r' });
  const path = onboardingCheckpointPath(endpoint, home);
  const good = JSON.parse(readFileSync(path, 'utf8')) as Record<string, any>;
  writeFileSync(
    path,
    JSON.stringify({
      ...good,
      unconfirmed_steps: {
        gateway_install: {
          said_at: 'now',
          reason: 7,
          rules_identity: { sha256: 'not-hex' },
        },
        register_acquire: 'yes',
        done: { said_at: 1, reason: 'x' },
        unknown_step: { said_at: 1, reason: 'x' },
      },
      last_precheck: { bed_id: 'b', layer: 'l', ready: 'yes', at: 1 },
      device_states: {
        'device-a': {
          status: 'pending',
          updated_at: 1,
          unconfirmed: { said: 'reachable', reason: 'r', at: 'x', target: 5 },
        },
        'device-b': {
          status: 'pending',
          updated_at: 1,
          unconfirmed: { said: 'fine' },
        },
      },
    }),
  );
  const loaded = loadOnboardingCheckpoint(endpoint, home)!;
  assert.deepEqual(Object.keys(loaded.unconfirmed_steps ?? {}), [
    'gateway_install',
  ]);
  assert.equal(loaded.unconfirmed_steps?.gateway_install?.reason, '');
  assert.equal(
    loaded.unconfirmed_steps?.gateway_install?.rules_identity,
    undefined,
  );
  assert.equal(loaded.last_precheck, undefined);
  assert.equal(
    loaded.device_states['device-a']?.unconfirmed?.said,
    'reachable',
  );
  assert.equal(loaded.device_states['device-a']?.unconfirmed?.at, 0);
  assert.equal(loaded.device_states['device-b']?.unconfirmed, undefined);
  assert.deepEqual(loaded.completed_steps, []);
});

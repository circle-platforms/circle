import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { foreignActivityScan } from '../src/foreign_activity.js';
import {
  applyForeignActivityCheckpointGate,
  beginOrResumeOnboarding,
  loadOnboardingCheckpoint,
  ONBOARDING_CHECKPOINT_SCHEMA,
  onboardingCheckpointPath,
  pendingOnboardingDevices,
  recordOnboardingDeviceProbe,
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

  const scanReport = await foreignActivityScan({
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

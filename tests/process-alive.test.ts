import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mayStillRun, processExists } from '../src/process_alive.js';
import { processEnded, processGone, writtenPids } from './helpers.js';

function deadPid(): number {
  const result = spawnSync(process.execPath, ['-e', '']);
  assert.ok(result.pid && result.pid > 0, 'spawned child reported a pid');
  return result.pid;
}

test('processExists and mayStillRun reject zero, negative, non-integer and exited pids', () => {
  const now = Date.now();
  assert.equal(processExists(process.pid), true);
  assert.equal(mayStillRun(process.pid, now), true);

  for (const invalid of [
    0,
    -1,
    -process.pid,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1.5,
  ]) {
    assert.equal(
      processExists(invalid),
      false,
      `processExists(${String(invalid)}) must be false`,
    );
    assert.equal(
      mayStillRun(invalid, now),
      false,
      `mayStillRun(${String(invalid)}) must be false`,
    );
  }

  const exited = deadPid();
  assert.equal(processExists(exited), false);
  assert.equal(mayStillRun(exited, now), false);
});

test('a process of which it cannot be told whether it runs is not taken for gone', (t) => {
  for (const [code, runs] of [
    ['ESRCH', false],
    ['EPERM', true],
    ['EIO', true],
  ] as const) {
    const kill = t.mock.method(process, 'kill', () => {
      throw Object.assign(new Error(code), { code });
    });
    assert.equal(processExists(4711), runs, code);
    kill.mock.restore();
  }
});

test('processGone and processEnded treat zero, negative, non-integer and exited pids as ended', () => {
  assert.equal(processGone(process.pid), false);
  assert.equal(processEnded(process.pid), false);

  for (const invalid of [
    0,
    -1,
    -process.pid,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1.5,
  ]) {
    assert.equal(
      processGone(invalid),
      true,
      `processGone(${String(invalid)}) must be true`,
    );
    assert.equal(
      processEnded(invalid),
      true,
      `processEnded(${String(invalid)}) must be true`,
    );
  }

  const exited = deadPid();
  assert.equal(processGone(exited), true);
  assert.equal(processEnded(exited), true);
});

test('writtenPids ignores empty or unterminated pid files before reporting the pid', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'circle-pid-file-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidPath = join(dir, 'background.pid');
  assert.equal(writtenPids(pidPath), undefined);

  // Simulates the window between open() creating a 0-byte file and write() completing,
  // where Number(readFileSync(pidPath, 'utf8')) would produce 0.
  writeFileSync(pidPath, '');
  assert.equal(writtenPids(pidPath), undefined);

  writeFileSync(pidPath, String(process.pid));
  assert.equal(writtenPids(pidPath), undefined);

  writeFileSync(pidPath, `${process.pid}\n`);
  assert.deepEqual(writtenPids(pidPath), [process.pid]);
});

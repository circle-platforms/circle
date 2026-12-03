import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  FLAKY_ANNOTATION_LIMIT,
  flakyTests,
  reportFlakyTests,
} from '../scripts/flaky-tests.js';
import {
  afterStall,
  processesUnder,
  runningTestFiles,
  runTests,
} from '../scripts/test.js';
import { scratch, until } from './helpers.js';

function suite(t: Parameters<typeof scratch>[0]) {
  const directory = scratch(t, 'circle-test-runner-');
  const runs = join(directory, 'runs.log');
  writeFileSync(
    join(directory, 'flaky.test.ts'),
    `import { describe, test } from 'node:test';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const log = (name: string) => appendFileSync(${JSON.stringify(runs)}, name + '\\n');
test('steady', () => log('steady'));
describe('group', () => {
  test('fails once', () => {
    log('fails once');
    if (!existsSync('failed-once')) {
      writeFileSync('failed-once', '');
      throw Error('first attempt fails');
    }
  });
});
`,
  );
  writeFileSync(
    join(directory, 'broken.test.ts'),
    `import { test } from 'node:test';
test('always fails', () => { throw Error('every attempt fails'); });
`,
  );
  writeFileSync(
    join(directory, 'nested-steady.test.ts'),
    `import { test } from 'node:test';
import { appendFileSync } from 'node:fs';
const log = (name: string) => appendFileSync(${JSON.stringify(runs)}, name + '\\n');
test('stable parent', async (t) => {
  await t.test('stable child', () => log('stable child'));
  await t.test('another stable child', () => log('another stable child'));
});
`,
  );
  writeFileSync(
    join(directory, 'nested-flaky.test.ts'),
    `import { test } from 'node:test';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const log = (name: string) => appendFileSync(${JSON.stringify(runs)}, name + '\\n');
test('parent with failure', async (t) => {
  await t.test('stable sibling', () => log('stable sibling'));
  await t.test('flaky child', () => {
    log('flaky child');
    if (!existsSync('nested-failed-once')) {
      writeFileSync('nested-failed-once', '');
      throw Error('first attempt fails');
    }
  });
});
`,
  );
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const lines: string[] = [];
  const summaryFile = join(directory, 'summary.md');
  writeFileSync(summaryFile, '');
  const run = (
    files: string[],
    ci = true,
    watch?: Parameters<typeof runTests>[0]['watch'],
  ) =>
    runTests({
      files,
      ci,
      cwd: directory,
      env,
      stdio: 'pipe',
      log: (line) => lines.push(line),
      summaryFile,
      watch,
    });
  return { directory, runs, lines, summaryFile, run };
}

test('on CI a test that passes only when it runs again is named in a warning and the job summary', async (t) => {
  const { runs, lines, summaryFile, run } = suite(t);
  assert.equal(await run(['flaky.test.ts']), 0);
  assert.deepEqual(readFileSync(runs, 'utf8').trim().split('\n'), [
    'steady',
    'fails once',
    'fails once',
  ]);
  const warnings = lines.filter((line) => line.startsWith('::warning'));
  assert.deepEqual(warnings, [
    '::warning title=flaky test::flaky.test.ts › group › fails once',
  ]);
  const summary = readFileSync(summaryFile, 'utf8');
  assert.match(summary, /### Flaky tests in the suite/);
  assert.match(summary, /\| flaky\.test\.ts \| group › fails once \|/);
  assert.doesNotMatch(summary, /steady/);
});

test('on CI a test that fails every time still fails the run and warns of nothing', async (t) => {
  const { lines, summaryFile, run } = suite(t);
  assert.equal(await run(['flaky.test.ts', 'broken.test.ts']), 1);
  assert.ok(
    lines.includes('# the suite failed; running only its failed tests again'),
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith('::warning')),
    [],
  );
  assert.equal(readFileSync(summaryFile, 'utf8'), '');
});

test('replayed passing subtests in another file are not reported as flaky', async (t) => {
  const { runs, lines, summaryFile, run } = suite(t);
  assert.equal(await run(['flaky.test.ts', 'nested-steady.test.ts']), 0);
  const executions = readFileSync(runs, 'utf8').trim().split('\n');
  assert.equal(executions.filter((name) => name === 'stable child').length, 1);
  assert.equal(
    executions.filter((name) => name === 'another stable child').length,
    1,
  );
  assert.deepEqual(
    lines.filter((line) => line.startsWith('::warning')),
    ['::warning title=flaky test::flaky.test.ts › group › fails once'],
  );
  assert.doesNotMatch(readFileSync(summaryFile, 'utf8'), /stable child/);
});

test('a failing child is named while its passing sibling stays unreported', async (t) => {
  const { runs, lines, summaryFile, run } = suite(t);
  assert.equal(await run(['nested-flaky.test.ts']), 0);
  const executions = readFileSync(runs, 'utf8').trim().split('\n');
  assert.equal(
    executions.filter((name) => name === 'stable sibling').length,
    1,
  );
  assert.equal(executions.filter((name) => name === 'flaky child').length, 2);
  assert.deepEqual(
    lines.filter((line) => line.startsWith('::warning')),
    [
      '::warning title=flaky test::nested-flaky.test.ts › parent with failure › flaky child',
    ],
  );
  assert.doesNotMatch(readFileSync(summaryFile, 'utf8'), /stable sibling/);
});

test('outside CI a failing test runs once and fails the run', async (t) => {
  const { runs, lines, run } = suite(t);
  assert.equal(await run(['flaky.test.ts'], false), 1);
  assert.deepEqual(readFileSync(runs, 'utf8').trim().split('\n'), [
    'steady',
    'fails once',
  ]);
  assert.deepEqual(lines, []);
});

test('only the first ten flaky tests become annotations; the summary lists all', (t) => {
  const { directory, lines, summaryFile } = suite(t);
  const state = join(directory, 'state.json');
  const entries = Object.fromEntries(
    Array.from({ length: 12 }, (_, index) => [
      `tests/many.test.ts:${index + 1}:1`,
      { name: `case ${index + 1}`, children: [], passed_on_attempt: 1 },
    ]),
  );
  writeFileSync(state, JSON.stringify([{}, entries]));
  const flaky = flakyTests(state);
  assert.equal(flaky.length, 12);
  reportFlakyTests(flaky, { log: (line) => lines.push(line), summaryFile });
  assert.equal(
    lines.filter((line) => line.startsWith('::warning')).length,
    FLAKY_ANNOTATION_LIMIT,
  );
  assert.match(lines.at(-1)!, /^# 2 more flaky tests: .*case 11; .*case 12$/);
  assert.equal(
    readFileSync(summaryFile, 'utf8').match(/\| tests\/many\.test\.ts \|/g)
      ?.length,
    12,
  );
});

test('the test files a run still has are the ones its runner started, in the order the runner takes them', () => {
  const node =
    '/usr/bin/node --require /x/preflight.cjs --import file:///x/loader.mjs';
  const rows = [
    {
      pid: 10,
      ppid: 1,
      command:
        'node --import file:///x/metrics.mjs /x/node_modules/tsx/dist/cli.mjs --test --test-timeout=240000 tests/*.test.ts',
    },
    {
      pid: 11,
      ppid: 10,
      command: `${node} --test --test-timeout=240000 tests/*.test.ts`,
    },
    {
      pid: 12,
      ppid: 11,
      command: `${node} --test-timeout=240000 tests/zebra.test.ts`,
    },
    {
      pid: 13,
      ppid: 11,
      command: `${node} --test-timeout=240000 tests/alpha.test.ts`,
    },
    // What a test started is no file of the run, whatever its last argument
    {
      pid: 14,
      ppid: 13,
      command: '/usr/bin/node /tmp/run.mjs tests/fixture.test.ts',
    },
    {
      pid: 15,
      ppid: 11,
      command:
        '/x/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.28.2 --ping',
    },
    // A run that one of the files started: its files are not this run's, even the one that sorts first
    {
      pid: 16,
      ppid: 13,
      command: `${node} --test --test-timeout=240000 inner.test.ts`,
    },
    {
      pid: 17,
      ppid: 16,
      command: `${node} --test-timeout=240000 aaa-inner.test.ts`,
    },
    // Another run's file
    {
      pid: 20,
      ppid: 1,
      command: `${node} --test-timeout=240000 tests/other.test.ts`,
    },
  ];
  assert.deepEqual(runningTestFiles(rows, 10), [
    { pid: 13, file: 'tests/alpha.test.ts' },
    { pid: 12, file: 'tests/zebra.test.ts' },
  ]);
  assert.deepEqual(
    processesUnder(rows, 10).map((row) => row.pid),
    [11, 12, 13, 15, 14, 16, 17],
  );
  assert.deepEqual(runningTestFiles(rows, 20), []);
  // As Windows writes a command line: the program quoted, the file with backslashes
  const exe =
    '"C:\\hostedtoolcache\\node\\node.exe" --require D:\\a\\preflight.cjs';
  assert.deepEqual(
    runningTestFiles(
      [
        {
          pid: 100,
          ppid: 4,
          command: `${exe} --test --test-timeout=240000 tests\\a.test.ts tests\\b.test.ts`,
        },
        {
          pid: 104,
          ppid: 100,
          command: `${exe} --test-timeout=240000 tests\\b.test.ts`,
        },
        {
          pid: 108,
          ppid: 100,
          command: `${exe} --test-timeout=240000 "tests\\a.test.ts"`,
        },
      ],
      100,
    ),
    [
      { pid: 108, file: 'tests\\a.test.ts' },
      { pid: 104, file: 'tests\\b.test.ts' },
    ],
  );
});

test('a stall ends the file the runner waits for, and the whole run when no file runs or the run keeps stalling', () => {
  const files = [
    { pid: 13, file: 'a.test.ts' },
    { pid: 12, file: 'z.test.ts' },
  ];
  assert.deepEqual(afterStall(files, 1), { file: files[0] });
  assert.deepEqual(afterStall(files, 3), { file: files[0] });
  assert.deepEqual(afterStall(files, 4), { run: true });
  assert.deepEqual(afterStall([], 1), { run: true });
});

test(
  'on CI a test file whose process does not end is ended once the run has printed nothing for longer than a test may take, and the run goes on',
  { timeout: 240_000 },
  async (t) => {
    const { directory, runs, lines, summaryFile, run } = suite(t);
    const listening = join(directory, 'listening');
    writeFileSync(
      join(directory, 'stays.test.ts'),
      `import { test } from 'node:test';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
test('leaves a server listening the first time', async () => {
  appendFileSync(${JSON.stringify(runs)}, 'stays\\n');
  if (existsSync(${JSON.stringify(listening)})) return;
  await new Promise<void>((resolve) => createServer().listen(0, '127.0.0.1', () => resolve()));
  writeFileSync(${JSON.stringify(listening)}, '');
});
`,
    );
    writeFileSync(
      join(directory, 'zz-after.test.ts'),
      `import { test } from 'node:test';
import { appendFileSync } from 'node:fs';
test('a file after it', () => appendFileSync(${JSON.stringify(runs)}, 'after\\n'));
`,
    );
    // The watch reads this clock. It stands still until the file is known to stay, runs from then until the watch
    // has acted, and stands still again: whatever the machine's pace, the watch can find nothing but that file, and
    // finds it once
    const clock = {
      now: 0,
      from: undefined as number | undefined,
      stopped: false,
    };
    const result = run(['stays.test.ts', 'zz-after.test.ts'], true, {
      stallMs: 60_000,
      pollMs: 20,
      now: () => {
        if (clock.from !== undefined && !clock.stopped)
          clock.now = (Date.now() - clock.from) * 200;
        return clock.now;
      },
    });
    await until(() => existsSync(listening), {
      timeout: 120_000,
      label: 'the test file to leave its server listening',
    });
    clock.from = Date.now();
    await until(() => lines.some((line) => /ending its process/.test(line)), {
      timeout: 120_000,
      label: 'the watch to end the file that stays',
    });
    clock.stopped = true;
    assert.equal(await result, 0);
    assert.deepEqual(
      lines.filter((line) => line.includes('test file did not end')),
      [
        '::warning title=test file did not end::stays.test.ts still ran after 60 s without a word from the run, longer than a test may take; its process was ended',
      ],
    );
    assert.equal(
      lines.filter((line) => /ending its process/.test(line)).length,
      1,
    );
    assert.ok(
      lines.includes('# the suite failed; running only its failed tests again'),
    );
    const executions = readFileSync(runs, 'utf8').trim().split('\n');
    // The file after it ran once: it was not ended with the one that stayed, and had no need to run again
    assert.equal(executions.filter((name) => name === 'after').length, 1);
    assert.ok(executions.includes('stays'));
    const summary = readFileSync(summaryFile, 'utf8');
    assert.match(summary, /### Test file that did not end/);
    assert.match(summary, /`stays\.test\.ts`/);
  },
);

test(
  'on CI a run that goes on printing is not taken for one that stands still, however long it lasts',
  { timeout: 240_000 },
  async (t) => {
    const { directory, lines, run } = suite(t);
    const go = (name: string) => join(directory, name);
    writeFileSync(
      join(directory, 'talks.test.ts'),
      `import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const told = async (file: string) => { while (!existsSync(file)) await delay(10); };
test('first', () => {});
test('second', () => told(${JSON.stringify(go('second'))}));
test('third', () => told(${JSON.stringify(go('third'))}));
`,
    );
    // The clock moves only when the test says so, and only after it has seen what the run printed
    const clock = { now: 0 };
    let printed = '';
    const result = run(['talks.test.ts'], true, {
      stallMs: 60_000,
      pollMs: 20,
      now: () => clock.now,
      printed: (text) => {
        printed += text;
      },
    });
    const shows = (name: string) =>
      until(() => printed.includes(`✔ ${name}`), {
        timeout: 120_000,
        label: `the run to print ${name}`,
      });
    await shows('first');
    // Not yet as long as a run may stay silent
    clock.now = 59_999;
    writeFileSync(go('second'), '');
    await shows('second');
    // Longer than that since the run began, and not since it last printed
    clock.now = 2 * 59_999;
    await new Promise((resolve) => setTimeout(resolve, 300));
    writeFileSync(go('third'), '');
    assert.equal(await result, 0);
    assert.deepEqual(
      lines.filter((line) => /did not end|nothing printed/.test(line)),
      [],
    );
  },
);

// scripts/knowledge-test-metrics.mjs is no part of a test run: it is loaded by hand, as
// docs/workbench/knowledge-validation.md shows. Each test here runs a small module in a
// process of its own with the script loaded before it, as NODE_OPTIONS would load it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { scratch } from './helpers.js';

const preload = pathToFileURL(
  join(import.meta.dirname, '../scripts/knowledge-test-metrics.mjs'),
).href;
const run = promisify(execFile);
/** What a module printed with the script loaded, and the counters its process left. */
async function under(t: TestContext, source: string) {
  const root = scratch(t, 'circle-metrics-preload-');
  const metrics = join(root, 'metrics');
  mkdirSync(metrics);
  const { stdout } = await run(
    process.execPath,
    ['--import', preload, '--input-type=module', '-e', source],
    {
      cwd: root,
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        CIRCLE_KNOWLEDGE_TEST_METRICS: metrics,
        CIRCLE_KNOWLEDGE_TEST_STRICT_CLEANUP: '1',
      },
    },
  );
  const counters = readdirSync(metrics).map(
    (name) =>
      JSON.parse(readFileSync(join(metrics, name), 'utf8')) as Record<
        string,
        number | boolean | string
      >,
  );
  return { printed: JSON.parse(stdout) as Record<string, unknown>, counters };
}

test('with strict clean-up, removing a folder that holds an open database is refused as Windows refuses it, and goes through once the database is closed', async (t) => {
  const { printed, counters } = await under(
    t,
    `import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
const folder = join(process.cwd(), 'data');
mkdirSync(folder);
const database = new DatabaseSync(join(folder, 'store.sqlite'));
database.exec('CREATE TABLE entry (id INTEGER)');
const remove = () =>
  rm(folder, { recursive: true, force: true }).then(
    () => 'removed',
    (error) => error.code,
  );
const open = await remove();
const kept = existsSync(folder);
database.close();
console.log(JSON.stringify({ open, kept, closed: await remove(), left: existsSync(folder) }));`,
  );
  assert.deepEqual(printed, {
    open: 'EBUSY',
    kept: true,
    closed: 'removed',
    left: false,
  });
  assert.equal(counters.length, 1);
  assert.equal(counters[0]!.removalsWhileDatabaseOpen, 1);
  assert.equal(counters[0]!.sqliteOpens, 1);
  assert.equal(counters[0]!.complete, true);
});

test('a function the script counts keeps what it carried: a promisified execFile still resolves to what the command printed', async (t) => {
  const { printed, counters } = await under(
    t,
    `import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const result = await promisify(execFile)(process.execPath, ['-e', 'console.log(40 + 2)'], {
  env: { ...process.env, NODE_OPTIONS: '' },
});
console.log(JSON.stringify({ kind: typeof result, stdout: String(result.stdout).trim(), stderr: result.stderr }));`,
  );
  assert.deepEqual(printed, { kind: 'object', stdout: '42', stderr: '' });
  assert.equal(counters[0]!.processes, 1);
});

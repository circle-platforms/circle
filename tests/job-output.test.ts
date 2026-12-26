import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { JobRegistry } from '../src/jobs.js';
import {
  discardOutput,
  discardOutputOf,
  endedRuns,
} from '../src/job_output.js';
import { Sandbox } from '../src/sandbox.js';
import { cleanup, scratch, startedDaysAgo } from './helpers.js';

const DAY = 86_400_000;
const gonePid = 2_147_483_646;
const signal = new AbortController().signal;
const unix = {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
};

function setup(t: TestContext) {
  const folder = scratch(t);
  const data = join(folder, 'data');
  startedDaysAgo(t, 365);
  const sandbox = new Sandbox(folder, data);
  const open = () => {
    const jobs = new JobRegistry(sandbox);
    cleanup(t, () => jobs.close().then(() => {}));
    return jobs;
  };
  let script = 0;
  const command = (code: string) => {
    const path = join(folder, `command-${++script}.cjs`);
    writeFileSync(path, code);
    return `"${process.execPath}" "${path}"`;
  };
  /** What another run left: its output, whose each is, and its scratch files. */
  const leave = (pid: number, began: number, owners: string[]) => {
    const name = `${pid}-${began}-abcdef01`;
    for (const parent of ['background_jobs', 'scratch'])
      mkdirSync(join(data, parent, name), { recursive: true });
    const output = join(data, 'background_jobs', name);
    owners.forEach((_, i) =>
      writeFileSync(join(output, `run-${i + 1}.log`), 'printed'),
    );
    writeFileSync(
      join(output, 'owners'),
      owners.map((id, i) => `${i + 1} ${id}\n`).join(''),
    );
    writeFileSync(join(data, 'scratch', name, 'written'), 'by a command');
    return name;
  };
  const files = (name: string, parent = 'background_jobs') => {
    const path = join(data, parent, name);
    return existsSync(path) ? readdirSync(path).sort() : undefined;
  };
  return { data, open, command, leave, files };
}
const age = (path: string, days: number) => {
  const time = new Date(Date.now() - days * DAY);
  utimesSync(path, time, time);
};
const of =
  (...ids: string[]) =>
  (conversation: string | undefined) =>
    !!conversation && ids.includes(conversation);

test('the output of a deleted conversation goes from every run it was in, with what it left in scratch', async (t) => {
  const f = setup(t);
  const now = Date.now();
  const alone = f.leave(gonePid, now - 1000, ['deleted', 'deleted']);
  const shared = f.leave(gonePid, now - 2000, ['deleted', 'kept', 'deleted']);
  const other = f.leave(gonePid, now - 3000, ['kept']);
  // Another Circle has this run: it is left to it
  const living = f.leave(process.ppid, now - 4000, ['deleted']);
  const jobs = f.open();
  const echo = f.command("console.log('printed')");
  await jobs.execute(echo, { sessionId: 'deleted' }, signal);
  await jobs.execute(echo, { sessionId: 'kept' }, signal);
  // By a subagent, in the background: it runs for the conversation
  const job = await jobs.startShell(echo, {
    sessionId: 'deleted',
    origin: { executionSessionId: 'its subagent' },
  });
  await jobs.wait([job.id], 5, signal);
  jobs.takeNotices('deleted');
  await discardOutput(f.data, of('deleted'));
  assert.equal(f.files(alone), undefined);
  assert.equal(f.files(alone, 'scratch'), undefined);
  assert.deepEqual(f.files(shared), ['owners', 'run-2.log']);
  assert.deepEqual(f.files(shared, 'scratch'), ['written']);
  assert.deepEqual(f.files(other), ['owners', 'run-1.log']);
  assert.deepEqual(f.files(living), ['owners', 'run-1.log']);
  assert.deepEqual(f.files(jobs.runName), ['owners', 'run-2.log']);
  // The run goes on: its folder stays, also with nothing in it
  await discardOutput(f.data, of('kept'));
  assert.deepEqual(f.files(jobs.runName), ['owners']);
  assert.equal(
    (await jobs.execute(echo, { sessionId: 'x' }, signal)).exit_code,
    0,
  );
  assert.deepEqual(f.files(jobs.runName), ['owners', 'run-4.log']);
});

test('output is kept for its time from the end of its command on, however quiet that was, and while it is needed', async (t) => {
  const f = setup(t);
  const jobs = f.open();
  const before = Date.now() - 7 * DAY;
  const sweep = () => discardOutput(f.data, (_, ended) => ended < before);
  const quiet = await jobs.startShell(
    f.command(
      "console.log('listening'); process.stdin.resume(); setInterval(() => {}, 1000)",
    ),
    { sessionId: 'one' },
  );
  while (!statSync(quiet.outputPath).size)
    await new Promise((resolve) => setTimeout(resolve, 10));
  age(quiet.outputPath, 8);
  await sweep();
  assert.ok(existsSync(quiet.outputPath), 'its command runs');
  await jobs.stop(quiet.id, 'user');
  jobs.takeNotices('one');
  await sweep();
  assert.ok(existsSync(quiet.outputPath), 'its command ended just now');
  age(quiet.outputPath, 8);
  await sweep();
  assert.equal(existsSync(quiet.outputPath), false);

  const untold = await jobs.startShell(f.command("console.log('printed')"), {
    sessionId: 'one',
  });
  await jobs.wait([untold.id], 5, signal);
  age(untold.outputPath, 8);
  await sweep();
  assert.match(jobs.takeNotices('one')[0]!.content, /printed/);
  await sweep();
  assert.equal(existsSync(untold.outputPath), false);
});

test('a run that closed in a process that lives on keeps its output for the same time, and is then gone whole', async (t) => {
  const f = setup(t);
  const jobs = new JobRegistry(new Sandbox(join(f.data, '..'), f.data));
  await jobs.execute(
    f.command("console.log('printed')"),
    { sessionId: 'one' },
    signal,
  );
  mkdirSync(jobs.scratchFolder, { recursive: true });
  await jobs.close();
  const began = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: began + 2 * DAY });
  // Another conversation of the project opens two days later, in the same process
  f.open();
  assert.deepEqual(endedRuns(f.data), []);
  const before = () => Date.now() - 7 * DAY;
  await discardOutput(f.data, (_, ended) => ended < before());
  assert.deepEqual(f.files(jobs.runName), ['owners', 'run-1.log']);
  t.mock.timers.setTime(began + 7 * DAY + 60_000);
  await discardOutput(f.data, (_, ended) => ended < before());
  assert.equal(f.files(jobs.runName), undefined);
  assert.equal(existsSync(jobs.scratchFolder), false);
});

test("what a closed run's commands left in scratch goes with its conversation, also when their output went before", async (t) => {
  const f = setup(t);
  const jobs = f.open();
  await jobs.execute(
    f.command("console.log('printed')"),
    { sessionId: 'deleted' },
    signal,
  );
  mkdirSync(jobs.scratchFolder, { recursive: true });
  age(join(jobs.folder, 'run-1.log'), 8);
  await discardOutput(f.data, (_, ended) => ended < Date.now() - 7 * DAY);
  assert.deepEqual(f.files(jobs.runName), ['owners']);
  assert.ok(existsSync(jobs.scratchFolder), 'the run goes on');
  await jobs.close();
  await discardOutput(f.data, of('another'));
  assert.ok(existsSync(jobs.scratchFolder));
  await discardOutput(f.data, of('deleted'));
  assert.equal(f.files(jobs.runName), undefined);
  assert.equal(existsSync(jobs.scratchFolder), false);
});

test('only a run whose process is gone has ended', unix, (t) => {
  const f = setup(t);
  const began = Date.now() - 2 * DAY;
  const gone = f.leave(gonePid, began, []);
  f.leave(process.ppid, began, []);
  // A process of another user may not be signalled, and lives
  f.leave(1, began, []);
  assert.deepEqual(endedRuns(f.data), [
    join(f.data, 'background_jobs', gone),
    join(f.data, 'scratch', gone),
  ]);
});

test('a deleted conversation leaves nothing in a run from before the computer was started, whichever program has the id of its process now', async (t) => {
  const f = setup(t);
  startedDaysAgo(t, 1.5);
  const before = f.leave(process.ppid, Date.now() - 1.6 * DAY, ['deleted']);
  const since = f.leave(process.ppid, Date.now() - 1.4 * DAY, ['deleted']);
  // A virtual machine that was paused looks like this while its Circle runs on: by its age
  // alone nothing goes from such a run
  assert.deepEqual(endedRuns(f.data), []);
  await discardOutput(f.data, () => true);
  assert.deepEqual(f.files(before), ['owners', 'run-1.log']);
  await discardOutputOf(['deleted'], join(f.data, '..'));
  assert.equal(f.files(before), undefined);
  assert.equal(f.files(before, 'scratch'), undefined);
  assert.deepEqual(f.files(since), ['owners', 'run-1.log']);
});

test('a run goes on when its folder was removed', async (t) => {
  const f = setup(t);
  const jobs = f.open();
  rmSync(jobs.folder, { recursive: true });
  const { output } = await jobs.execute(
    f.command("console.log('printed')"),
    { sessionId: 'one' },
    signal,
  );
  assert.match(output, /printed/);
  assert.deepEqual(f.files(jobs.runName), ['owners', 'run-1.log']);
});

test(
  'the output of a command that runs is kept also when the data folder is reached through a link',
  unix,
  async (t) => {
    const f = setup(t);
    const jobs = f.open();
    const quiet = await jobs.startShell(
      f.command('process.stdin.resume(); setInterval(() => {}, 1000)'),
      { sessionId: 'one' },
    );
    const link = join(f.data, '..', 'link');
    symlinkSync(f.data, link);
    await discardOutput(link, () => true);
    assert.ok(existsSync(quiet.outputPath));
  },
);

test('output that cannot be removed keeps no other back', unix, async (t) => {
  const f = setup(t);
  const run = f.leave(gonePid, Date.now(), ['deleted', 'deleted', 'deleted']);
  const stuck = join(f.data, 'background_jobs', run, 'run-1.log');
  rmSync(stuck);
  mkdirSync(stuck);
  writeFileSync(join(stuck, 'held'), '');
  chmodSync(stuck, 0o500);
  cleanup(t, () => {
    if (existsSync(stuck)) chmodSync(stuck, 0o700);
  });
  const failures: unknown[] = [];
  const failed = (error: unknown) => failures.push(error);
  await discardOutput(f.data, of('deleted'), failed);
  assert.deepEqual(f.files(run), ['owners', 'run-1.log']);
  assert.deepEqual(f.files(run, 'scratch'), ['written']);
  assert.equal(failures.length, 1);
  chmodSync(stuck, 0o700);
  await discardOutput(f.data, of('deleted'), failed);
  assert.equal(f.files(run), undefined);
  assert.equal(failures.length, 1);
});

test(
  'a run that cannot be removed keeps neither the project from opening nor the others from going',
  unix,
  async (t) => {
    const f = setup(t);
    const stuck = f.leave(gonePid, 1000, ['deleted']);
    const other = f.leave(gonePid, 2000, ['deleted']);
    const folder = join(f.data, 'background_jobs', stuck);
    chmodSync(folder, 0o500);
    cleanup(t, () => chmodSync(folder, 0o700));
    const failures: unknown[] = [];
    await discardOutput(f.data, of('deleted'), (error) => failures.push(error));
    assert.equal(failures.length, 1);
    assert.equal(f.files(other), undefined);
    const again = f.leave(gonePid, 3000, []);
    f.open();
    assert.equal(f.files(again), undefined);
    assert.deepEqual(f.files(stuck), ['owners', 'run-1.log']);
  },
);

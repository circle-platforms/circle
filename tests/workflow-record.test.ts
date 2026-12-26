import assert from 'node:assert/strict';
import fs, { cpSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareWorkflowScript } from '../src/workflow_script.js';
import {
  readJournal,
  readRunRecord,
  WorkflowRun,
  type AgentRunner,
  type WorkflowRunOptions,
} from '../src/workflows.js';
import { cleanup, gate, scratch, until } from './helpers.js';

// What a run keeps in its folder while it goes on: its journal, line by line, and its record, run.json

type Test = Parameters<typeof scratch>[0];
/** A run of a script whose agents `runner` answers, started in a folder of its own. */
function start(
  t: Test,
  body: string,
  runner: AgentRunner,
  options: Partial<WorkflowRunOptions> = {},
) {
  const folder = scratch(t, 'circle-workflow-run-');
  const stop = new AbortController();
  const run = new WorkflowRun({
    id: 'w0000000a',
    sessionId: 'session',
    prepared: prepareWorkflowScript(
      `export const meta = { name: 'kept', description: 'A run under test' }\n${body}`,
      'kept.js',
    ),
    folder,
    script: 'kept.js',
    scriptFile: join(folder, 'script.js'),
    runner,
    ...options,
  });
  // A test that fails half way leaves no agent and no script at work
  cleanup(t, () => stop.abort());
  return { run, folder, stop, ended: run.run(stop.signal) };
}
/** Puts these in the place of the file calls a run's record is written with, until the test ends. */
function disk(
  t: Test,
  calls: Partial<Pick<typeof fs.promises, 'writeFile' | 'rename'>>,
): Pick<typeof fs.promises, 'writeFile' | 'rename'> {
  const { writeFile, rename } = fs.promises;
  Object.assign(fs.promises, calls);
  syncBuiltinESMExports();
  t.after(() => {
    Object.assign(fs.promises, { writeFile, rename });
    syncBuiltinESMExports();
  });
  return { writeFile, rename };
}
/** An agent that works until it is stopped. */
const hang: AgentRunner = (_request, hooks) =>
  new Promise((_, reject) => {
    hooks.signal.addEventListener('abort', () => reject(hooks.signal.reason), {
      once: true,
    });
  });

test('every line of the journal has the time it was written, and a relaunch hands back the same results from a journal without times', async (t) => {
  const asked: string[] = [];
  const runner: AgentRunner = async (request) => {
    asked.push(request.prompt);
    return `${request.prompt} done`;
  };
  const script = `return [await agent('one'), await agent('two')]`;
  const before = Date.now();
  const first = start(t, script, runner);
  const result = await first.ended;
  const lines = readFileSync(join(first.folder, 'journal.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    lines.map((line) => `${line.t} ${line.i}`),
    ['start 0', 'end 0', 'start 1', 'end 1'],
  );
  let last = before;
  for (const { ts } of lines) {
    assert.equal(new Date(ts).toISOString(), ts, 'ISO, in UTC');
    assert.ok(Date.parse(ts) >= last && Date.parse(ts) <= Date.now(), ts);
    last = Date.parse(ts);
  }
  // An earlier version wrote the same lines without a time
  const untimed = join(first.folder, 'untimed.jsonl');
  writeFileSync(
    untimed,
    lines.map(({ ts: _ts, ...line }) => JSON.stringify(line) + '\n').join(''),
  );
  assert.doesNotMatch(readFileSync(untimed, 'utf8'), /"ts"/);
  for (const journal of [join(first.folder, 'journal.jsonl'), untimed]) {
    const again = start(t, script, runner, {
      previous: {
        id: first.run.view.id,
        events: readJournal(journal),
        agents: first.run.view.agents,
      },
    });
    assert.equal(await again.ended, result);
    assert.deepEqual(
      again.run.view.agents.map((agent) => agent.state),
      ['cached', 'cached'],
      journal,
    );
  }
  assert.deepEqual(asked, ['one', 'two'], 'no agent was asked again');
});

test('run.json is written anew whenever an agent has ended, so what a killed Circle leaves says what had ended, how and when, and that the run had not', async (t) => {
  const runner: AgentRunner = (request, hooks) => {
    hooks.session(`session of ${request.prompt}`);
    if (request.prompt === 'fails')
      return Promise.reject(new Error('the endpoint failed'));
    return request.prompt === 'ends'
      ? Promise.resolve('what it found')
      : hang(request, hooks);
  };
  const script = `phase('Work')
return await parallel([
  () => agent('ends'),
  () => agent('goes on'),
  async () => { await agent('fails'); return agent('goes on too') },
])`;
  const places = { maxConcurrent: 4 };
  const { run, folder, stop, ended } = start(t, script, runner, places);
  const before = run.view.started;
  await until(
    () =>
      readRunRecord(folder)?.agents.filter((agent) => agent.ended).length === 2,
    { label: () => readFileSync(join(folder, 'run.json'), 'utf8') },
  );
  // What a Circle killed now leaves in the folder
  const left = scratch(t);
  cpSync(folder, left, { recursive: true });
  const record = readRunRecord(left)!;
  assert.equal(record.status, 'running');
  assert.equal('ended' in record, false, 'no end, as it has not ended');
  assert.deepEqual(
    record.agents.slice(0, 3).map((agent) => [agent.label, agent.state]),
    [
      ['ends', 'done'],
      ['goes on', 'running'],
      ['fails', 'failed'],
    ],
  );
  const [done, going, failed] = record.agents;
  assert.equal(done!.result, 'what it found');
  assert.equal(failed!.error, 'the endpoint failed');
  for (const agent of [done!, failed!])
    assert.ok(
      agent.started! >= before &&
        agent.ended! >= agent.started! &&
        agent.ended! <= Date.now(),
      JSON.stringify(agent),
    );
  assert.ok(going!.started);
  assert.equal(going!.ended, undefined);

  // The end is written over it
  await until(() => run.view.agents[3]?.state === 'running');
  stop.abort();
  await assert.rejects(ended, /stopped/);
  const last = readRunRecord(folder)!;
  assert.equal(last.status, 'stopped');
  assert.ok(last.ended! >= last.started);
  assert.deepEqual(
    last.agents.map((agent) => agent.state),
    ['done', 'stopped', 'failed', 'stopped'],
  );
  assert.deepEqual(readdirSync(folder).sort(), ['journal.jsonl', 'run.json']);

  // Relaunched from what was left: a saved result that is handed back is in the new record as well, with the
  // conversation the earlier record knows
  const again = start(t, script, runner, {
    ...places,
    previous: {
      id: record.id,
      events: readJournal(join(left, 'journal.jsonl')),
      agents: record.agents,
    },
  });
  await until(() =>
    Boolean(
      readRunRecord(again.folder)?.agents.some(
        (agent) => agent.state === 'cached',
      ),
    ),
  );
  assert.deepEqual(
    readRunRecord(again.folder)!
      .agents.filter((agent) => agent.state === 'cached')
      .map((agent) => [agent.label, agent.session, agent.result]),
    [['ends', 'session of ends', 'what it found']],
  );
  again.stop.abort();
  await assert.rejects(again.ended, /stopped/);
});

test('agents that end while run.json is being written share the next write and do not wait for it, and a reader finds the file whole', async (t) => {
  const steps: string[] = [];
  let slow: ReturnType<typeof gate> | undefined;
  const real = disk(t, {
    // A slow disk: half of the text is there, and the rest comes once `slow` opens
    writeFile: (async (path: string, text: string) => {
      steps.push('write');
      if (slow) {
        await real.writeFile(path, text.slice(0, text.length / 2));
        await slow.promise;
      }
      await real.writeFile(path, text);
    }) as typeof fs.promises.writeFile,
    rename: async (from, to) => {
      await real.rename(from, to);
      steps.push('in place');
    },
  });
  const COUNT = 300;
  const [first, all, last] = [gate(), gate(), gate()];
  const { run, folder, ended } = start(
    t,
    `const early = agent('early'), late = agent('late')
const rest = await parallel(Array.from({ length: ${COUNT} }, (_, i) => () => agent('job ' + i)))
return [await early, rest.filter(Boolean).length, await late]`,
    async (request) => {
      const waits = { early: first, late: last }[request.prompt] ?? all;
      await waits.promise;
      return `${request.prompt} done`;
    },
    { maxConcurrent: COUNT + 2 },
  );
  const states = (agents = run.view.agents) =>
    agents.filter((agent) => agent.state === 'done').length;
  await until(() => run.view.agents.length === COUNT + 2 && steps.length === 2);
  assert.deepEqual(steps, ['write', 'in place'], 'the start of the run');

  slow = gate();
  first.resolve();
  await until(() => steps.length === 3);
  // Half of the new text is on the disk: whoever reads now has the text before it, whole
  assert.equal(states(readRunRecord(folder)!.agents), 0);
  all.resolve();
  await until(() => states() === COUNT + 1);
  assert.equal(steps.length, 3, 'nothing was written beside the slow write');
  slow.resolve();
  await until(() => steps.length === 6);
  assert.equal(states(readRunRecord(folder)!.agents), COUNT + 1);

  // The run ends while the write for its last agent is under way: the end is written after it, and last
  slow = gate();
  last.resolve();
  await until(() => run.view.status === 'done');
  assert.equal(readRunRecord(folder)!.status, 'running');
  slow.resolve();
  assert.deepEqual(JSON.parse(await ended), ['early done', COUNT, 'late done']);
  const record = readRunRecord(folder)!;
  assert.equal(record.status, 'done');
  assert.equal(record.ended, run.view.ended);
  assert.equal(states(record.agents), COUNT + 2);
  // The start, the first agent, the 300 that ended together, the last agent, and the end
  assert.deepEqual(
    steps,
    Array.from({ length: 5 }, () => ['write', 'in place']).flat(),
  );
});

test("a command's end is in run.json with the end of the next agent, not by a write of its own", async (t) => {
  let writes = 0;
  const real = disk(t, {
    rename: async (from, to) => {
      await real.rename(from, to);
      writes++;
    },
  });
  const [command, agent] = [gate(), gate()];
  const { run, folder, ended } = start(
    t,
    `await execute('prepare')
return await agent('one')`,
    async () => {
      await agent.promise;
      return 'one done';
    },
    {
      commandRunner: async () => {
        await command.promise;
        return { code: 0, output: 'ready' };
      },
    },
  );
  await until(() => writes === 1);
  command.resolve();
  await until(() => run.view.agents[1]?.state === 'running');
  assert.equal(run.view.agents[0]!.state, 'done');
  assert.equal(writes, 1, 'only the start of the run is written');
  agent.resolve();
  assert.equal(await ended, 'one done');
  assert.equal(writes, 3, 'the end of the agent and the end of the run');
  assert.deepEqual(
    readRunRecord(folder)!.agents.map((entry) => [entry.command, entry.state]),
    [
      [true, 'done'],
      [undefined, 'done'],
    ],
  );
});

test('the end of a run is in run.json although Windows refuses to replace the file while another program reads it', async (t) => {
  let refused = 0;
  const real = disk(t, {
    rename: async (from, to) => {
      // Three refusals for every write, as long as the reader has the file open
      if (refused++ % 4 < 3)
        throw Object.assign(new Error('operation not permitted'), {
          code: 'EPERM',
        });
      await real.rename(from, to);
    },
  });
  const { folder, ended } = start(
    t,
    `return await agent('one')`,
    async () => 'one done',
  );
  assert.equal(await ended, 'one done');
  assert.equal(readRunRecord(folder)?.status, 'done');
  assert.deepEqual(
    readRunRecord(folder)!.agents.map((agent) => agent.state),
    ['done'],
  );
});

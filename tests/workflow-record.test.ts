import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareWorkflowScript } from '../src/workflow_script.js';
import {
  readJournal,
  WorkflowRun,
  type AgentRunner,
  type WorkflowRunOptions,
} from '../src/workflows.js';
import { scratch } from './helpers.js';

// What a run keeps in its folder while it goes on: its journal, line by line, and its record, run.json

/** A run of a script whose agents `runner` answers, started in a folder of its own. */
function start(
  t: Parameters<typeof scratch>[0],
  body: string,
  runner: AgentRunner,
  options: Partial<WorkflowRunOptions> = {},
) {
  const folder = scratch(t, 'circle-workflow-run-');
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
  return { run, folder, ended: run.run(new AbortController().signal) };
}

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

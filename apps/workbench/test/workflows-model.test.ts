import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  WorkflowAgentRow,
  WorkflowRunRecord,
} from '../src/model/types.ts';
import {
  jobRun,
  phaseAgents,
  sendPlace,
  workflowAgentDot,
} from '../src/model/workflows.ts';

const agent = (
  index: number,
  label: string,
  state: WorkflowAgentRow['state'],
  extra: Partial<WorkflowAgentRow> = {},
): WorkflowAgentRow => ({
  index,
  label,
  phase: 'Write',
  state,
  attempt: 1,
  tokens: 1000,
  ...extra,
});
const run: WorkflowRunRecord = {
  id: 'w0000000a',
  sessionId: 's1',
  jobId: 's1:j1',
  name: 'compile',
  status: 'running',
  phase: 'Write',
  done: 2,
  total: 6,
  phases: [
    { title: 'Find', total: 2, running: 0, waiting: 0, done: 1, failed: 0 },
    { title: 'Write', total: 4, running: 2, waiting: 1, done: 1, failed: 1 },
  ],
  agents: [
    agent(0, 'find 1', 'done', { phase: 'Find', endedAt: 100 }),
    agent(1, 'write 1', 'done', { endedAt: 200 }),
    agent(2, 'write 2', 'failed', { endedAt: 300, error: '429 slow down' }),
    agent(3, 'write 2', 'running'),
    agent(4, 'write 3', 'running'),
    agent(5, 'write 4', 'queued'),
    agent(6, 'write 5', 'done', { endedAt: 400 }),
    agent(7, 'write 6', 'stopped', { endedAt: 250 }),
  ],
};

test("a job's run is the workflow run with that job, and only a workflow's job has one", () => {
  assert.equal(jobRun({ id: 's1:j1', workflow: 'w0000000a' }, [run]), run);
  assert.equal(jobRun({ id: 's1:j1' }, [run]), undefined);
  assert.equal(
    jobRun({ id: 's1:j2', workflow: 'w0000000a' }, [run]),
    undefined,
  );
  assert.equal(
    jobRun({ id: 's1:j1', workflow: 'w0000000a' }, undefined),
    undefined,
  );
});

test('a phase lists its agents running first, then failed, waiting, stopped and done, the latest ended first', () => {
  assert.deepEqual(
    phaseAgents(run, 'Write').map((one) => one.index),
    [3, 4, 2, 5, 7, 6, 1],
  );
  assert.deepEqual(
    phaseAgents(run, 'Find').map((one) => one.index),
    [0],
  );
  assert.deepEqual(phaseAgents(run, 'Audit'), []);
});

test('an agent started again under the same label says which send it is', () => {
  assert.equal(sendPlace(run, run.agents[2]!), 1);
  assert.equal(sendPlace(run, run.agents[3]!), 2);
  assert.equal(sendPlace(run, run.agents[1]!), undefined);
});

test("an agent's dot says its state, as a subagent's does", () => {
  assert.deepEqual(
    (['running', 'failed', 'done', 'cached', 'queued', 'stopped'] as const).map(
      (state) => workflowAgentDot({ state }),
    ),
    ['run', 'fail', 'done', 'done', 'idle', 'idle'],
  );
});

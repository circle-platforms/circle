import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  AgentRecord,
  AgentWorkflow,
  Job,
  WorkflowAgentRow,
  WorkflowRunRecord,
} from '../src/model/types.ts';
import {
  agentGroups,
  besideRun,
  jobRun,
  phaseAgents,
  runJobOf,
  workflowAgentDot,
  workflowAgentName,
  workflowPlace,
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
    {
      title: 'Find',
      total: 2,
      running: 0,
      waiting: 0,
      done: 1,
      failed: 0,
      stopped: 0,
    },
    {
      title: 'Write',
      total: 7,
      running: 2,
      waiting: 1,
      done: 2,
      failed: 1,
      stopped: 1,
    },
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

test("an agent's dot says its state, as a subagent's does", () => {
  assert.deepEqual(
    (['running', 'failed', 'done', 'cached', 'queued', 'stopped'] as const).map(
      (state) => workflowAgentDot({ state }),
    ),
    ['run', 'fail', 'done', 'done', 'idle', 'idle'],
  );
});

test('an agent goes by its label, with which send and which retry of it this is', () => {
  assert.equal(
    workflowAgentName({ label: 'write 1', attempt: 1 }, true),
    'write 1',
  );
  assert.equal(
    workflowAgentName({ label: 'write 2', place: 2, attempt: 1 }, false),
    'write 2 #2',
  );
  assert.equal(
    workflowAgentName({ label: 'write 2', place: 1, attempt: 3 }, true),
    'write 2 #1 (retry 2)',
  );
  // 正在 says that it is being done, so it is there only while it is
  const doing = { label: '正在审核 06 号', place: 2, attempt: 2 };
  assert.equal(workflowAgentName(doing, true), '正在审核 06 号 #2 (retry 1)');
  assert.equal(workflowAgentName(doing, false), '审核 06 号 #2 (retry 1)');
  assert.equal(
    workflowPlace({ name: 'compile', phase: 'Write' }),
    'compile › Write',
  );
  // An agent started before the script named a phase has none
  assert.equal(workflowPlace({ name: 'compile', phase: '' }), 'compile');
});

const record = (
  id: string,
  of?: Partial<AgentWorkflow>,
  sessionId = 's1',
): AgentRecord => ({
  id,
  sessionId,
  name: 'workflow: do it',
  description: 'workflow: do it',
  status: 'running',
  model: 'm',
  tokens: 0,
  messages: [],
  ...(of
    ? {
        workflow: {
          run: run.id,
          name: 'compile',
          phase: 'Write',
          label: id,
          index: 0,
          attempt: 1,
          ...of,
        },
      }
    : {}),
});
const job = (id: string, extra: Partial<Job> = {}): Job => ({
  id,
  sessionId: 's1',
  title: 'workflow compile',
  kind: 'command',
  state: 'running',
  elapsed: '4m 10s',
  output: '',
  outputPath: '',
  stopRequested: false,
  workflow: run.id,
  ...extra,
});

test("a workflow's agent belongs to the job of its run while the conversation has it", () => {
  const writer = record('writer', {});
  assert.equal(runJobOf(writer, [job('s1:j1')], [run])?.id, 's1:j1');
  // No workflow started it
  assert.equal(runJobOf(record('plain'), [job('s1:j1')], [run]), undefined);
  // Its run has no job any more, or is not known: the subagents list has it then
  assert.equal(runJobOf(writer, [], [run]), undefined);
  assert.equal(runJobOf(writer, [job('s1:j1')], undefined), undefined);
  assert.equal(
    runJobOf(record('old', { run: 'w0000000f' }), [job('s1:j1')], [run]),
    undefined,
  );
  // Another conversation's run is not its own
  assert.equal(
    runJobOf(record('writer', {}, 's2'), [job('s1:j1')], [run]),
    undefined,
  );
});

test('an agent is open beside its run only while the conversation has both', () => {
  const opened = { job: 's1:j1', agent: 'a3' };
  const listed: WorkflowRunRecord = {
    ...run,
    agents: run.agents.map((one) => ({ ...one, agentId: `a${one.index}` })),
  };
  const all = {
    agents: [record('a3', { index: 3 }), record('first try', { index: 3 })],
    jobs: [job('s1:j1')],
    workflows: [listed],
  };
  const beside = besideRun(opened, 's1', all);
  assert.equal(beside?.job.id, 's1:j1');
  assert.equal(beside?.agent.id, 'a3');
  assert.equal(beside?.row?.index, 3);
  // What an agent did before it was started again has no row, and still opens
  const earlier = besideRun({ ...opened, agent: 'first try' }, 's1', all);
  assert.equal(earlier?.agent.id, 'first try');
  assert.equal(earlier?.row, undefined);
  for (const [why, missing] of [
    ['nothing is open', besideRun(null, 's1', all)],
    ['another conversation is shown', besideRun(opened, 's2', all)],
    ['the job is gone', besideRun(opened, 's1', { ...all, jobs: [] })],
    ['the run is gone', besideRun(opened, 's1', { ...all, workflows: [] })],
    ['the agent is gone', besideRun(opened, 's1', { ...all, agents: [] })],
  ] as const)
    assert.equal(missing, undefined, why);
});

test("the subagents list keeps each run's agents together by phase, after those no workflow started", () => {
  const agents = [
    record('kept', { run: 'w0000000f', name: 'older', phase: 'Read' }),
    record('writer 2', { index: 2, attempt: 2 }),
    record('writer 2, first', { index: 2 }),
    record('plain'),
    record('stray', { phase: 'Extra', index: 3 }),
    record('finder', { phase: 'Find' }),
    record('writer 1', { index: 1 }),
  ];
  assert.deepEqual(
    agentGroups(agents).map((group) => [
      group.place,
      ...group.agents.map((one) => one.id),
    ]),
    [
      ['', 'plain'],
      ['older › Read', 'kept'],
      // Phases in the order the run came to them, and agents as it started them, whichever was heard from last
      ['compile › Find', 'finder'],
      ['compile › Write', 'writer 1', 'writer 2, first', 'writer 2'],
      ['compile › Extra', 'stray'],
    ],
  );
  assert.deepEqual(agentGroups([]), []);
});

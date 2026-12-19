import type { Job, WorkflowAgentRow, WorkflowRunRecord } from './types';

/** The run a job is, when the job is a workflow's. */
export function jobRun(
  job: Pick<Job, 'id' | 'workflow'>,
  runs: readonly WorkflowRunRecord[] | undefined,
): WorkflowRunRecord | undefined {
  return job.workflow
    ? runs?.find((run) => run.jobId === job.id && run.id === job.workflow)
    : undefined;
}

const ORDER: Record<WorkflowAgentRow['state'], number> = {
  running: 0,
  failed: 1,
  queued: 2,
  stopped: 3,
  done: 4,
  cached: 4,
};
/**
 * A phase's agents as its list holds them: those running first, then failed, waiting,
 * stopped and done. Those still to end are in the order they started; the ended, the
 * latest first.
 */
export function phaseAgents(
  run: WorkflowRunRecord,
  phase: string,
): WorkflowAgentRow[] {
  return run.agents
    .filter((agent) => agent.phase === phase)
    .sort(
      (one, other) =>
        ORDER[one.state] - ORDER[other.state] ||
        (one.state === 'running' || one.state === 'queued'
          ? one.index - other.index
          : (other.endedAt ?? 0) - (one.endedAt ?? 0) ||
            other.index - one.index),
    );
}

/**
 * Which send of its label an agent is, from 1, when its phase started more than one agent
 * under that label: the flow sent the same work again.
 */
export function sendPlace(
  run: WorkflowRunRecord,
  agent: WorkflowAgentRow,
): number | undefined {
  const same = run.agents.filter(
    (other) => other.phase === agent.phase && other.label === agent.label,
  );
  return same.length > 1
    ? same.findIndex((other) => other.index === agent.index) + 1
    : undefined;
}

/** The state's dot on an agent's row: as a subagent's row has it. */
export function workflowAgentDot(
  agent: Pick<WorkflowAgentRow, 'state'>,
): 'run' | 'fail' | 'done' | 'idle' {
  return agent.state === 'running'
    ? 'run'
    : agent.state === 'failed'
      ? 'fail'
      : agent.state === 'done' || agent.state === 'cached'
        ? 'done'
        : 'idle';
}

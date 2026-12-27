import { stepName } from '../../../../src/workflow_step';
import { t } from '../i18n/index.ts';
import type {
  AgentRecord,
  AgentWorkflow,
  Job,
  WorkflowAgentRow,
  WorkflowRunRecord,
} from './types';

/** The run a job is, when the job is a workflow's. */
export function jobRun(
  job: Pick<Job, 'id' | 'workflow'>,
  runs: readonly WorkflowRunRecord[] | undefined,
): WorkflowRunRecord | undefined {
  return job.workflow
    ? runs?.find((run) => run.jobId === job.id && run.id === job.workflow)
    : undefined;
}

/**
 * The background job whose run lists an agent: its conversation opens beside that run. A subagent no workflow started has
 * none, nor has one whose run is not among the jobs any more, such as after the application was started again.
 */
export function runJobOf(
  agent: Pick<AgentRecord, 'sessionId' | 'workflow'>,
  jobs: readonly Job[],
  runs: readonly WorkflowRunRecord[] | undefined,
): Job | undefined {
  const of = agent.workflow;
  return of
    ? jobs.find(
        (job) =>
          job.sessionId === agent.sessionId && jobRun(job, runs)?.id === of.run,
      )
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

/** A workflow's agent that is open beside its run, in the background jobs mode: the run's job and the agent. */
export interface RunAgent {
  job: string;
  agent: string;
}
/** What stands beside a run's list. */
export interface BesideRun {
  job: Job;
  run: WorkflowRunRecord;
  agent: AgentRecord;
  /** Its row there. What an agent did before it was started again is no row of the run any more. */
  row?: WorkflowAgentRow;
}
/** The agent that is open beside its run, while the conversation still has both; without the run there is no list. */
export function besideRun(
  opened: RunAgent | null | undefined,
  sessionId: string,
  {
    agents,
    jobs,
    workflows,
  }: {
    agents: readonly AgentRecord[];
    jobs: readonly Job[];
    workflows?: readonly WorkflowRunRecord[];
  },
): BesideRun | undefined {
  if (!opened) return undefined;
  const job = jobs.find(
    (one) => one.id === opened.job && one.sessionId === sessionId,
  );
  const run = job && jobRun(job, workflows);
  const agent =
    run &&
    agents.find(
      (one) => one.id === opened.agent && one.sessionId === sessionId,
    );
  if (!agent) return undefined;
  const row = run.agents.find((one) => one.agentId === agent.id);
  return { job: job!, run, agent, ...(row ? { row } : {}) };
}

/** An agent's name wherever it is listed: its label as it reads while the agent runs or once it does not, with which send of it and which retry it is, when there were more. */
export function workflowAgentName(
  agent: Pick<AgentWorkflow, 'label' | 'place' | 'attempt'>,
  running: boolean,
): string {
  const label = stepName(agent.label, running);
  const name = agent.place ? `${label} #${agent.place}` : label;
  return agent.attempt > 1
    ? t('{name} (retry {n})', { name, n: agent.attempt - 1 })
    : name;
}

/** Where an agent belongs, its run and the phase in it, written as a path is: `audit-routes › Audit`. */
export function workflowPlace(
  agent: Pick<AgentWorkflow, 'name' | 'phase'>,
): string {
  return [agent.name, agent.phase].filter(Boolean).join(' › ');
}

/** Rows of the subagents list that belong together. */
export interface AgentGroup {
  key: string;
  /** The run and phase they are of; empty for the subagents no workflow started. */
  place: string;
  agents: AgentRecord[];
}
/**
 * The rows of the subagents list by where they belong: those no workflow started, then those of each run by its phases.
 * A run with a job lists its agents itself, so a run here has no record to go by: its phases are in the order it came to
 * them, and a phase's agents in the order it started them.
 */
export function agentGroups(agents: readonly AgentRecord[]): AgentGroup[] {
  const runs = new Map<string, AgentRecord[]>([['', []]]);
  for (const agent of agents) {
    const run = agent.workflow?.run ?? '';
    const of = runs.get(run);
    if (of) of.push(agent);
    else runs.set(run, [agent]);
  }
  const groups = new Map<string, AgentGroup>();
  for (const [run, of] of runs)
    for (const agent of of.sort(
      (one, other) =>
        (one.workflow?.index ?? 0) - (other.workflow?.index ?? 0) ||
        (one.workflow?.attempt ?? 0) - (other.workflow?.attempt ?? 0),
    )) {
      const { workflow } = agent;
      const key = workflow ? `${run}\n${workflow.phase}` : '';
      const group = groups.get(key);
      if (group) group.agents.push(agent);
      else
        groups.set(key, {
          key,
          place: workflow ? workflowPlace(workflow) : '',
          agents: [agent],
        });
    }
  return [...groups.values()];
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

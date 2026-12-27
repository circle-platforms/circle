import type { PullRequestOverview } from '../../../desktop/src/workspace/pulls-types';
import { planComplete } from '../../../../src/plan_state';
import { t } from '../i18n/index.ts';
import { agentState, isAgentActive } from './activity';
import { sidebarTasks, type SidebarTask } from './session-management';
import type { AgentRecord, Interaction, Session, Todo } from './types';
import { workflowAgentName, workflowPlace } from './workflows';

/**
 * A subagent's title is `<type>: <what Circle sent it to do>`, and its name and
 * description both hold that title; the two read apart. A task keeps its own name.
 * Most of a workflow's agents have the type `workflow`, which tells none of them apart,
 * so each goes by the name its script gave it, and `place` says the run and phase it
 * belongs to.
 */
export function agentLabel(
  agent: Pick<
    AgentRecord,
    'name' | 'description' | 'status' | 'task' | 'workflow'
  >,
): { name: string; detail: string; place?: string } {
  const tidy = (value: string) => value.replace(/\s+/g, ' ').trim();
  if (agent.task) return { name: agent.name, detail: '' };
  const match = /^([\w.-]+): (.+)$/s.exec(agent.name);
  if (agent.workflow)
    return {
      name: workflowAgentName(agent.workflow, isAgentActive(agent)),
      detail: tidy(match?.[2] ?? agent.name),
      place: workflowPlace(agent.workflow),
    };
  if (match) return { name: match[1]!, detail: tidy(match[2]!) };
  const detail =
    agent.description && agent.description !== agent.name
      ? tidy(agent.description)
      : '';
  return { name: agent.name, detail };
}

/** How many of a plan's steps the card shows before "show N more". */
export const PLAN_STEPS_SHOWN = 5;

export interface OverviewProgress {
  /**
   * The plan while a step of it is under way or still to do; a finished plan is not.
   * `steps` is every step in order; `shown` is the run of them the card shows folded:
   * up to PLAN_STEPS_SHOWN around the current step.
   */
  plan: {
    done: number;
    total: number;
    current: Todo;
    steps: Todo[];
    shown: { start: number; end: number };
  } | null;
  /** Subagents that are working or waiting for the person; finished ones are not "in progress". */
  agents: AgentRecord[];
  /** Tasks that are queued, working, waiting, or need the person's review. */
  tasks: SidebarTask[];
}

const TASK_IN_PROGRESS = new Set([
  'queued',
  'preparing',
  'running',
  'waiting',
  'cancelling',
  'needs_review',
]);

/**
 * The steps a folded plan shows: up to PLAN_STEPS_SHOWN, with the current one two steps
 * from the top where there are steps before it, so what was just done and what comes
 * next stay in sight.
 */
export function shownSteps(
  total: number,
  current: number,
): { start: number; end: number } {
  if (total <= PLAN_STEPS_SHOWN) return { start: 0, end: total };
  const start = Math.min(Math.max(0, current - 2), total - PLAN_STEPS_SHOWN);
  return { start, end: start + PLAN_STEPS_SHOWN };
}

/** What the "in progress" card lists for one conversation. */
export function overviewProgress(
  session: Pick<Session, 'id' | 'todos'>,
  sessions: readonly Session[],
  agents: readonly AgentRecord[],
): OverviewProgress {
  const todos = session.todos ?? [];
  // A plan whose every step is done has no step under way: it is not in progress, as
  // the terminal hides it too. Its steps stay in the session.
  const current = planComplete(todos)
    ? undefined
    : (todos.find((todo) => todo.status === 'running') ??
      todos.find((todo) => todo.status === 'pending'));
  const plan = current
    ? {
        done: todos.filter((todo) => todo.status === 'completed').length,
        total: todos.length,
        current,
        steps: todos,
        shown: shownSteps(todos.length, todos.indexOf(current)),
      }
    : null;
  return {
    plan,
    agents: agents.filter(
      (agent) =>
        agent.sessionId === session.id && !agent.task && isAgentActive(agent),
    ),
    tasks: (sidebarTasks(sessions, agents).get(session.id) ?? []).filter(
      (task) => TASK_IN_PROGRESS.has(agentState(task.agent)),
    ),
  };
}

/** The request an agent is waiting on, so its row can show what it asked to do. */
export function pendingFor(
  agentId: string,
  interactions: readonly Interaction[],
): Interaction | undefined {
  return interactions.find(
    (item) => item.status === 'pending' && item.origin?.agent === agentId,
  );
}

/** What a subagent waits for the person to do, as every list of them says it. */
export function waitingText(asked: Pick<Interaction, 'kind'>): string {
  return asked.kind === 'approval' || asked.kind === 'hooks'
    ? t('needs approval')
    : t('waiting for you');
}

/** Who sent a request, for its card: a workflow's agent by its run, phase and name, any other subagent as it is called. */
export function requestOrigin(
  item: Pick<Interaction, 'origin'>,
  agents: readonly AgentRecord[],
): string | undefined {
  const from = item.origin?.agent;
  const agent = from ? agents.find((one) => one.id === from) : undefined;
  if (!agent?.workflow) return item.origin?.name;
  const label = agentLabel(agent);
  return [label.place, label.name].filter(Boolean).join(' · ');
}

export type ChangeLetter = 'M' | 'A' | 'D';

/** The files this conversation changed, for the outputs card and the files' marks. */
export function outputRows(
  changes: Session['changes'],
  root?: string,
): { path: string; name: string; folder: string; letter: ChangeLetter }[] {
  return (changes ?? []).map((change) => {
    const path = relativeTo(change.path, root);
    const parts = path.split(/[\\/]/);
    return {
      path,
      name: parts.at(-1) ?? path,
      folder: parts.slice(0, -1).join('/'),
      letter:
        change.kind === 'added' ? 'A' : change.kind === 'deleted' ? 'D' : 'M',
    };
  });
}

/**
 * A path as the workspace names it. Both slashes are read alike, and a Windows path is
 * compared without regard to case (its drive letter may be either), so a Windows path
 * under a Windows root still comes out relative. What is not inside the root comes back
 * with its own letters.
 */
export function relativeTo(path: string, root?: string): string {
  const target = path.replaceAll('\\', '/');
  if (!root) return target;
  const base = root.replaceAll('\\', '/').replace(/\/+$/, '') + '/';
  const windows = /^[a-z]:/i.test(target) || /^[a-z]:/i.test(base);
  const inside = windows
    ? target.toLowerCase().startsWith(base.toLowerCase())
    : target.startsWith(base);
  return inside ? target.slice(base.length) : target;
}

export type PullRequestAction = 'create' | 'update';

/**
 * The one button the changes card has. A branch without an open pull request offers
 * to create one when it has anything to put in it; a branch with one offers to bring
 * it up to date when something is not on GitHub yet. On the default branch the work is
 * what is not committed or not pushed, and the create-pr skill moves it to a branch of
 * its own first. A detached HEAD has no branch to offer.
 */
export function pullRequestAction(
  overview: PullRequestOverview | undefined,
): PullRequestAction | null {
  if (!overview || overview.access !== 'ready') return null;
  const { git, current } = overview;
  if (!git.branch) return null;
  if (git.branch === git.defaultBranch)
    return git.files > 0 || git.unpushed > 0 ? 'create' : null;
  if (current) return git.files > 0 || git.unpushed > 0 ? 'update' : null;
  return git.files > 0 || git.ahead > 0 ? 'create' : null;
}

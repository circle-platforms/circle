import { linkClass } from 'circle-design/components/link';
import { btnClass } from 'circle-design/components/button';
import { menuClass } from 'circle-design/components/dropdown-menu';
import {
  OVERVIEW_PARTS,
  overviewClass,
} from 'circle-design/components/overview-panel';
import { CTX_PARTS } from 'circle-design/components/context-meter';
import {
  CHANGES_PARTS,
  changesStateClass,
} from 'circle-design/components/file-changes';
import { METER_PARTS, meterClass } from 'circle-design/components/meter';
import { BASE } from 'circle-design/base';
import { DIFF_PARTS } from 'circle-design/components/diff';
import { DropdownMenu } from 'radix-ui';
import {
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  GitBranch,
  GitPullRequest,
  Laptop,
  MoreVertical,
  FileDiff,
  Users,
  Activity,
  type LucideIcon,
} from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useRuntime } from '../app/context';
import { useElapsed } from '../components/Elapsed';
import { FileIcon } from '../components/FileIcon';
import { ICON_BUTTON } from '../components/ui';
import { PendingOperations } from './PendingOperations';
import { GoalBody, GoalSummary, showsGoal, type GoalControls } from './Goal';
import { PlanUsageRows, PlanUsageSummary } from './PlanUsage';
import { useSources } from '../components/SourceNavigation';
import { copyText, desktopHost } from '../host';
import { locale, t, tn } from '../i18n';
import { agentActivityText, agentDot } from '../model/activity';
import { contextUsage } from '../model/context-usage';
import { useOwnerState } from '../model/owner-state';
import { usePlanUsage } from '../model/plan-usage';
import {
  agentLabel,
  outputRows,
  overviewProgress,
  pendingFor,
  pullRequestAction,
  type PullRequestAction,
  waitingText,
} from '../model/overview';
import { endedToolCalls, useGitChanges } from '../model/git-changes';
import { failedRunLog, usePullRequests } from '../model/pull-requests';
import { pricedPerCall } from '../../../../src/protocols';
import { currentSession } from '../model/state';
import type { Job, PanelId, SessionMemoryDocument, Todo } from '../model/types';
import { workspaceLabel } from '../model/workspace-label';
import { SAMPLE_PULL_REQUESTS } from '../preview/pull-requests';
import type { PullRequestSummary } from '../../../desktop/src/workspace/pulls-types';
import { jobDot, sessionJobs } from '../model/jobs';
import { jobRun } from '../model/workflows';

// The context bar's state: near its limit when the usage is high, past it when the context is full.
const METER_STATE = { '': undefined, high: 'near', full: 'over' } as const;
import '../styles/overview.css';

const OUTPUTS_SHOWN = 3;
const ENDED_JOBS_SHOWN = 3;
const PULL_REQUESTS_SHOWN = 2;

type CardId =
  | 'environment'
  | 'goal'
  | 'context'
  | 'usage'
  | 'progress'
  | 'jobs'
  | 'outputs'
  | 'changes';
const OPEN: Record<CardId, boolean> = {
  environment: true,
  goal: true,
  context: false,
  usage: true,
  progress: true,
  jobs: true,
  outputs: true,
  changes: true,
};

function Card({
  id,
  title,
  open,
  onToggle,
  summary,
  children,
}: {
  id: CardId;
  title: string;
  open?: boolean;
  /** None for a card that has nothing to unfold: its title is a title, not a button. */
  onToggle?: () => void;
  summary?: ReactNode;
  children?: ReactNode;
}) {
  const heading = `overview-${id}`;
  if (!onToggle)
    return (
      <section
        className={`${OVERVIEW_PARTS.card} overview-card`}
        aria-labelledby={heading}
      >
        <h3 id={heading} className={OVERVIEW_PARTS.head}>
          {title}
          <span className={`${OVERVIEW_PARTS.summary} overview-summary`}>
            {summary}
          </span>
        </h3>
      </section>
    );
  return (
    <section
      className={`${OVERVIEW_PARTS.card} overview-card`}
      aria-labelledby={heading}
    >
      <h3 id={heading}>
        <button
          type="button"
          className={OVERVIEW_PARTS.head}
          aria-expanded={open}
          aria-controls={`${heading}-body`}
          onClick={onToggle}
        >
          <span>{title}</span>
          <ChevronDown size={14} className={OVERVIEW_PARTS.chev} aria-hidden />
          {summary !== undefined && (
            <span className={`${OVERVIEW_PARTS.summary} overview-summary`}>
              {summary}
            </span>
          )}
        </button>
      </h3>
      {open && (
        <div
          id={`${heading}-body`}
          className={`${OVERVIEW_PARTS.body} overview-body`}
        >
          {children}
        </div>
      )}
    </section>
  );
}

// A file or memory named in the overview's facts opens from its name: the library's quiet link.
const OVERVIEW_LINK = linkClass({ quiet: true });
function Row({
  icon: Icon,
  onClick,
  title,
  children,
  end,
  kind,
  current,
  done,
}: {
  icon?: LucideIcon;
  onClick?: () => void;
  title?: string;
  children: ReactNode;
  end?: ReactNode;
  /** `agent`: the name stays whole and what the subagent does gives way first. `plan`: one
   * step of the plan, marked by its state. */
  kind?: 'agent' | 'plan';
  /** The plan step under way, or the next one. */
  current?: boolean;
  /** A finished plan step: the library's done row, its name in the quiet colour. */
  done?: boolean;
}) {
  const className = `${OVERVIEW_PARTS.row}${done ? ' is-done' : ''} overview-row${kind ? ` overview-${kind}` : ''}`;
  const step = current ? ('step' as const) : undefined;
  const body = (
    <>
      {Icon && <Icon size={16} className={BASE.icon} aria-hidden />}
      {children}
      {end !== undefined && (
        <span className={`${OVERVIEW_PARTS.end} overview-end`}>{end}</span>
      )}
    </>
  );
  return onClick ? (
    <button
      type="button"
      className={className}
      title={title}
      aria-current={step}
      onClick={onClick}
    >
      {body}
    </button>
  ) : (
    <div className={className} title={title} aria-current={step}>
      {body}
    </div>
  );
}

/** A plan step's mark, as the plan box drew it: a check when done, the blue dot for the
 * step under way (or the next one), a ring for one still to do. */
function PlanMark({ step, current }: { step: Todo; current: boolean }) {
  return (
    <span className={`${OVERVIEW_PARTS.mark} overview-plan-mark`} aria-hidden>
      {step.status === 'completed' ? (
        <Check size={12} />
      ) : (
        <i
          className={`${OVERVIEW_PARTS.dot} overview-dot`}
          data-state={current ? 'run' : 'pending'}
        />
      )}
    </span>
  );
}

function Dot({ state }: { state: 'run' | 'wait' | 'fail' | 'done' | 'idle' }) {
  return (
    <i
      className={`${OVERVIEW_PARTS.dot} overview-dot`}
      data-state={state}
      aria-hidden
    />
  );
}

/** The words a background job's row ends with: its time while it runs, then how it ended. */
function jobEnd(job: Job, took: string): { word: string; title?: string } {
  switch (job.state) {
    case 'waiting':
      return { word: t('waiting for you') };
    case 'stopping':
      return { word: t('stopping') };
    case 'running':
      return { word: took || t('running') };
    case 'completed':
      return { word: t('done'), title: took };
    case 'failed':
      return { word: t('failed'), title: took };
    case 'cancelled':
      return { word: t('stopped'), title: took };
    case 'interrupted':
      return { word: t('interrupted'), title: took };
  }
}

/**
 * The words a row ends with, such as a subagent's activity: cut short with an ellipsis
 * when the card has no room for all of them, and whole, or what they stand for, in the
 * tooltip.
 */
function EndText({
  children,
  title = children,
}: {
  children: string;
  title?: string;
}) {
  return (
    <span data-end-text title={title}>
      {children}
    </span>
  );
}

function JobEnd({ job }: { job: Job }) {
  const { word, title } = jobEnd(job, useElapsed(job));
  return <EndText title={title}>{word}</EndText>;
}

function checksText(checks: PullRequestSummary['checks']) {
  return checks === 'failing'
    ? t('ci failing')
    : checks === 'running'
      ? t('ci running')
      : checks === 'passing'
        ? t('ci passing')
        : '';
}

/** What the second line of a pull request says: its state, and how its checks are. */
function PullRequestStatus({ pull }: { pull: PullRequestSummary }) {
  if (pull.state === 'merged') return <>{t('merged')}</>;
  if (pull.state === 'closed') return <>{t('closed')}</>;
  const checks = checksText(pull.checks);
  return (
    <>
      {pull.draft ? t('draft') : t('ready for review')}
      {checks && (
        <>
          {' · '}
          <span
            className={changesStateClass(
              pull.checks === 'failing'
                ? 'fail'
                : pull.checks === 'running'
                  ? 'run'
                  : undefined,
            )}
            data-checks={pull.checks}
          >
            {checks}
          </span>
        </>
      )}
    </>
  );
}

/**
 * The conversation's summary, beside it and always in view while there is room: where it
 * runs, how full its context is, what is in progress, what it produced and what is not
 * on GitHub yet. It shows, and a row's arrow takes the person to where something is done; the
 * goal is paused, changed and cleared here, and the changes card asks for a pull request.
 */
/** Team and personal memory the model was given: counts first, the documents on request. */
function SessionMemory({
  documents,
  onMemory,
}: {
  documents: SessionMemoryDocument[];
  onMemory?: (scope: 'team' | 'personal') => void;
}) {
  const team = documents.filter((item) => item.scope === 'team');
  const mine = documents.filter((item) => item.scope === 'personal');
  const partial = documents.filter((item) => item.state === 'partial').length;
  const counts = [
    ...(team.length
      ? [tn(team.length, '{n} team document', '{n} team documents')]
      : []),
    ...(mine.length
      ? [tn(mine.length, '{n} document of mine', '{n} documents of mine')]
      : []),
  ].join(locale() === 'zh-CN' ? '、' : ', ');
  return (
    <details className={`${CTX_PARTS.memory} overview-memory`}>
      <summary>
        {counts} ·{' '}
        {partial
          ? tn(partial, '{n} partly loaded', '{n} partly loaded')
          : t('loaded in this session')}
      </summary>
      <ul>
        {[...team, ...mine].map((item, index) => (
          <li key={index}>
            <button
              type="button"
              className={`${OVERVIEW_LINK} overview-link`}
              disabled={!onMemory}
              onClick={() => onMemory?.(item.scope)}
            >
              {item.title}
            </button>
            <small>
              {item.scope === 'team' ? t('team') : t('mine')} ·{' '}
              {item.state === 'partial'
                ? t('partially loaded in this session')
                : t('loaded in this session')}
            </small>
          </li>
        ))}
      </ul>
    </details>
  );
}
export function Overview({
  goal,
  onPanel,
  onSession,
  onStartPullRequest,
  onMemory,
  show,
  onShown,
}: {
  /** The conversation's goal, with its buttons, and its loops. */
  goal?: GoalControls;
  onPanel: (panel: PanelId, selection?: string) => void;
  /** Open the memory page on one scope. */
  onMemory?: (scope: 'team' | 'personal') => void;
  /** Open a task's own conversation. */
  onSession: (id: string) => void;
  /** Load the create-pr skill into the conversation and ask for it. */
  onStartPullRequest: (action: PullRequestAction) => void;
  /** The card `/usage` asks for: unfolded and brought into view, then `onShown`. */
  show?: 'usage';
  onShown?: () => void;
}) {
  const { snapshot, runtime, notify } = useRuntime();
  const sources = useSources();
  const session = currentSession(snapshot);
  const workspace = snapshot.workspaces.find(
    (item) => item.id === session.workspaceId,
  );
  const [open, setOpen] = useOwnerState<Record<CardId, boolean>>(
    session.id,
    OPEN,
  );
  const toggle = (id: CardId) => setOpen((old) => ({ ...old, [id]: !old[id] }));
  // Words whose goal went away are not folded out of sight
  const left = goal?.left.length ?? 0;
  useEffect(() => {
    if (left) setOpen((old) => ({ ...old, goal: true }));
  }, [left]);
  const [moreOutputs, setMoreOutputs] = useState(false);
  const [moreJobs, setMoreJobs] = useState(false);
  const [morePlan, setMorePlan] = useState(false);
  const [moreFiles, setMoreFiles] = useState(false);
  const [morePulls, setMorePulls] = useState(false);

  const planUsage = usePlanUsage(runtime, snapshot, show === 'usage');
  const planCard =
    planUsage?.state === 'read' || planUsage?.state === 'unavailable';
  // A connection without a plan's usage has its tokens and cost in the context card. Which of the two
  // it is shows with the first answer of the plan's service
  const asked = show && planUsage ? (planCard ? show : 'context') : undefined;
  const column = useRef<HTMLElement>(null);
  const [bring, setBring] = useState<CardId>();
  useEffect(() => {
    if (!asked) return;
    setOpen((old) => ({ ...old, [asked]: true }));
    setBring(asked);
    onShown?.();
  }, [asked]);
  useEffect(() => {
    if (!bring) return;
    column.current
      ?.querySelector(`[aria-labelledby="overview-${bring}"]`)
      ?.scrollIntoView({ block: 'nearest' });
    setBring(undefined);
  }, [bring]);

  const usage = contextUsage(session);
  const progress = overviewProgress(
    session,
    snapshot.sessions,
    snapshot.agents,
  );
  // Circle's background commands have a card of their own; a row opens the mode. A job
  // that ended keeps its row and says how it ended.
  const { running: runningJobs, ended: endedJobs } = sessionJobs(
    session.id,
    snapshot.jobs,
  );
  const jobRows = [
    ...runningJobs,
    ...(moreJobs ? endedJobs : endedJobs.slice(0, ENDED_JOBS_SHOWN)),
  ];
  const workspaceId = session.executionWorkspaceId ?? session.workspaceId;
  const outputs = outputRows(
    session.changes,
    session.executionPath ?? workspace?.path,
  );
  const { overview } = usePullRequests({
    sessionId: session.id,
    workspaceId,
    live: runtime.mode === 'live',
    busy: session.state !== 'idle',
    sample: runtime.mode === 'live' ? undefined : SAMPLE_PULL_REQUESTS,
  });
  const action = pullRequestAction(overview);
  const git = overview?.git;
  // The files themselves, read while the overview is open. The pull-request
  // summary is only the project total, and it waits much longer.
  const tree = useGitChanges({
    sessionId: session.id,
    workspaceId,
    live: runtime.mode === 'live',
    active: true,
    busy: session.state !== 'idle',
    settled: endedToolCalls(session.messages),
  });
  const changed = tree.files ?? [];
  const FILES_SHOWN = 8;
  // The pull-request summary is a project total and it arrives late. The files
  // read while this card is open are what the row and the list show.
  const counted = changed.length
    ? {
        files: changed.length,
        additions: changed.reduce((sum, row) => sum + (row.added ?? 0), 0),
        deletions: changed.reduce((sum, row) => sum + (row.removed ?? 0), 0),
      }
    : git
      ? {
          files: git.files,
          additions: git.additions,
          deletions: git.deletions,
        }
      : undefined;
  const repo = git?.github.split('/')[1] ?? workspace?.name ?? '';
  const pulls = [
    ...(overview?.current ? [overview.current] : []),
    ...(overview?.recent ?? []),
  ];

  const inProgressCount =
    progress.agents.length + progress.tasks.length + (progress.plan ? 1 : 0);
  const progressSummary = [
    progress.plan
      ? t('plan {done}/{total}', {
          done: progress.plan.done,
          total: progress.plan.total,
        })
      : '',
    progress.agents.length
      ? tn(progress.agents.length, '{n} subagent', '{n} subagents')
      : '',
    progress.tasks.length
      ? tn(progress.tasks.length, '{n} task', '{n} tasks')
      : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const openExternal = (url: string) => {
    try {
      const target = new URL(url);
      if (
        target.protocol !== 'https:' ||
        target.hostname !== 'github.com' ||
        target.username ||
        target.password
      )
        throw Error(t('external link is not allowed'));
      const host = desktopHost();
      if (host?.openExternal)
        void host.openExternal(target.href).catch((e) => notify(String(e)));
      else window.open(target.href, '_blank', 'noopener,noreferrer');
    } catch (e) {
      notify(String(e));
    }
  };
  const copyFailedLog = async (runId: number) => {
    try {
      const log = await failedRunLog(session.id, runId);
      await copyText(log.text);
      notify(t('copied'));
    } catch {
      notify(t('could not read the ci log'));
    }
  };

  return (
    <aside
      ref={column}
      className={`${overviewClass()} ${OVERVIEW_PARTS.list} overview`}
      aria-label={t('overview')}
    >
      {/* Operations an interrupted run left for you to settle: shown only while there are any. */}
      {runtime.mode === 'live' && (
        <PendingOperations key={session.id} sessionId={session.id} card />
      )}
      <Card
        id="environment"
        title={t('environment')}
        open={open.environment}
        onToggle={() => toggle('environment')}
      >
        <Row icon={Laptop}>{t('this machine')}</Row>
        {/* The folder and branch the conversation runs in: another checkout of the
          project's repository once it was moved there. */}
        <Row icon={Folder} title={session.executionPath ?? workspace?.path}>
          <span className={`${OVERVIEW_PARTS.name} overview-name`}>
            {workspace ? workspaceLabel(workspace, snapshot.agents) : ''}
          </span>
          {(session.executionPath ?? workspace?.path) && (
            <small className={`${OVERVIEW_PARTS.path} overview-path`}>
              <bdi dir="ltr">{session.executionPath ?? workspace?.path}</bdi>
            </small>
          )}
        </Row>
        {(session.executionBranch || workspace?.branch) && (
          <Row icon={GitBranch}>
            <span className={`${OVERVIEW_PARTS.name} overview-name`}>
              {session.executionBranch || workspace?.branch}
            </span>
          </Row>
        )}
      </Card>

      {goal && showsGoal(goal) && (
        <Card
          id="goal"
          title={
            goal.goal || goal.goalUnreadable || left ? t('goal') : t('loops')
          }
          open={open.goal}
          onToggle={() => toggle('goal')}
          summary={<GoalSummary {...goal} />}
        >
          <GoalBody controls={goal} />
        </Card>
      )}

      <Card
        id="context"
        title={t('context')}
        open={open.context}
        onToggle={() => toggle('context')}
        summary={
          usage.percent === null ? (
            t('unavailable')
          ) : (
            <>
              {Math.round(usage.percent)}%
              <span
                className={`${meterClass({ thin: true })} overview-meter`}
                data-state={METER_STATE[usage.level]}
              >
                <span
                  className={METER_PARTS.track}
                  role="meter"
                  aria-label={t('context')}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, Math.round(usage.percent))}
                >
                  <span
                    className={METER_PARTS.fill}
                    style={
                      {
                        '--v': `${Math.min(100, usage.percent)}%`,
                      } as CSSProperties
                    }
                  />
                </span>
              </span>
            </>
          )
        }
      >
        <dl className={`${OVERVIEW_PARTS.facts} overview-facts`}>
          <dt>{t('tokens')}</dt>
          <dd>{usage.fill}</dd>
          {pricedPerCall(snapshot.settings.protocol) && usage.cost && (
            <>
              <dt>{t('cost')}</dt>
              <dd title={t('estimated from the model’s published prices')}>
                {usage.cost}
              </dd>
            </>
          )}
          <dt>{t('cache')}</dt>
          <dd>{usage.cache === 'N/A' ? t('cache N/A') : usage.cache}</dd>
          {!!workspace?.instructions.length && (
            <>
              <dt>{t('instructions')}</dt>
              <dd>
                {workspace.instructions.map((item) => (
                  <button
                    type="button"
                    key={item.path ?? item.name}
                    className={`${OVERVIEW_LINK} overview-link`}
                    disabled={!item.path}
                    title={item.path}
                    onClick={() => item.path && sources?.openFile(item.path)}
                  >
                    <FileIcon name={item.name} />
                    {item.name.split(/[\\/]/).pop()}
                  </button>
                ))}
              </dd>
            </>
          )}
          {!!snapshot.sessionMemory?.length && (
            <>
              <dt>{t('memory in this session')}</dt>
              <dd>
                <SessionMemory
                  documents={snapshot.sessionMemory}
                  onMemory={onMemory}
                />
              </dd>
            </>
          )}
        </dl>
      </Card>

      {planUsage?.state === 'read' && (
        <Card
          id="usage"
          title={t('usage')}
          open={open.usage}
          onToggle={() => toggle('usage')}
          summary={
            open.usage ? planUsage.plan : <PlanUsageSummary usage={planUsage} />
          }
        >
          <PlanUsageRows usage={planUsage} />
        </Card>
      )}
      {planUsage?.state === 'unavailable' && (
        <Card id="usage" title={t('usage')} summary={t('unavailable')} />
      )}

      {inProgressCount > 0 && (
        <Card
          id="progress"
          title={t('in progress')}
          open={open.progress}
          onToggle={() => toggle('progress')}
          summary={progressSummary}
        >
          {progress.plan &&
            (() => {
              const plan = progress.plan;
              const folded = plan.shown.end - plan.shown.start;
              const shown = morePlan
                ? plan.steps
                : plan.steps.slice(plan.shown.start, plan.shown.end);
              return (
                <>
                  {shown.map((step, index) => {
                    const current = step === plan.current;
                    return (
                      <Row
                        key={step.id}
                        kind="plan"
                        current={current}
                        done={step.status === 'completed'}
                        title={step.text}
                        end={
                          index === 0 ? (
                            <EndText>{t('plan')}</EndText>
                          ) : undefined
                        }
                      >
                        <PlanMark step={step} current={current} />
                        <span
                          className={`${OVERVIEW_PARTS.name} overview-name`}
                          data-step={step.status}
                        >
                          {step.text}
                        </span>
                      </Row>
                    );
                  })}
                  {plan.steps.length > folded && (
                    <button
                      type="button"
                      className={`${OVERVIEW_PARTS.more} overview-more`}
                      onClick={() => setMorePlan((on) => !on)}
                    >
                      {morePlan
                        ? t('show less')
                        : t('show {n} more', {
                            n: plan.steps.length - folded,
                          })}
                    </button>
                  )}
                </>
              );
            })()}
          {progress.agents.map((agent) => {
            const label = agentLabel(agent);
            const asked = pendingFor(agent.id, snapshot.interactions);
            // What a waiting subagent asked to run is a pointer's rest away.
            const request = asked
              ? (asked.command ?? asked.tool ?? asked.title)
              : undefined;
            return (
              <Row
                key={agent.id}
                kind="agent"
                icon={Bot}
                title={
                  request ??
                  ([label.place, label.detail].filter(Boolean).join(' · ') ||
                    label.name)
                }
                onClick={() => onPanel('agents', agent.id)}
                end={
                  <>
                    <Dot state={agentDot(agent, !!asked)} />
                    <EndText title={request}>
                      {asked ? waitingText(asked) : agentActivityText(agent)}
                    </EndText>
                  </>
                }
              >
                {label.place ? (
                  // Which run and phase it belongs to has a line of its own: beside the name it was cut away
                  <span className={OVERVIEW_PARTS.two}>
                    <span
                      className={`${OVERVIEW_PARTS.name} overview-name`}
                      title={label.name}
                    >
                      {label.name}
                    </span>
                    <small className={OVERVIEW_PARTS.sub} title={label.place}>
                      {label.place}
                    </small>
                  </span>
                ) : (
                  <>
                    <span className={`${OVERVIEW_PARTS.name} overview-name`}>
                      {label.name}
                    </span>
                    {label.detail && (
                      <small
                        className={`${OVERVIEW_PARTS.detail} overview-detail`}
                      >
                        {label.detail}
                      </small>
                    )}
                  </>
                )}
              </Row>
            );
          })}
          {progress.tasks.map((task) => {
            return (
              <Row
                key={task.session.id}
                icon={Users}
                onClick={() => onSession(task.session.id)}
                end={
                  <>
                    <Dot state={agentDot(task.agent)} />
                    <EndText>{agentActivityText(task.agent)}</EndText>
                  </>
                }
              >
                <span className={`${OVERVIEW_PARTS.name} overview-name`}>
                  {task.agent.name}
                </span>
              </Row>
            );
          })}
        </Card>
      )}

      {jobRows.length > 0 && (
        <Card
          id="jobs"
          title={t('background jobs')}
          open={open.jobs ?? true}
          onToggle={() => toggle('jobs')}
          summary={runningJobs.length || undefined}
        >
          {jobRows.map((job) => {
            // A workflow's run: how many of its agents are done, and the phase it is in
            const run = jobRun(job, snapshot.workflows);
            return (
              <Row
                key={job.id}
                {...(run ? { kind: 'agent' as const } : {})}
                icon={Activity}
                title={job.command ?? job.title}
                onClick={() => onPanel('jobs', job.id)}
                end={
                  <>
                    <Dot state={jobDot(job)} />
                    <JobEnd job={job} />
                  </>
                }
              >
                <span className={`${OVERVIEW_PARTS.name} overview-name`}>
                  {job.title}
                </span>
                {run && (
                  <small className={`${OVERVIEW_PARTS.detail} overview-detail`}>
                    {[`${run.done}/${run.total}`, run.phase]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                )}
              </Row>
            );
          })}
          {endedJobs.length > ENDED_JOBS_SHOWN && (
            <button
              type="button"
              className={`${OVERVIEW_PARTS.more} overview-more`}
              onClick={() => setMoreJobs((on) => !on)}
            >
              {moreJobs
                ? t('show less')
                : t('show {n} more', {
                    n: endedJobs.length - ENDED_JOBS_SHOWN,
                  })}
            </button>
          )}
        </Card>
      )}

      {outputs.length > 0 && (
        <Card
          id="outputs"
          title={t('outputs')}
          open={open.outputs}
          onToggle={() => toggle('outputs')}
          summary={open.outputs ? undefined : outputs.length}
        >
          {(moreOutputs ? outputs : outputs.slice(0, OUTPUTS_SHOWN)).map(
            (row) => (
              <Row
                key={row.path}
                title={row.path}
                onClick={() => onPanel('changes', row.path)}
                end={
                  <span
                    className={`${OVERVIEW_PARTS.letter} overview-letter`}
                    data-letter={row.letter}
                    title={
                      row.letter === 'A'
                        ? t('added')
                        : row.letter === 'D'
                          ? t('deleted')
                          : t('modified')
                    }
                  >
                    {row.letter}
                  </span>
                }
              >
                <FileIcon name={row.name} />
                <span className={`${OVERVIEW_PARTS.name} overview-name`}>
                  {row.name}
                </span>
              </Row>
            ),
          )}
          {outputs.length > OUTPUTS_SHOWN && (
            <button
              type="button"
              className={`${OVERVIEW_PARTS.more} overview-more`}
              onClick={() => setMoreOutputs((on) => !on)}
            >
              {moreOutputs
                ? t('show less')
                : t('show {n} more', { n: outputs.length - OUTPUTS_SHOWN })}
            </button>
          )}
        </Card>
      )}

      {(git?.repository || changed.length > 0) && counted && (
        <Card
          id="changes"
          title={t('changes')}
          open={open.changes}
          onToggle={() => toggle('changes')}
        >
          <Row icon={FileDiff}>
            <span className={`${OVERVIEW_PARTS.name} overview-name`}>
              {repo}
            </span>
            {counted.files > 0 ? (
              <span className={`${CHANGES_PARTS.n} overview-counts`}>
                <span className={DIFF_PARTS.add}>+{counted.additions}</span>
                <span className={DIFF_PARTS.del}>−{counted.deletions}</span>
              </span>
            ) : (
              <small className={`${OVERVIEW_PARTS.detail} overview-detail`}>
                {git && (git.ahead > 0 || overview?.current)
                  ? t('everything is committed')
                  : t('no changes')}
              </small>
            )}
            {action && (
              <button
                type="button"
                className={`${btnClass({ size: 'sm' })} overview-action`}
                disabled={session.state !== 'idle'}
                onClick={() => onStartPullRequest(action)}
              >
                {action === 'update' ? t('update pr') : t('create pr')}
              </button>
            )}
          </Row>
          {(moreFiles ? changed : changed.slice(0, FILES_SHOWN)).map((row) => (
            <Row
              key={row.path}
              title={row.path}
              onClick={() => onPanel('changes', row.path)}
              end={
                <>
                  <span
                    className={`${OVERVIEW_PARTS.letter} overview-letter`}
                    data-letter={row.letter}
                    title={
                      row.letter === 'A'
                        ? t('added')
                        : row.letter === 'D'
                          ? t('deleted')
                          : t('modified')
                    }
                  >
                    {row.letter}
                  </span>
                  {(row.added !== null || row.removed !== null) && (
                    <span className={`${CHANGES_PARTS.n} overview-counts`}>
                      {row.added !== null && (
                        <span className={DIFF_PARTS.add}>+{row.added}</span>
                      )}
                      {row.removed !== null && (
                        <span className={DIFF_PARTS.del}>−{row.removed}</span>
                      )}
                    </span>
                  )}
                </>
              }
            >
              <FileIcon name={row.name} />
              <span className={`${OVERVIEW_PARTS.name} overview-name`}>
                {row.name}
              </span>
              {row.folder && (
                <small className={`${OVERVIEW_PARTS.detail} overview-detail`}>
                  {row.folder}
                </small>
              )}
            </Row>
          ))}
          {changed.length > FILES_SHOWN && (
            <button
              type="button"
              className={`${OVERVIEW_PARTS.more} overview-more`}
              onClick={() => setMoreFiles((on) => !on)}
            >
              {moreFiles
                ? t('show less')
                : t('show {n} more', { n: changed.length - FILES_SHOWN })}
            </button>
          )}
          {(morePulls ? pulls : pulls.slice(0, PULL_REQUESTS_SHOWN)).map(
            (pull) => (
              <div
                className={`${OVERVIEW_PARTS.row} ${CHANGES_PARTS.pr} overview-pull`}
                key={pull.number}
              >
                <GitPullRequest size={16} className={BASE.icon} aria-hidden />
                <span className={`${OVERVIEW_PARTS.two} overview-pull-text`}>
                  <button
                    type="button"
                    className={`${CHANGES_PARTS.title} overview-pull-title`}
                    onClick={() => openExternal(pull.url)}
                  >
                    {pull.title}
                  </button>
                  <small className={OVERVIEW_PARTS.sub}>
                    {repo} #{pull.number} · <PullRequestStatus pull={pull} />
                  </small>
                </span>
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className={ICON_BUTTON}
                      aria-label={t('pull request #{number} actions', {
                        number: pull.number,
                      })}
                    >
                      <MoreVertical size={14} aria-hidden />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      className={menuClass()}
                      align="end"
                      sideOffset={6}
                    >
                      <DropdownMenu.Item
                        onSelect={() => openExternal(pull.url)}
                      >
                        {t('open pr')}
                      </DropdownMenu.Item>
                      <DropdownMenu.Item
                        onSelect={() =>
                          void copyText(pull.url).then(
                            () => notify(t('copied')),
                            () => notify(t('clipboard unavailable')),
                          )
                        }
                      >
                        {t('copy link')}
                      </DropdownMenu.Item>
                      {pull.failedRunId !== undefined && (
                        <DropdownMenu.Item
                          onSelect={() => void copyFailedLog(pull.failedRunId!)}
                        >
                          {t('copy failed ci logs')}
                        </DropdownMenu.Item>
                      )}
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>
            ),
          )}
          {pulls.length > PULL_REQUESTS_SHOWN && (
            <button
              type="button"
              className={`${OVERVIEW_PARTS.more} overview-more`}
              onClick={() => setMorePulls((on) => !on)}
            >
              {morePulls
                ? t('show less')
                : t('show {n} more', { n: pulls.length - PULL_REQUESTS_SHOWN })}
            </button>
          )}
        </Card>
      )}
    </aside>
  );
}

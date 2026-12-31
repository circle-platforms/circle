import { AGENTS_PARTS, agentsClass } from 'circle-design/components/agent-tree';
import {
  JOBS_PARTS,
  jobsListClass,
} from 'circle-design/components/background-tasks';
import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import { linkClass } from 'circle-design/components/link';
import {
  PROGRESS_PARTS,
  progressClass,
} from 'circle-design/components/progress';
import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { pickIndexedLine } from '../model/indexed-line';
import { Activity, ChevronRight, CircleStop, Square } from 'lucide-react';
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react';
import { useRuntime } from '../app/context';
import {
  Button,
  ConfirmMain,
  CopyableText,
  IconButton,
  Modal,
  OpenInTerminalButton,
  PaneEmpty,
  StateDot,
} from '../components/common';
import { useCommandTerminal } from '../components/CommandTerminalNavigation';
import { Elapsed } from '../components/Elapsed';
import { t, tn } from '../i18n';
import { agentActivityText } from '../model/activity';
import { formatTokens } from '../model/format';
import { jobDot, sessionJobs } from '../model/jobs';
import { pendingFor, waitingText } from '../model/overview';
import { currentSession } from '../model/state';
import type {
  AgentRecord,
  DialogId,
  Job,
  WorkflowAgentRow,
  WorkflowRunRecord,
} from '../model/types';
import {
  besideRun,
  jobRun,
  phaseAgents,
  workflowAgentDot,
  workflowAgentName,
  workflowPlace,
  type BesideRun,
  type RunAgent,
} from '../model/workflows';
import { AgentDetail } from './AgentDetail';
import { revealIn } from './Conversation';
import { ModeButtons } from './mode-chrome';

const inSight = (node: Element) =>
  node.checkVisibility({ visibilityProperty: true });
/** Whether what the keyboard was on is gone or out of sight. */
const focusLost = () => {
  const held = document.activeElement;
  return !held || held === document.body || !inSight(held);
};

/**
 * The background jobs mode: the commands Circle runs in the background for this
 * conversation, apart from the terminals the person opens. Running ones first, then the
 * finished, folded. A row opens to the command and the end of its output; a running
 * one can be stopped. A workflow's run is a job too: its row opens to how far the run
 * is, then its phases, each folding, with the agents of a phase as a subagent's rows. A
 * row there opens that agent's conversation beside the list, which stays where it is; a
 * drawer too narrow for both gives the conversation the room, and its run and phase lead
 * back to the list.
 */
export function JobsMode({
  chosen,
  opened,
  onDialog,
  onOpen,
  onAgent,
  onFile,
}: {
  /** What the drawer was last asked to show here, anew each time: a job, or none. */
  chosen?: { value: string };
  /** The workflow's agent that is open beside its run, if one is. */
  opened?: RunAgent | null;
  onDialog: (dialog: DialogId, id?: string) => void;
  /** Opens an agent beside its run, or closes the one that is. */
  onOpen: (opened: RunAgent | null) => void;
  /** Opens a subagent that a conversation here names. */
  onAgent: (id: string) => void;
  /** Opens a file in the opened agent's own workspace. */
  onFile: (path: string, line?: number, column?: number) => void;
}) {
  const { snapshot, runtime } = useRuntime();
  const session = currentSession(snapshot);
  // A job has no terminal tab: to type into its command, its row opens that terminal
  const openTerminal = useCommandTerminal();
  const [terminalErrors, setTerminalErrors] = useState<Record<string, string>>(
    {},
  );
  const { running, ended } = sessionJobs(session.id, snapshot.jobs);
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(chosen?.value ? [chosen.value] : []),
  );
  const [finishedOpen, setFinishedOpen] = useState(true);
  // A phase is open while it has agents running or waiting, until its heading says otherwise.
  const [phases, setPhases] = useState<Readonly<Record<string, boolean>>>({});
  const beside = besideRun(opened, session.id, snapshot);
  // The one that was picked in the list, whose row is under the pointer already
  const picked = useRef<RunAgent>(undefined);
  // The one the person is asked about before it is stopped
  const [stopping, setStopping] = useState<BesideRun | null>(null);
  const stoppable =
    beside?.job.state === 'running' &&
    beside.run.status === 'running' &&
    beside.row?.state === 'running';
  // The buttons over the open agent end with ×; under its name is the way back to the list, where that is out of sight
  const closeButton = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  // Whether the keyboard is in this mode, and the agent whose row has it. Both hold while another application is in front,
  // and when what had the keyboard was taken away with it.
  const inside = useRef(false);
  const onRow = useRef('');
  const row = (
    job: Job,
    one: {
      key: string | number;
      agent?: AgentRecord;
      dot: string;
      name: string;
      detail: string;
      title?: string;
      meta?: ReactNode;
    },
  ) => {
    const current =
      !!one.agent &&
      beside?.job.id === job.id &&
      beside.agent.id === one.agent.id;
    return (
      <button
        key={one.key}
        type="button"
        className={`${AGENTS_PARTS.row} agent-row`}
        data-agent={one.agent?.id}
        aria-current={current || undefined}
        title={one.title ?? one.detail}
        disabled={!one.agent}
        onFocus={() => (onRow.current = one.agent!.id)}
        onBlur={(event) => {
          if (document.activeElement !== event.currentTarget)
            onRow.current = '';
        }}
        onKeyDown={(event) => {
          // Held down, Enter opens the agent and does not go on to its buttons
          if (event.repeat && event.key === 'Enter') event.preventDefault();
        }}
        onClick={(event) => {
          // A key on the open agent's row goes on to the agent: for Tab every row below stands between the two
          if (current && event.detail === 0) {
            closeButton.current?.parentElement
              ?.querySelector('button')
              ?.focus();
            return;
          }
          picked.current = { job: job.id, agent: one.agent!.id };
          onOpen(picked.current);
        }}
      >
        <i
          className={`${AGENTS_PARTS.dot} overview-dot`}
          data-state={one.dot}
          aria-hidden
        />
        <span className={`${AGENTS_PARTS.text} agent-row-text`}>
          <span
            className={`${AGENTS_PARTS.name} agent-row-name`}
            title={one.name}
          >
            {one.name}
          </span>
          <small className={AGENTS_PARTS.detail}>{one.detail}</small>
        </span>
        {one.meta && (
          <small className={`${AGENTS_PARTS.time} agent-row-time`}>
            {one.meta}
          </small>
        )}
      </button>
    );
  };
  // An agent that stalled was started again: what it did before that is a conversation of its own, listed over it
  const earlierRows = (
    job: Job,
    run: WorkflowRunRecord,
    agent: WorkflowAgentRow,
  ) =>
    agent.attempt < 2
      ? []
      : snapshot.agents
          .filter(
            ({ sessionId, workflow }) =>
              // A copy of the conversation has agents of the same run
              sessionId === run.sessionId &&
              workflow?.run === run.id &&
              workflow.index === agent.index &&
              workflow.attempt < agent.attempt,
          )
          .sort((one, other) => one.workflow!.attempt - other.workflow!.attempt)
          .map((record) =>
            row(job, {
              key: record.id,
              agent: record,
              dot: 'idle',
              name: workflowAgentName(record.workflow!, false),
              detail: t('did not finish; started again'),
            }),
          );
  const agentRow = (job: Job, agent: WorkflowAgentRow) => {
    const record = agent.agentId
      ? snapshot.agents.find((one) => one.id === agent.agentId)
      : undefined;
    // One that waits for the person says so as it does in the subagents mode
    const asked =
      record && agent.state === 'running'
        ? pendingFor(record.id, snapshot.interactions)
        : undefined;
    const detail = asked
      ? waitingText(asked)
      : agent.state === 'failed'
        ? (agent.error ?? t('failed'))
        : agent.state === 'running'
          ? record
            ? agentActivityText(record)
            : t('running')
          : agent.state === 'queued'
            ? t('waiting')
            : agent.state === 'stopped'
              ? t('stopped')
              : agent.state === 'cached'
                ? t('saved result')
                : (agent.result ?? t('done'));
    const tokens = agent.tokens ? formatTokens(agent.tokens) : '';
    const meta = agent.elapsed ? (
      <>
        <Elapsed of={agent} />
        {tokens && ` · ${tokens}`}
      </>
    ) : (
      tokens
    );
    return row(job, {
      key: agent.index,
      agent: record,
      dot: asked ? 'wait' : workflowAgentDot(agent),
      name: workflowAgentName(agent, agent.state === 'running'),
      detail,
      ...(asked ? { title: asked.command ?? asked.tool ?? asked.title } : {}),
      meta,
    });
  };
  const workflow = (job: Job, run: WorkflowRunRecord) => (
    <>
      <div
        className={progressClass()}
        data-state={
          run.status === 'running'
            ? 'running'
            : run.status === 'done'
              ? 'done'
              : 'failed'
        }
        role="progressbar"
        aria-label={t('agents done')}
        aria-valuemin={0}
        aria-valuemax={run.total}
        aria-valuenow={run.done}
      >
        <span className={PROGRESS_PARTS.track}>
          <span
            className={PROGRESS_PARTS.fill}
            style={
              {
                '--v': `${run.total ? Math.round((100 * run.done) / run.total) : 0}%`,
              } as CSSProperties
            }
          />
        </span>
      </div>
      {/* The library's list of subagents, whose rows take its small type and not the drawer's */}
      <div className={agentsClass()}>
        {run.phases.map((phase) => {
          const key = `${job.id}\n${phase.title}`;
          const shown = phases[key] ?? phase.running + phase.waiting > 0;
          const rows = phaseAgents(run, phase.title);
          return (
            <section
              className={AGENTS_PARTS.group}
              key={phase.title}
              data-phase={phase.title}
            >
              <h3 className={AGENTS_PARTS.label}>
                <button
                  type="button"
                  className={`${JOBS_PARTS.groupToggle} jobs-group-toggle`}
                  aria-expanded={shown}
                  disabled={!rows.length}
                  onClick={() =>
                    setPhases((previous) => ({ ...previous, [key]: !shown }))
                  }
                >
                  <ChevronRight size={13} className={JOBS_PARTS.chev} />
                  <span title={phase.title}>
                    {phase.title || t('agents')}
                  </span>{' '}
                  <span>
                    {phase.done}/{phase.total}
                    {phase.failed > 0 &&
                      ` · ${tn(phase.failed, '{n} failed', '{n} failed')}`}
                    {phase.stopped > 0 &&
                      ` · ${tn(phase.stopped, '{n} stopped', '{n} stopped')}`}
                  </span>
                </button>
              </h3>
              {shown &&
                rows.flatMap((agent) => [
                  ...earlierRows(job, run, agent),
                  agentRow(job, agent),
                ])}
            </section>
          );
        })}
      </div>
    </>
  );
  /** Unfolds a job's card, and the finished ones when it is among them. */
  const unfold = (id: string) => {
    setOpen((previous) => new Set(previous).add(id));
    if (ended.some((job) => job.id === id)) setFinishedOpen(true);
  };
  // The effects below answer what was asked of the drawer, each time it was asked. What they read besides changes with
  // every snapshot and is no reason to act again.
  // A job chosen elsewhere (the overview) opens here.
  useEffect(() => {
    if (chosen?.value) unfold(chosen.value);
  }, [chosen]);
  // What the open agent is, as the list has it; what an agent did before it was started again has no row of its own.
  const named = beside && (beside.row ?? beside.agent.workflow);
  const phase = named?.phase;
  // One opened from elsewhere, such as the overview, has its run and phase unfolded. The phase stays open while the
  // agent is, also once nothing in it runs any more.
  useEffect(() => {
    if (!beside || phase === undefined) return;
    unfold(beside.job.id);
    setPhases((previous) => ({
      ...previous,
      [`${beside.job.id}\n${phase}`]: true,
    }));
  }, [opened, phase]);
  const list = useRef<HTMLDivElement>(null);
  const cardOf = (id: string) =>
    list.current?.querySelector(`[data-job="${CSS.escape(id)}"]`);
  const headOf = (card: Element) =>
    card.querySelector<HTMLElement>('.jobs-card-toggle');
  // The chosen job's heading comes into view once its card is drawn, and gets the keyboard when what that was on is gone.
  // An agent opened with its run has both on its own row.
  const reached = useRef<typeof chosen>(undefined);
  useEffect(() => {
    if (reached.current === chosen || !chosen?.value) return;
    const card = cardOf(chosen.value);
    const head = card && headOf(card);
    if (!head) return;
    reached.current = chosen;
    if (beside) return;
    const box = list.current!;
    const view = box.getBoundingClientRect();
    const own = head.getBoundingClientRect();
    if (own.top < view.top || own.bottom > view.bottom)
      box.scrollTop += own.top - view.top;
    if (focusLost()) head.focus({ preventScroll: true });
  });
  const rowOf = ({ job, agent }: RunAgent) =>
    cardOf(job)?.querySelector<HTMLElement>(
      `[data-agent="${CSS.escape(agent)}"]`,
    );
  // The opened agent's row comes into view, unless it was picked there. The keyboard goes to it when what that was on is
  // gone, or to the way back while the list is out of sight. Closing the agent gives the keyboard back to its row, or to
  // the heading the row is folded under.
  const settled = useRef<{ opened: RunAgent; phase?: string }>(undefined);
  useEffect(() => {
    const now = beside && opened ? opened : undefined;
    if (settled.current?.opened === now) return;
    const { opened: one, phase: under } = now
      ? { opened: now, phase }
      : settled.current!;
    const row = rowOf(one);
    // Its phase is unfolding: it is drawn next
    if (now && !row) return;
    settled.current = now && { opened: now, phase };
    if (now) {
      if (picked.current !== now) revealIn(list.current!, row!);
      if (focusLost())
        (inSight(row!) ? row : back.current)?.focus({ preventScroll: true });
      return;
    }
    // A chosen job that is drawn next gets it instead
    const awaited =
      reached.current !== chosen &&
      [...running, ...ended].some((job) => job.id === chosen?.value);
    // It was not here when the conversation or the run went while the person read or typed elsewhere
    if (awaited || !inside.current || !focusLost()) return;
    const card = cardOf(one.job);
    const target =
      row ??
      card?.querySelector<HTMLElement>(
        `[data-phase="${CSS.escape(under ?? '')}"] .jobs-group-toggle`,
      ) ??
      (card
        ? headOf(card)
        : list.current?.querySelector<HTMLElement>(
            `.${JOBS_PARTS.groupHead} > .jobs-group-toggle`,
          ));
    if (!target) return;
    revealIn(list.current!, target);
    const give = () => target.focus({ preventScroll: true });
    give();
    // × that acted on the press is gone before the browser moves the keyboard to what is under the pointer
    setTimeout(give);
  });
  // While the agent is open the keyboard stays with it: on its row, or on the way back when the drawer has no room for the
  // list. The row loses it when that room goes, and when the run ends and its card is drawn anew among the finished.
  useLayoutEffect(() => {
    const held = document.activeElement;
    if (!beside || !opened || !held) return;
    const hidden =
      (held === back.current || !!list.current?.contains(held)) &&
      !inSight(held);
    const taken = onRow.current === opened.agent && focusLost();
    if (!hidden && !taken) return;
    // Once for each time it is lost: the row says so again when it has the keyboard
    onRow.current = '';
    const row = rowOf(opened);
    const next = row && inSight(row) ? row : back.current;
    next?.focus({ preventScroll: true });
    if (focusLost()) inside.current = false;
  });
  const toggle = (id: string) =>
    setOpen((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const card = (job: Job) => {
    const expanded = open.has(job.id);
    const going = ['running', 'waiting', 'stopping'].includes(job.state);
    const run = jobRun(job, snapshot.workflows);
    return (
      <article
        key={job.id}
        className={`${JOBS_PARTS.card} jobs-card`}
        data-job={job.id}
        data-state={job.state}
        data-open={expanded || undefined}
      >
        <div className={`${JOBS_PARTS.head} jobs-card-head`}>
          <button
            type="button"
            className={`${JOBS_PARTS.toggle} jobs-card-toggle`}
            aria-expanded={expanded}
            title={job.title}
            onClick={() => toggle(job.id)}
          >
            <ChevronRight size={13} className={JOBS_PARTS.chev} />
            <StateDot
              className="overview-dot"
              state={jobDot(job)}
              aria-hidden
            />
            <span className={`${JOBS_PARTS.name} jobs-title`}>
              {pickIndexedLine(run?.logLine, run?.logLineZh) ??
                pickIndexedLine(job.title, job.titleZh) ??
                job.title}
            </span>
            <span className={`${JOBS_PARTS.time} jobs-time`}>
              {run ? `${run.done}/${run.total} · ` : ''}
              <Elapsed of={job} />
            </span>
          </button>
          <span className={JOBS_PARTS.actions}>
            {expanded && openTerminal && job.terminal && job.toolCallId && (
              <OpenInTerminalButton
                open={(trigger) =>
                  openTerminal(job.sessionId, job.toolCallId!, trigger)
                }
                onError={(message) =>
                  setTerminalErrors((errors) => ({
                    ...errors,
                    [job.id]: message,
                  }))
                }
              />
            )}
            {going && job.state !== 'stopping' && (
              <IconButton
                label={t('stop background job')}
                onClick={() => onDialog('job-stop', job.id)}
              >
                <Square size={11} />
              </IconButton>
            )}
          </span>
        </div>
        {expanded && (
          <div className={`${JOBS_PARTS.detail} jobs-detail`}>
            {job.command && (
              <CopyableText
                className={`${JOBS_PARTS.command} jobs-command`}
                text={`$ ${job.command}`}
                copy={job.command}
                label={t('copy command')}
              />
            )}
            {terminalErrors[job.id] && (
              <p role="alert">{terminalErrors[job.id]}</p>
            )}
            {run && workflow(job, run)}
            {run &&
            !pickIndexedLine(run.logLine, run.logLineZh) ? null : job.output ? (
              <CopyableText
                className={`${JOBS_PARTS.output} jobs-output`}
                text={job.output}
                label={t('copy tool output')}
              />
            ) : (
              !going && (
                <p className={`${JOBS_PARTS.empty} jobs-empty`}>
                  {t('no output')}
                </p>
              )
            )}
          </div>
        )}
      </article>
    );
  };
  const place =
    beside && workflowPlace({ name: beside.run.name, phase: phase ?? '' });
  const side = (
    <div className={`${AGENTS_PARTS.list} jobs-side`} key="side">
      <header className={`${drawerBarClass()} mode-toolbar`}>
        <span className={DRAWER_PARTS.barTitle}>{t('background jobs')}</span>
        {!beside && (
          <span className={`${DRAWER_PARTS.barEnd} mode-toolbar-end`}>
            <ModeButtons />
          </span>
        )}
      </header>
      {!running.length && !ended.length ? (
        <PaneEmpty
          icon={Activity}
          title={t('background jobs')}
          text={t('the commands Circle runs in the background')}
        />
      ) : (
        <div
          ref={list}
          className={`${jobsListClass()} jobs-list`}
          aria-label={t('background jobs')}
        >
          {running.length > 0 && (
            <section className={JOBS_PARTS.group}>
              <h3 className={JOBS_PARTS.groupHead}>
                {t('running')} {running.length}
              </h3>
              {running.map(card)}
            </section>
          )}
          {ended.length > 0 && (
            <section className={JOBS_PARTS.group}>
              <h3 className={JOBS_PARTS.groupHead}>
                <button
                  type="button"
                  className={`${JOBS_PARTS.groupToggle} jobs-group-toggle`}
                  aria-expanded={finishedOpen}
                  onClick={() => setFinishedOpen((value) => !value)}
                >
                  <ChevronRight size={13} className={JOBS_PARTS.chev} />
                  {t('finished')} {ended.length}
                </button>
              </h3>
              {finishedOpen && ended.map(card)}
            </section>
          )}
        </div>
      )}
    </div>
  );
  return (
    <section
      className={
        beside
          ? `${agentsClass({ detail: true })} ${DRAWER_PARTS.mode}`
          : DRAWER_PARTS.mode
      }
      data-drawer-mode="jobs"
      aria-label={t('{title} panel', { title: t('background jobs') })}
      onFocus={() => (inside.current = true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(document.activeElement))
          inside.current = false;
      }}
    >
      {beside && (
        <AgentDetail
          key="agent"
          agent={beside.agent}
          name={
            named && workflowAgentName(named, beside.row?.state === 'running')
          }
          closeButton={closeButton}
          under={
            <>
              <span title={place}>{place}</span>
              {/* Where the list has no room beside it, this is the way back */}
              <button
                ref={back}
                type="button"
                className={linkClass({ quiet: true })}
                title={`${place} · ${t('show this run')}`}
                onClick={() => onOpen(null)}
              >
                {place}
              </button>
            </>
          }
          {...(stoppable ? { onStop: () => setStopping(beside) } : {})}
          onClose={() => onOpen(null)}
          onAgent={onAgent}
          onFile={onFile}
        />
      )}
      {side}
      {/* A dialog of its own, not the window's: it gives the keyboard back to the button that asked */}
      <Modal
        open={!!stopping}
        onOpenChange={(open) => {
          if (!open) setStopping(null);
        }}
        title={t('stop subagent')}
        confirm={{}}
        restoreFocus
        // The agent has ended meanwhile, and its stop button is gone
        onCloseAutoFocus={(event) => {
          if (stoppable || !closeButton.current) return;
          event.preventDefault();
          closeButton.current.focus({ preventScroll: true });
        }}
        parts
      >
        {stopping && (
          <>
            <ConfirmMain icon={<CircleStop size={18} />}>
              <p>
                {t(
                  'Note: stopping this subagent may make the workflow fail. Continue?',
                )}
              </p>
            </ConfirmMain>
            <div className={DIALOG_PARTS.foot}>
              <Button onClick={() => setStopping(null)}>{t('no')}</Button>
              <Button
                onClick={() => {
                  runtime.request('stop-job', {
                    id: stopping.job.id,
                    agent: stopping.row!.index,
                  });
                  setStopping(null);
                }}
              >
                {t('yes')}
              </Button>
            </div>
          </>
        )}
      </Modal>
    </section>
  );
}

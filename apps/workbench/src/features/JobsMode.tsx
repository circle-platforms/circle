import { AGENTS_PARTS } from 'circle-design/components/agent-tree';
import {
  JOBS_PARTS,
  jobsListClass,
} from 'circle-design/components/background-tasks';
import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import {
  PROGRESS_PARTS,
  progressClass,
} from 'circle-design/components/progress';
import { Activity, ChevronRight, Square } from 'lucide-react';
import { useEffect, useState, type CSSProperties } from 'react';
import { useRuntime } from '../app/context';
import {
  CopyableText,
  IconButton,
  OpenInTerminalButton,
  PaneEmpty,
  StateDot,
} from '../components/common';
import { useCommandTerminal } from '../components/CommandTerminalNavigation';
import { t, tn } from '../i18n';
import { agentActivityText } from '../model/activity';
import { formatTokens } from '../model/format';
import { jobDot, sessionJobs } from '../model/jobs';
import { currentSession } from '../model/state';
import { elapsedText } from '../model/elapsed';
import type {
  DialogId,
  Job,
  WorkflowAgentRow,
  WorkflowRunRecord,
} from '../model/types';
import {
  jobRun,
  phaseAgents,
  sendPlace,
  workflowAgentDot,
} from '../model/workflows';
import { ModeButtons } from './mode-chrome';

/**
 * The background jobs mode: the commands Circle runs in the background for this
 * conversation, apart from the terminals the person opens. Running ones first, then the
 * finished, folded. A row opens to the command and the end of its output; a running
 * one can be stopped. A workflow's run is a job too: its row opens to how far the run
 * is, then its phases, each folding, with the agents of a phase as a subagent's rows. A
 * row there opens that agent's conversation in the subagents mode.
 */
export function JobsMode({
  selection,
  onDialog,
  onAgent,
}: {
  selection: string;
  onDialog: (dialog: DialogId, id?: string) => void;
  onAgent: (id: string | null) => void;
}) {
  const { snapshot } = useRuntime();
  const session = currentSession(snapshot);
  // A job has no terminal tab: to type into its command, its row opens that terminal
  const openTerminal = useCommandTerminal();
  const [terminalErrors, setTerminalErrors] = useState<Record<string, string>>(
    {},
  );
  const { running, ended } = sessionJobs(session.id, snapshot.jobs);
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(selection ? [selection] : []),
  );
  const [finishedOpen, setFinishedOpen] = useState(true);
  // A phase is open while it has agents running or waiting, until its heading says otherwise.
  const [phases, setPhases] = useState<Readonly<Record<string, boolean>>>({});
  const agentRow = (run: WorkflowRunRecord, agent: WorkflowAgentRow) => {
    const place = sendPlace(run, agent);
    const record = agent.agentId
      ? snapshot.agents.find((one) => one.id === agent.agentId)
      : undefined;
    const detail =
      agent.state === 'failed'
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
    const meta = [
      agent.elapsed ? elapsedText(agent.elapsed) : '',
      agent.tokens ? formatTokens(agent.tokens) : '',
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <button
        key={agent.index}
        type="button"
        className={`${AGENTS_PARTS.row} agent-row`}
        title={detail}
        disabled={!record}
        onClick={() => onAgent(agent.agentId ?? null)}
      >
        <i
          className={`${AGENTS_PARTS.dot} overview-dot`}
          data-state={workflowAgentDot(agent)}
          aria-hidden
        />
        <span className={`${AGENTS_PARTS.text} agent-row-text`}>
          <span className={`${AGENTS_PARTS.name} agent-row-name`}>
            {agent.label}
            {place ? ` #${place}` : ''}
          </span>
          <small className={AGENTS_PARTS.detail}>{detail}</small>
        </span>
        {meta && (
          <small className={`${AGENTS_PARTS.time} agent-row-time`}>
            {meta}
          </small>
        )}
      </button>
    );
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
      {run.phases.map((phase) => {
        const key = `${job.id}\n${phase.title}`;
        const shown = phases[key] ?? phase.running + phase.waiting > 0;
        const rows = phaseAgents(run, phase.title);
        return (
          <section className={AGENTS_PARTS.group} key={phase.title}>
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
                {phase.title || t('agents')} {phase.done}/{phase.total}
                {phase.failed > 0 &&
                  ` · ${tn(phase.failed, '{n} failed', '{n} failed')}`}
              </button>
            </h3>
            {shown && rows.map((agent) => agentRow(run, agent))}
          </section>
        );
      })}
    </>
  );
  // A job chosen elsewhere (the overview) opens here.
  useEffect(() => {
    if (!selection) return;
    setOpen((previous) => new Set(previous).add(selection));
    if (ended.some((job) => job.id === selection)) setFinishedOpen(true);
    // `ended` changes with every snapshot; only a new selection opens a card.
  }, [selection]);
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
            <span className={`${JOBS_PARTS.name} jobs-title`}>{job.title}</span>
            <span className={`${JOBS_PARTS.time} jobs-time`}>
              {run ? `${run.done}/${run.total} · ` : ''}
              {elapsedText(job.elapsed)}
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
            {run ? (
              workflow(job, run)
            ) : job.output ? (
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
  return (
    <section
      className={DRAWER_PARTS.mode}
      data-drawer-mode="jobs"
      aria-label={t('{title} panel', { title: t('background jobs') })}
    >
      <header className={`${drawerBarClass()} mode-toolbar`}>
        <span className={DRAWER_PARTS.barTitle}>{t('background jobs')}</span>
        <span className={`${DRAWER_PARTS.barEnd} mode-toolbar-end`}>
          <ModeButtons />
        </span>
      </header>
      {!running.length && !ended.length ? (
        <PaneEmpty
          icon={Activity}
          title={t('background jobs')}
          text={t('the commands Circle runs in the background')}
        />
      ) : (
        <div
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
    </section>
  );
}

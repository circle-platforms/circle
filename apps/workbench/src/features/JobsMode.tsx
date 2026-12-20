import {
  JOBS_PARTS,
  jobsListClass,
} from 'circle-design/components/background-tasks';
import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import { Activity, ChevronRight, Square } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useRuntime } from '../app/context';
import {
  CopyableText,
  IconButton,
  OpenInTerminalButton,
  PaneEmpty,
  StateDot,
} from '../components/common';
import { useCommandTerminal } from '../components/CommandTerminalNavigation';
import { t } from '../i18n';
import { jobDot, sessionJobs } from '../model/jobs';
import { currentSession } from '../model/state';
import { elapsedText } from '../model/elapsed';
import type { DialogId, Job } from '../model/types';
import { ModeButtons } from './mode-chrome';

/**
 * The background jobs mode: the commands Circle runs in the background for this
 * conversation, apart from the terminals the person opens. Running ones first, then the
 * finished, folded. A row opens to the command and the end of its output; a running
 * one can be stopped.
 */
export function JobsMode({
  selection,
  onDialog,
}: {
  selection: string;
  onDialog: (dialog: DialogId, id?: string) => void;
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
            {job.output ? (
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

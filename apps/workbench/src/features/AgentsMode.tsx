import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import { AGENTS_PARTS, agentsClass } from 'circle-design/components/agent-tree';
import { Bot } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useRuntime } from '../app/context';
import { PaneEmpty } from '../components/common';
import { t } from '../i18n';
import { agentActivityText, agentDot, isAgentActive } from '../model/activity';
import { elapsedText } from '../model/elapsed';
import { agentLabel, pendingFor, waitingText } from '../model/overview';
import { currentSession } from '../model/state';
import type { AgentRecord, DialogId, Interaction } from '../model/types';
import { agentGroups, runJobOf } from '../model/workflows';
import { AgentDetail } from './AgentDetail';
import { revealIn } from './Conversation';
import { ModeButtons } from './mode-chrome';

function Row({
  agent,
  selected,
  elapsed,
  asked,
  onSelect,
}: {
  agent: AgentRecord;
  selected: boolean;
  elapsed?: string;
  asked?: Interaction;
  onSelect: () => void;
}) {
  const label = agentLabel(agent);
  const waiting = !!asked;
  const live = asked
    ? waitingText(asked)
    : isAgentActive(agent) && agent.activity && agent.activity !== 'working'
      ? agentActivityText(agent)
      : '';
  const detail = live || label.detail;
  const tooltip = asked
    ? (asked.command ?? asked.tool ?? asked.title)
    : agentActivityText(agent);
  return (
    <button
      type="button"
      className={`${AGENTS_PARTS.row} agent-row`}
      aria-current={selected || undefined}
      title={tooltip}
      onClick={onSelect}
    >
      <i
        className={`${AGENTS_PARTS.dot} overview-dot`}
        data-state={agentDot(agent, waiting)}
        aria-hidden
      />
      <span className={`${AGENTS_PARTS.text} agent-row-text`}>
        <span
          className={`${AGENTS_PARTS.name} agent-row-name`}
          // A script may name its agent at any length
          title={agent.workflow && label.name}
        >
          {label.name}
        </span>
        {detail && <small className={AGENTS_PARTS.detail}>{detail}</small>}
      </span>
      {elapsed && (
        <small className={`${AGENTS_PARTS.time} agent-row-time`}>
          {elapsedText(elapsed)}
        </small>
      )}
    </button>
  );
}

/**
 * The conversation's subagents: a list of those working and those finished, and, when one
 * is opened, its own conversation beside the list. A request it waits on is answered in the
 * conversation it was sent from, so here it is only said. A workflow's agents are with their run, among the background
 * jobs. Those of a run that is not there any more, such as after Circle was started again, are here, under the run's
 * name and their phase.
 */
export function AgentsMode({
  selection,
  chosen,
  onSelect,
  onFile,
  onDialog,
}: {
  selection: string;
  /** What the drawer was last asked to show here, anew each time. */
  chosen?: object;
  onSelect: (id: string | null) => void;
  onFile: (path: string, line?: number, column?: number) => void;
  onDialog: (dialog: DialogId, selection?: string) => void;
}) {
  const { snapshot } = useRuntime();
  const session = currentSession(snapshot);
  const agents = snapshot.agents.filter(
    (agent) =>
      agent.sessionId === session.id &&
      !agent.task &&
      !runJobOf(agent, snapshot.jobs, snapshot.workflows),
  );
  const working = agents.filter(isAgentActive);
  const finished = agents.filter((agent) => !isAgentActive(agent));
  const selected = agents.find((agent) => agent.id === selection);
  const jobOf = (agent: AgentRecord) =>
    snapshot.jobs.find((job) => job.agentId === agent.id);
  // One opened from elsewhere, such as the overview, may be far down a long list. One picked in the list is under
  // the pointer already, and stays there.
  const rows = useRef<HTMLDivElement>(null);
  const picked = useRef('');
  useEffect(() => {
    const row = rows.current?.querySelector('[aria-current]');
    if (row && picked.current !== selected?.id) revealIn(rows.current!, row);
    picked.current = '';
  }, [selected?.id, chosen]);
  const list = (
    <div
      ref={rows}
      className={`${AGENTS_PARTS.list} agent-list`}
      role="list"
      aria-label={t('subagents')}
    >
      {!agents.length && (
        <PaneEmpty
          icon={Bot}
          title={t('subagents')}
          text={t('watch and control the running subagents')}
        />
      )}
      {[
        { state: t('running'), rows: working },
        { state: t('finished'), rows: finished },
      ]
        .flatMap(({ state, rows }) =>
          agentGroups(rows).map(({ key, place, agents }) => ({
            key: `${state}\n${key}`,
            title: place ? `${state} · ${place}` : state,
            rows: agents,
          })),
        )
        .map((group) => (
          <section className={AGENTS_PARTS.group} key={group.key}>
            <h3 className={AGENTS_PARTS.label}>{group.title}</h3>
            {group.rows.map((agent) => (
              <Row
                key={agent.id}
                agent={agent}
                selected={agent.id === selected?.id}
                elapsed={jobOf(agent)?.elapsed}
                asked={pendingFor(agent.id, snapshot.interactions)}
                onSelect={() => {
                  picked.current = agent.id;
                  onSelect(agent.id);
                }}
              />
            ))}
          </section>
        ))}
    </div>
  );
  // The list has the same header row as every other mode.
  if (!selected)
    return (
      <section
        className={`${agentsClass()} ${DRAWER_PARTS.mode}`}
        data-drawer-mode="subagents"
      >
        <header className={`${drawerBarClass()} mode-toolbar`}>
          <Bot size={14} aria-hidden />
          <span className={DRAWER_PARTS.barTitle}>{t('subagents')}</span>
          <span className={`${DRAWER_PARTS.barEnd} mode-toolbar-end`}>
            <ModeButtons />
          </span>
        </header>
        {list}
      </section>
    );
  const label = agentLabel(selected);
  const job = jobOf(selected);
  const stoppable =
    !!job && ['running', 'waiting'].includes(job.state) && !job.stopRequested;
  return (
    <section
      className={`${agentsClass({ detail: true })} ${DRAWER_PARTS.mode}`}
      data-drawer-mode="subagents"
    >
      <AgentDetail
        agent={selected}
        under={label.place || label.detail}
        {...(stoppable ? { onStop: () => onDialog('job-stop', job!.id) } : {})}
        onClose={() => onSelect(null)}
        onAgent={onSelect}
        onFile={onFile}
      />
      {list}
    </section>
  );
}

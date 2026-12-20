import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import { AGENTS_PARTS, agentsClass } from 'circle-design/components/agent-tree';
import { BASE } from 'circle-design/base';
import { Bot, Square, X } from 'lucide-react';
import { useMemo } from 'react';
import { useRuntime } from '../app/context';
import { IconButton, PaneEmpty } from '../components/common';
import { MessageView } from '../components/MessageView';
import { SourceNavigation } from '../components/SourceNavigation';
import { ToolGroup } from '../components/ToolGroup';
import { t } from '../i18n';
import { agentActivityText, agentDot, isAgentActive } from '../model/activity';
import { elapsedText } from '../model/elapsed';
import { agentLabel, pendingFor } from '../model/overview';
import { currentSession } from '../model/state';
import type { AgentRecord, DialogId, Interaction } from '../model/types';
import { groupMessages } from './Conversation';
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
    ? asked.kind === 'approval' || asked.kind === 'hooks'
      ? t('needs approval')
      : t('waiting for you')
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
        <span className={`${AGENTS_PARTS.name} agent-row-name`}>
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
 * conversation it was sent from, so here it is only said.
 */
export function AgentsMode({
  selection,
  onSelect,
  onFile,
  onDialog,
}: {
  selection: string;
  onSelect: (id: string | null) => void;
  onFile: (path: string, line?: number, column?: number) => void;
  onDialog: (dialog: DialogId, selection?: string) => void;
}) {
  const { snapshot } = useRuntime();
  const session = currentSession(snapshot);
  const agents = snapshot.agents.filter(
    (agent) => agent.sessionId === session.id && !agent.task,
  );
  const working = agents.filter(isAgentActive);
  const finished = agents.filter((agent) => !isAgentActive(agent));
  const selected = agents.find((agent) => agent.id === selection);
  const jobOf = (agent: AgentRecord) =>
    snapshot.jobs.find((job) => job.agentId === agent.id);
  const items = useMemo(
    () =>
      groupMessages(selected?.messages ?? [], {
        showThinking: session.showThinking,
      }),
    [selected?.messages, session.showThinking],
  );
  const list = (
    <div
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
        { title: t('running'), rows: working },
        { title: t('finished'), rows: finished },
      ]
        .filter((group) => group.rows.length)
        .map((group) => (
          <section className={AGENTS_PARTS.group} key={group.title}>
            <h3 className={AGENTS_PARTS.label}>{group.title}</h3>
            {group.rows.map((agent) => (
              <Row
                key={agent.id}
                agent={agent}
                selected={agent.id === selected?.id}
                elapsed={jobOf(agent)?.elapsed}
                asked={pendingFor(agent.id, snapshot.interactions)}
                onSelect={() => onSelect(agent.id)}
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
  const asked = pendingFor(selected.id, snapshot.interactions);
  return (
    <section
      className={`${agentsClass({ detail: true })} ${DRAWER_PARTS.mode}`}
      data-drawer-mode="subagents"
    >
      <SourceNavigation onFile={onFile}>
        <div className="agent-detail">
          <header className={`${drawerBarClass()} mode-toolbar`}>
            <Bot size={14} aria-hidden />
            <span className="agent-title">
              <span className={DRAWER_PARTS.barTitle}>{label.name}</span>
              {label.detail && (
                <small className={BASE.meta}>{label.detail}</small>
              )}
            </span>
            <span className={`${DRAWER_PARTS.barEnd} mode-toolbar-end`}>
              {stoppable && (
                <IconButton
                  label={t('stop subagent')}
                  onClick={() => onDialog('job-stop', job!.id)}
                >
                  <Square size={13} />
                </IconButton>
              )}
              <ModeButtons />
              <IconButton
                label={t('close subagent')}
                onClick={() => onSelect(null)}
              >
                <X size={14} />
              </IconButton>
            </span>
          </header>
          <div className={`${AGENTS_PARTS.transcript} agent-transcript`}>
            {items.map((item) =>
              item.kind === 'tools' ? (
                <ToolGroup
                  key={item.id}
                  rows={item.rows}
                  ownerSessionId={selected.id}
                  expanded={session.expandTools}
                  showThinking={session.showThinking}
                  onFile={onFile}
                  onAgent={onSelect}
                />
              ) : (
                <MessageView
                  key={item.message.id}
                  message={item.message}
                  showThinking={session.showThinking}
                />
              ),
            )}
            {asked && (
              <p className={`${AGENTS_PARTS.asking} agent-asking`}>
                {asked.command ?? asked.tool ?? asked.title}
              </p>
            )}
          </div>
        </div>
      </SourceNavigation>
      {list}
    </section>
  );
}

import { AGENTS_PARTS } from 'circle-design/components/agent-tree';
import { BASE } from 'circle-design/base';
import { DRAWER_PARTS, drawerBarClass } from 'circle-design/components/drawer';
import { SPLIT_PARTS } from 'circle-design/components/split-pane';
import { Bot, Square, X } from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useRuntime } from '../app/context';
import { IconButton } from '../components/common';
import { MessageView } from '../components/MessageView';
import { SourceNavigation } from '../components/SourceNavigation';
import { ToolGroup } from '../components/ToolGroup';
import { t } from '../i18n';
import { agentLabel, pendingFor, waitingText } from '../model/overview';
import { currentSession } from '../model/state';
import type { AgentRecord } from '../model/types';
import { groupMessages } from './Conversation';
import { ModeButtons } from './mode-chrome';

/**
 * A subagent that was opened: its name, where it belongs or what it was sent to do under it, its buttons, then its own
 * conversation. It stands beside the list it was opened from: the subagents, or a workflow's run among the background
 * jobs. A request it waits on is answered in the conversation it was sent from, so here it is only said.
 */
export function AgentDetail({
  agent,
  name = agentLabel(agent).name,
  under,
  closeButton: given,
  onStop,
  onClose,
  onAgent,
  onFile,
}: {
  agent: AgentRecord;
  /** What the list it was opened from calls it, when that is not its own name. */
  name?: string;
  /** The line under its name. */
  under?: ReactNode;
  /** ×, for a list that sends the keyboard there. */
  closeButton?: RefObject<HTMLButtonElement | null>;
  /** Asks to stop it; absent while it cannot be. */
  onStop?: () => void;
  onClose: () => void;
  /** Opens a subagent its conversation names. */
  onAgent: (id: string) => void;
  onFile: (path: string, line?: number, column?: number) => void;
}) {
  const { snapshot } = useRuntime();
  const session = currentSession(snapshot);
  const items = useMemo(
    () =>
      groupMessages(agent.messages ?? [], {
        showThinking: session.showThinking,
      }),
    [agent.messages, session.showThinking],
  );
  const asked = pendingFor(agent.id, snapshot.interactions);
  // The stop button goes when the agent has ended, by that button or by itself: a keyboard that was on it goes to ×
  const own = useRef<HTMLButtonElement>(null);
  const closeButton = given ?? own;
  const onStopButton = useRef(false);
  // Both act on the press when their tip shows, before the browser has given them the keyboard. They take it first, so that
  // a dialog knows where to give it back and a list knows that it was here.
  const pressed =
    (action: () => void) => (event: MouseEvent<HTMLButtonElement>) => {
      event.currentTarget.focus({ preventScroll: true });
      action();
    };
  const stoppable = !!onStop;
  useEffect(() => {
    if (!stoppable && onStopButton.current)
      closeButton.current?.focus({ preventScroll: true });
    onStopButton.current = false;
  }, [stoppable]);
  return (
    <SourceNavigation onFile={onFile}>
      <div className={`${SPLIT_PARTS.pane} agent-detail`}>
        <header className={`${drawerBarClass()} mode-toolbar`}>
          <Bot size={14} aria-hidden />
          <span className={`${AGENTS_PARTS.title} agent-title`}>
            <span className={DRAWER_PARTS.barTitle} title={name}>
              {name}
            </span>
            {under && (
              <small
                className={BASE.meta}
                title={typeof under === 'string' ? under : undefined}
              >
                {under}
              </small>
            )}
          </span>
          <span className={`${DRAWER_PARTS.barEnd} mode-toolbar-end`}>
            {onStop && (
              <IconButton
                label={t('stop subagent')}
                onClick={pressed(onStop)}
                onFocus={() => (onStopButton.current = true)}
                onBlur={(event) => {
                  // It keeps the keyboard while another application is in front
                  if (document.activeElement !== event.currentTarget)
                    onStopButton.current = false;
                }}
              >
                <Square size={13} />
              </IconButton>
            )}
            <ModeButtons />
            <IconButton
              ref={closeButton}
              label={t('close subagent')}
              onClick={pressed(onClose)}
            >
              <X size={14} />
            </IconButton>
          </span>
        </header>
        {/* Another agent's conversation starts at its own top */}
        <div
          key={agent.id}
          className={`${AGENTS_PARTS.transcript} agent-transcript`}
        >
          {items.map((item) =>
            item.kind === 'tools' ? (
              <ToolGroup
                key={item.id}
                rows={item.rows}
                ownerSessionId={agent.id}
                expanded={session.expandTools}
                showThinking={session.showThinking}
                onFile={onFile}
                onAgent={onAgent}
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
              {[
                waitingText(asked),
                asked.command ??
                  ([asked.tool, asked.target].filter(Boolean).join(' ') ||
                    asked.title),
              ].join(' · ')}
            </p>
          )}
        </div>
      </div>
    </SourceNavigation>
  );
}

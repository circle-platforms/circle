import {
  cleanThinking,
  thinkingHasBody,
  thinkingHeadline,
} from '../model/thinking';
import { Markdown } from './Markdown';
import {
  memo,
  useId,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { useSessionDisclosure } from '../model/presentation';
import { THINK_PARTS, thinkClass } from 'circle-design/components/thinking';
import {
  TOOLGROUP_PARTS,
  toolGroupClass,
} from 'circle-design/components/tool-group';
import { toolCallsClass } from 'circle-design/components/tool-call';
import { STREAM_PARTS } from 'circle-design/components/streaming';
import { DIFF_PARTS } from 'circle-design/components/diff';
import { Brain, ChevronRight } from 'lucide-react';
import type { Message, Session } from '../model/types';
import { toolSummary } from '../model/tool-summary';
import { TurnClock } from './TurnClock';
import {
  AgentToolLinks,
  mappedToolAgents,
  sameToolAgents,
  ToolMessage,
} from './ToolMessage';
import { useRuntimeSelector } from '../app/context';
import { currentSession } from '../model/state';
import { ImageThumb } from './ImageThumb';
import { locale, t, tn, useLocale } from '../i18n';
import '../features/conversation-requests.css';

export { toolSummary };

/**
 * Tool calls between two messages, folded to one line as Claude shows them; a click opens
 * the calls. While one runs the line names it, and a request that waits for you (the
 * children) shows under the line whether it is open or not.
 */
/**
 * One call has nothing to list, so opening its line opens the call. The first look
 * decides: a call that joins later must not close what is being read.
 */
function GroupCall({
  alone,
  expanded,
  ...call
}: ComponentProps<typeof ToolMessage> & { alone: boolean }) {
  const [opensAlone] = useState(alone);
  return <ToolMessage {...call} expanded={expanded || opensAlone} />;
}

interface ToolGroupProps {
  rows: Message[];
  ownerSessionId?: string;
  expanded: boolean;
  showThinking?: boolean;
  onFile: (path: string) => void;
  onAgent: (id: string) => void;
  /** The turn under way, when these are its latest tools: its clock goes on their row. */
  turn?: NonNullable<Session['turn']>;
  children?: ReactNode;
}
function ToolGroupRow({
  rows,
  ownerSessionId,
  expanded,
  showThinking = true,
  onFile,
  onAgent,
  turn,
  children,
}: ToolGroupProps) {
  useLocale();
  const tools = rows.flatMap((row) => (row.tool ? [row.tool] : []));
  // A call with no result in an old session stays 'unknown'; only these are live.
  const runningTool = tools.some((tool) => tool.status === 'running');
  const waiting = tools.some((tool) => tool.status === 'waiting');
  const busy = runningTool || waiting;
  const detailsId = useId();
  // These lines already say rejected or failed. The badge is for other tools.
  const failed = tools.filter(
    (tool) =>
      !tool.resultLine &&
      !tool.resultLineZh &&
      tool.status === 'error' &&
      ![
        'write_file',
        'edit_file',
        'apply_patch',
        'delete',
        'execute',
        'ls',
        'read_file',
        'glob',
        'grep',
        'lsp',
      ].includes(tool.name),
  ).length;
  const cancelled = tools.filter((tool) => tool.status === 'cancelled').length;
  const rejected = tools.filter((tool) => tool.status === 'rejected').length;
  const [open, setOpen] = useSessionDisclosure(
    'group:' + rows[0]?.id,
    expanded,
  );
  const summary = toolSummary(rows);
  // The way into a subagent stays in view however the line is folded.
  const agents = useRuntimeSelector(
    (snapshot) => [
      ...new Map(
        tools
          .flatMap((tool) =>
            mappedToolAgents(
              tool,
              snapshot.agents,
              ownerSessionId ?? currentSession(snapshot).id,
            ),
          )
          .map((agent) => [agent.id, agent]),
      ).values(),
    ],
    sameToolAgents,
  );
  const separator = locale() === 'zh-CN' ? '，' : ', ';
  const running = tools.find((tool) => tool.status === 'running');
  // A picture a tool brought back, such as the browser's screenshot, belongs to the
  // call that took it: the folded line only says how many there are.
  const shots = rows.flatMap((row) =>
    (row.attachments ?? []).filter((file) => file.kind === 'image'),
  );
  // Steps with only hidden thinking, or nothing at all, have nothing to show.
  if (
    !tools.length &&
    !turn &&
    !(showThinking && rows.some((row) => row.thinking))
  )
    return null;
  return (
    <div
      className={`${toolGroupClass()} tool-group`}
      data-state={
        waiting ? 'waiting' : busy ? 'running' : failed ? 'failed' : 'done'
      }
      data-busy={busy || undefined}
      data-waiting={waiting || undefined}
    >
      <button
        type="button"
        className={`${TOOLGROUP_PARTS.head} tool-summary`}
        aria-expanded={open}
        aria-controls={open ? detailsId : undefined}
        onClick={() => setOpen(!open)}
      >
        {waiting ? (
          <i
            className={`${TOOLGROUP_PARTS.wait} attention-dot`}
            aria-label={t('waiting for you')}
          />
        ) : runningTool || turn ? (
          <i className={TOOLGROUP_PARTS.spin} aria-hidden="true" />
        ) : null}
        <span className={`${TOOLGROUP_PARTS.sum} tool-summary-text`}>
          {summary.segments.map((segment, index) => (
            <span
              key={index}
              className={
                segment.failed ? `${TOOLGROUP_PARTS.fail} failed` : undefined
              }
            >
              {index > 0 && separator}
              {segment.text}
            </span>
          ))}
        </span>
        {(summary.added > 0 || summary.removed > 0) && (
          <span className={`${TOOLGROUP_PARTS.diff} diff-count`}>
            <span className={DIFF_PARTS.add}>+{summary.added}</span>
            <span className={DIFF_PARTS.del}>−{summary.removed}</span>
          </span>
        )}
        {failed > 0 && (
          <span className={`${TOOLGROUP_PARTS.fail} failed`}>
            {tn(failed, '{n} failed', '{n} failed')}
          </span>
        )}
        {cancelled > 0 && (
          <span className={TOOLGROUP_PARTS.note}>
            {tn(cancelled, '{n} cancelled', '{n} cancelled')}
          </span>
        )}
        {rejected > 0 && (
          <span className={TOOLGROUP_PARTS.note}>
            {tn(rejected, '{n} rejected', '{n} rejected')}
          </span>
        )}
        {running && !open && (
          <code className={`${TOOLGROUP_PARTS.run} tool-running`}>
            {String(
              running.input.command ??
                running.input.file_path ??
                running.input.description ??
                (running.name === 'websearch'
                  ? (running.progress ?? running.input.query)
                  : undefined) ??
                '',
            )}
          </code>
        )}
        {!open && shots.length > 0 && (
          <span className={`${TOOLGROUP_PARTS.note} tool-shots-count`}>
            {tn(shots.length, '{n} picture', '{n} pictures')}
          </span>
        )}
        {turn && <TurnClock turn={turn} className={TOOLGROUP_PARTS.clock} />}
        <ChevronRight
          size={14}
          className={TOOLGROUP_PARTS.chev}
          aria-hidden="true"
        />
      </button>
      {!open && agents.length > 0 && (
        <AgentToolLinks agents={agents} onAgent={onAgent} />
      )}
      {open && (
        <>
          {shots.length > 0 && (
            <div className={`${TOOLGROUP_PARTS.shots} tool-shots`}>
              {shots.map((shot) => (
                <ImageThumb key={shot.id} attachment={shot} />
              ))}
            </div>
          )}
          <div
            id={detailsId}
            className={`${TOOLGROUP_PARTS.list} tool-group-calls`}
          >
            {stackedCalls(rows, showThinking).map((part) =>
              part.thinking ? (
                <GroupThinking key={part.thinking.id} row={part.thinking} />
              ) : (
                <div
                  className={`${toolCallsClass({ stack: true })} tool-stack`}
                  key={part.calls[0]!.id}
                >
                  {part.calls.map((row) => (
                    <div key={row.id} data-message-id={row.id}>
                      <GroupCall
                        tool={row.tool!}
                        ownerSessionId={ownerSessionId}
                        alone={tools.length === 1}
                        expanded={expanded}
                        onAgent={onAgent}
                        onFile={onFile}
                      />
                    </div>
                  ))}
                </div>
              ),
            )}
          </div>
        </>
      )}
      {children}
    </div>
  );
}

/**
 * It renders when its rows change, not with each publication. The list of rows is built
 * again whenever the transcript changes; the rows in it are the same objects.
 */
export const ToolGroup = memo(
  ToolGroupRow,
  (one, other) =>
    one.rows.length === other.rows.length &&
    one.rows.every((row, index) => row === other.rows[index]) &&
    one.ownerSessionId === other.ownerSessionId &&
    one.expanded === other.expanded &&
    one.showThinking === other.showThinking &&
    one.onFile === other.onFile &&
    one.onAgent === other.onAgent &&
    one.turn === other.turn &&
    one.children === other.children,
);

/**
 * An opened line's rows as the person reads them: a step's thinking, then its calls stacked
 * in one frame. A step's thinking that does not show does not part the calls around it.
 */
export function stackedCalls(
  rows: readonly Message[],
  showThinking: boolean,
): (
  { thinking: Message; calls?: never } | { thinking?: never; calls: Message[] }
)[] {
  const parts: (
    | { thinking: Message; calls?: never }
    | { thinking?: never; calls: Message[] }
  )[] = [];
  for (const row of rows) {
    if (row.tool) {
      const last = parts.at(-1);
      if (last?.calls) last.calls.push(row);
      else parts.push({ calls: [row] });
    } else if (row.thinking && showThinking) parts.push({ thinking: row });
  }
  return parts;
}

function GroupThinking({ row }: { row: Message }) {
  const [open, setOpen] = useSessionDisclosure('thinking:' + row.id);
  const opens = thinkingHasBody(row.thinking);
  return (
    <details
      data-message-id={row.id}
      className={`${thinkClass()} thinking group-thinking`}
      open={opens && open}
      data-heading-only={opens ? undefined : true}
    >
      <summary
        onClick={(event) => {
          event.preventDefault();
          if (opens) setOpen(!open);
        }}
      >
        <ChevronRight
          size={12}
          className={`${THINK_PARTS.chev} thinking-chevron`}
          aria-hidden="true"
        />
        <Brain size={13} className={THINK_PARTS.icon} aria-hidden="true" />
        <span className={THINK_PARTS.label}>{t('thinking')}</span>
        <span className={`${THINK_PARTS.line} thinking-preview`}>
          {thinkingHeadline(row.thinking)}
        </span>
      </summary>
      {opens && (
        <div className={`${THINK_PARTS.body} thinking-body`}>
          <Markdown text={cleanThinking(row.thinking)} />
        </div>
      )}
    </details>
  );
}

/** The turn under way before its first tool: Circle's turning ring and the clock. */
export function TurnRow({ turn }: { turn: NonNullable<Session['turn']> }) {
  return (
    <div className={`${STREAM_PARTS.bar} turn-row`} data-busy>
      <span className={`${STREAM_PARTS.ring} turn-ring`} aria-hidden="true" />
      <TurnClock turn={turn} className={STREAM_PARTS.status} />
    </div>
  );
}

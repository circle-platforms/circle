import { linkClass } from 'circle-design/components/link';
import {
  TOOLCALL_PARTS,
  toolCallClass,
} from 'circle-design/components/tool-call';
import { useMemo, useState } from 'react';
import { structuredTextOutput } from '../model/tool-output';
import {
  useCommandTerminal,
  useUserShellTerminal,
} from './CommandTerminalNavigation';
import { useSessionDisclosure } from '../model/presentation';
import {
  Check,
  ChevronRight,
  FileDiff,
  Terminal,
  Users,
  FileText,
  Globe,
  SquareTerminal,
} from 'lucide-react';
import type { AgentRecord, ToolCall } from '../model/types';
import { agentState } from '../model/activity';
import { internalToolTitle } from '../model/tool-summary';
import { useRuntimeActions, useRuntimeSelector } from '../app/context';
import {
  DataBlock,
  OpenInTerminalButton,
  PathLink,
  RowActions,
  Status,
  TechDetails,
} from './common';
import { DiffBlock, DiffSummary } from './DiffBlock';
import { t } from '../i18n';
import { relativePath } from '../model/format';
import { elapsedText } from '../model/elapsed';
import { currentSession } from '../model/state';
import { sessionChangeRows } from '../model/changes';
import { relativeTo } from '../model/overview';
import { useSources } from './SourceNavigation';
import type { Attachment } from '../model/types';
import { hasToolInput } from '../model/browser';
import { withoutHookLines } from '../../../../src/hook_display';
import {
  isKnowledgeTool,
  knowledgeToolResult,
  knowledgeToolTarget,
  knowledgeToolTitle,
} from '../model/knowledge-tools';
const AGENT_TOOLS = new Set([
  'task',
  'native_tasks_enqueue',
  'native_tasks_propose',
  'native_tasks_adopt_proposal',
  'native_tasks_analyze',
  'native_tasks_list',
  'native_tasks_wait',
  'native_tasks_events',
  'native_tasks_cancel',
  'native_tasks_retry',
  'native_tasks_artifacts',
]);
export function agentToolTitle(name: string): string {
  if (name === 'native_tasks_enqueue' || name === 'native_tasks_adopt_proposal')
    return t('schedule agents');
  if (name === 'native_tasks_propose') return t('propose follow-up tasks');
  if (name === 'native_tasks_analyze') return t('schedule read-only agents');
  if (
    name === 'native_tasks_list' ||
    name === 'native_tasks_wait' ||
    name === 'native_tasks_events'
  )
    return t('agent progress');
  if (name === 'native_tasks_cancel') return t('cancel agent task');
  if (name === 'native_tasks_retry') return t('retry agent task');
  if (name === 'native_tasks_artifacts') return t('agent artifacts');
  return internalToolTitle(name) ?? name;
}
/** Only trusted projected IDs can create child navigation; tool output remains evidence. */
export function mappedToolAgents(
  tool: ToolCall,
  agents: AgentRecord[],
  ownerSessionId: string,
): AgentRecord[] {
  // A proposal is informational; it does not create or adopt child executions.
  if (tool.name === 'native_tasks_propose') return [];
  const ids = new Set([
    ...(tool.agentIds ?? []),
    ...(tool.agentId ? [tool.agentId] : []),
  ]);
  if (!ids.size) return [];
  return agents.filter(
    (agent) => agent.sessionId === ownerSessionId && ids.has(agent.id),
  );
}
/** Whether two lists read the same in AgentToolLinks: rows are rebuilt each publication. */
export function sameToolAgents(one: AgentRecord[], other: AgentRecord[]) {
  return (
    one.length === other.length &&
    one.every((agent, index) => {
      const next = other[index]!;
      return (
        agent.id === next.id &&
        agent.name === next.name &&
        agentState(agent) === agentState(next)
      );
    })
  );
}
export function AgentToolLinks({
  agents,
  onAgent,
}: {
  agents: AgentRecord[];
  onAgent: (id: string) => void;
}) {
  return (
    <div className={`${TOOLCALL_PARTS.agents} tool-agent-links`}>
      {agents.map((agent) => (
        <button
          type="button"
          className={TOOLCALL_PARTS.agent}
          key={agent.id}
          onClick={() => onAgent(agent.id)}
        >
          <Users size={12} aria-hidden />
          <span>{agent.name}</span>
          <Status value={agentState(agent)} />
        </button>
      ))}
    </div>
  );
}

/** The state the design library draws a call in; a call that finished has none. */
function toolCallState(status: ToolCall['status']) {
  return status === 'success'
    ? undefined
    : status === 'error'
      ? 'failed'
      : status;
}

const SEARCH_QUOTA = 'Native search unavailable: search quota exceeded';
const SEARCH_PROVIDER = 'Provider: DuckDuckGo';
/** The provider line and its quota error, in the interface language. The stored text stays English. */
export function shownToolOutput(text: string): string {
  return (
    withoutHookLines(text)
      .replaceAll(SEARCH_PROVIDER, t(SEARCH_PROVIDER))
      .replaceAll(SEARCH_QUOTA, t(SEARCH_QUOTA))
      .replaceAll('Hook denied this call:', t('Hook denied this call:'))
      .replaceAll(
        'Hook asked before this call:',
        t('Hook asked before this call:'),
      )
      .replaceAll('Hook allowed this call.', t('Hook allowed this call.'))
      .replaceAll('Hook session_start output:', t('Hook session_start output:'))
      .replace(/Hook output \(([^)]+)\):/g, (_match, name: string) =>
        t('Hook output ({name}):', { name }),
      )
      // What a rewrite changed is the model's alone (`withoutHookLines`); a rewrite that could not run says why
      .replace(
        /Hook changed this call's input \(([^)]+)\), and it cannot run:/g,
        (_match, name: string) =>
          t("Hook changed this call's input ({name}), and it cannot run:", {
            name,
          }),
      )
  );
}
interface ToolMessageProps {
  tool: ToolCall;
  ownerSessionId?: string;
  userShellId?: string;
  expanded: boolean;
  onFile: (path: string) => void;
  onAgent: (id: string) => void;
}
export function ToolMessage(props: ToolMessageProps) {
  return isKnowledgeTool(props.tool.name) ? (
    <KnowledgeToolMessage tool={props.tool} expanded={props.expanded} />
  ) : (
    <GenericToolMessage {...props} />
  );
}
/**
 * A knowledge or memory call: the tool list's title, the item it is about and what it
 * came to, in words. Its arguments and response are the technical details, folded.
 */
function KnowledgeToolMessage({
  tool,
  expanded,
}: Pick<ToolMessageProps, 'tool' | 'expanded'>) {
  const [open, setOpen] = useSessionDisclosure('tool:' + tool.id, expanded);
  const shownOutput = shownToolOutput(tool.output);
  const target = knowledgeToolTarget(tool.name, tool.input, tool.output);
  const result = knowledgeToolResult(tool.name, tool.output, tool.status);
  const live = ['running', 'waiting'].includes(tool.status);
  return (
    <div
      className={`${toolCallClass()} tool-call tool-${tool.status}`}
      data-state={toolCallState(tool.status)}
      data-knowledge-tool
    >
      <div
        className={`${TOOLCALL_PARTS.row} tool-row`}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('button')) setOpen(!open);
        }}
      >
        <button
          type="button"
          className={`${TOOLCALL_PARTS.head} tool-head`}
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          <FileText size={14} className={TOOLCALL_PARTS.icon} aria-hidden />
          <span className={TOOLCALL_PARTS.verb} title={tool.name}>
            {knowledgeToolTitle(tool.name)}
          </span>
        </button>
        <span className={`${TOOLCALL_PARTS.obj} tool-target`}>{target}</span>
        <span className={`${TOOLCALL_PARTS.end} tool-row-end`}>
          {result && (
            <span className={`${TOOLCALL_PARTS.meta} tool-diff-summary`}>
              {result}
            </span>
          )}
          <span className={`${TOOLCALL_PARTS.time} tool-time`}>
            {tool.elapsed && elapsedText(tool.elapsed)}
          </span>
          {tool.status === 'success' ? (
            <Check size={13} className={TOOLCALL_PARTS.done} />
          ) : (
            <Status value={tool.status} />
          )}
          <ChevronRight size={14} className={TOOLCALL_PARTS.chev} aria-hidden />
        </span>
      </div>
      {open && (
        <div className={`${TOOLCALL_PARTS.body} tool-content`}>
          {!shownOutput.trim() && (
            <p className={`${TOOLCALL_PARTS.meta} tool-empty`}>
              {live ? t('no output yet') : t('no output')}
            </p>
          )}
          <TechDetails
            className="context-source"
            summary={t('technical details')}
          >
            {hasToolInput(tool.input) && (
              <DataBlock title={t('arguments')} value={tool.input} />
            )}
            {shownOutput.trim() && (
              <DataBlock
                title={t('output')}
                value={shownOutput}
                copyLabel={t('copy tool output')}
              />
            )}
          </TechDetails>
        </div>
      )}
    </div>
  );
}
function GenericToolMessage({
  tool,
  ownerSessionId,
  userShellId,
  expanded,
  onFile,
  onAgent,
}: ToolMessageProps) {
  const sources = useSources();
  const openCommandTerminal = useCommandTerminal();
  const openUserShellTerminal = useUserShellTerminal();
  const [terminalError, setTerminalError] = useState('');
  const attachments =
    (tool as ToolCall & { attachments?: Attachment[] }).attachments ?? [];
  const [open, setOpen] = useSessionDisclosure('tool:' + tool.id, expanded);
  const [inputOpen, setInputOpen] = useSessionDisclosure(
    'tool-input:' + tool.id,
  );
  const textOutput = useMemo(
    () => structuredTextOutput(withoutHookLines(tool.output)),
    [tool.output],
  );
  // A command's terminal opens from the right end of the head; each block of text copies itself
  const canOpenTerminal =
    (tool.name === 'execute' && !!openCommandTerminal) ||
    (!!userShellId && !!openUserShellTerminal);
  const { runtime } = useRuntimeActions();
  const childAgents = useRuntimeSelector(
    (snapshot) =>
      mappedToolAgents(
        tool,
        snapshot.agents,
        ownerSessionId ?? currentSession(snapshot).id,
      ),
    sameToolAgents,
  );
  const root = useRuntimeSelector(
    (snapshot) =>
      snapshot.workspaces.find(
        (workspace) => workspace.id === currentSession(snapshot).workspaceId,
      )?.path,
  );
  const Icon = AGENT_TOOLS.has(tool.name)
    ? Users
    : ['execute', '!', '!!'].includes(tool.name)
      ? Terminal
      : tool.name.startsWith('browser_')
        ? Globe
        : tool.name.startsWith('terminal_')
          ? SquareTerminal
          : tool.diff || tool.before !== undefined
            ? FileDiff
            : FileText;
  const isCommand = ['execute', '!', '!!'].includes(tool.name);
  // A command reads as its command line, above what it printed.
  const commandLine =
    isCommand && typeof tool.input.command === 'string'
      ? tool.input.command
      : undefined;
  const shownOutput = shownToolOutput(tool.output);
  const live = ['running', 'waiting'].includes(tool.status);
  // A file change that happened shows its diff under the call; a waiting one shows it in
  // the request below, and one that failed changed nothing.
  const diff = tool.diff && tool.status === 'success' ? tool.diff : undefined;
  const target = relativePath(
    String(
      tool.input.file_path ??
        tool.input.path ??
        (isCommand ? tool.input.description : undefined) ??
        tool.input.command ??
        tool.input.description ??
        tool.input.query ??
        tool.input.pattern ??
        tool.input.url ??
        tool.input.element ??
        tool.input.key ??
        '',
    ),
    root,
  );
  // A file the call changed opens at its difference while the session's changes still
  // hold it; any other opens as the file.
  const openPath = () => {
    const path = tool.filePath!;
    if (diff && sources?.openChange) {
      const snapshot = runtime.getSnapshot();
      const session = currentSession(snapshot);
      const workspace = snapshot.workspaces.find(
        (item) => item.id === session.workspaceId,
      )?.path;
      const relative = relativeTo(path, workspace);
      const change = sessionChangeRows(session.changes, workspace).find(
        (row) => row.path === relative,
      );
      if (change) return sources.openChange(change.path);
    }
    onFile(path);
  };
  return (
    <div
      className={`${toolCallClass()} tool-call tool-${tool.status}`}
      data-state={toolCallState(tool.status)}
    >
      {/* The row opens and folds the call; its file opens by its own name */}
      <div
        className={`${TOOLCALL_PARTS.row} tool-row`}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('button')) setOpen(!open);
        }}
      >
        <button
          type="button"
          className={`${TOOLCALL_PARTS.head} tool-head`}
          onClick={() => setOpen(!open)}
          aria-expanded={open}
        >
          <Icon size={14} className={TOOLCALL_PARTS.icon} aria-hidden />
          <code className={TOOLCALL_PARTS.verb} title={tool.name}>
            {(tool.resultLine || tool.resultLineZh) &&
            tool.name.startsWith('mcp__')
              ? tool.name.split('__').at(-1)
              : agentToolTitle(tool.name)}
          </code>
        </button>
        {tool.filePath ? (
          <PathLink
            className={`${TOOLCALL_PARTS.obj} tool-target`}
            path={tool.filePath}
            onOpen={openPath}
          >
            {target}
          </PathLink>
        ) : (
          <span className={`${TOOLCALL_PARTS.obj} tool-target`}>{target}</span>
        )}
        <span className={`${TOOLCALL_PARTS.end} tool-row-end`}>
          {live && tool.progress && (
            <span
              className={`${TOOLCALL_PARTS.meta} tool-progress`}
              title={tool.progress}
            >
              {tool.progress}
            </span>
          )}
          {diff && (
            <span className={`${TOOLCALL_PARTS.diff} tool-diff-summary`}>
              <DiffSummary text={diff.summary} />
            </span>
          )}
          <span className={`${TOOLCALL_PARTS.time} tool-time`}>
            {tool.elapsed && elapsedText(tool.elapsed)}
          </span>
          {tool.status === 'success' ? (
            <Check size={13} className={TOOLCALL_PARTS.done} />
          ) : (
            <Status value={tool.status} />
          )}
          <ChevronRight size={14} className={TOOLCALL_PARTS.chev} aria-hidden />
        </span>
        {open && canOpenTerminal && (
          <RowActions>
            <OpenInTerminalButton
              className={TOOLCALL_PARTS.act}
              open={(trigger) => {
                const source =
                  ownerSessionId ?? currentSession(runtime.getSnapshot()).id;
                return userShellId
                  ? openUserShellTerminal!(source, userShellId, trigger)
                  : openCommandTerminal!(source, tool.id, trigger);
              }}
              onError={setTerminalError}
            />
          </RowActions>
        )}
      </div>
      {diff && !open && (
        <div className={`${TOOLCALL_PARTS.peek} tool-diff`}>
          <DiffBlock diff={diff} compact header={false} />
        </div>
      )}
      {childAgents.length > 0 && (
        <AgentToolLinks agents={childAgents} onAgent={onAgent} />
      )}
      {open && (
        <div className={`${TOOLCALL_PARTS.body} tool-content`}>
          {diff && <DiffBlock diff={diff} header={false} />}
          {terminalError && <p role="alert">{terminalError}</p>}
          {commandLine && (
            <DataBlock
              title={t('command')}
              value={`$ ${commandLine}`}
              copy={commandLine}
              copyLabel={t('copy command')}
            />
          )}
          {textOutput ? (
            <>
              <DataBlock
                className="tool-text-preview"
                title={t('output')}
                value={textOutput.preview}
                tabIndex={0}
                wrap={false}
                copy={textOutput.text}
                copyLabel={t('copy text output')}
              />
              {/* The response as the tool returned it, folded: the text above is what it says. */}
              <TechDetails
                className="context-source"
                summary={t('full response')}
              >
                <DataBlock
                  title={t('full response')}
                  value={shownOutput}
                  copyLabel={t('copy tool output')}
                />
              </TechDetails>
            </>
          ) : shownOutput.trim() ? (
            <DataBlock
              title={t('output')}
              value={shownOutput}
              copyLabel={t('copy tool output')}
            />
          ) : (
            <p className={`${TOOLCALL_PARTS.meta} tool-empty`}>
              {live ? t('no output yet') : t('no output')}
            </p>
          )}
          {!commandLine && hasToolInput(tool.input) && (
            <TechDetails
              className="context-source tool-input"
              open={inputOpen}
              onSummaryClick={(event) => {
                event.preventDefault();
                setInputOpen(!inputOpen);
              }}
              summary={t('arguments')}
            >
              <DataBlock title={t('arguments')} value={tool.input} />
            </TechDetails>
          )}
          {attachments.length > 0 && (
            <div className="message-attachments">
              {attachments.map((attachment) => (
                <button
                  type="button"
                  className={linkClass({ quiet: true, size: 'sm' })}
                  key={attachment.id}
                  onClick={() => sources?.openAttachment(attachment)}
                >
                  {attachment.name}
                </button>
              ))}
            </div>
          )}
          {runtime.mode !== 'live' && (
            <div className={`${TOOLCALL_PARTS.meta} tool-meta`}>
              {tool.id} · {t('sample record')}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

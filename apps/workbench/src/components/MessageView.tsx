import { PLAN_PARTS } from 'circle-design/components/plan';
import { STREAM_PARTS } from 'circle-design/components/streaming';
import { THINK_PARTS, thinkClass } from 'circle-design/components/thinking';
import { tagClass } from 'circle-design/components/tag';
import { MSG_PARTS, msgClass } from 'circle-design/components/user-message';
import { REPLY_PARTS, replyClass } from 'circle-design/components/response';
import { BASE } from 'circle-design/base';
import {
  describeFailureCause,
  formatRuntimeNotice,
} from '../model/runtime-notice';
import { pickIndexedLine } from '../model/indexed-line';
import { FailureRow } from './FailureRow';
import { CompactionOutcome } from '../features/CompactionStatus';
import { Brain, ChevronRight } from 'lucide-react';
import type { Message } from '../model/types';
import { elapsedText } from '../model/elapsed';
import { formatBusyElapsed } from '../model/format';
import { fullTime, shownTime } from '../model/time';
import { Button, CopyButton, FileChip, TechDetails } from './common';
import {
  cleanThinking,
  thinkingHasBody,
  thinkingHeadline,
} from '../model/thinking';
import { Markdown } from './Markdown';
import { t, useLocale } from '../i18n';
import { useSources } from './SourceNavigation';
import { memo, type ReactNode } from 'react';
import { interruptedLabel } from '../model/completion';
import { useSessionDisclosure } from '../model/presentation';
import { ToolMessage } from './ToolMessage';
import { formatUsdAmount } from '../../../../src/pricing.ts';

/**
 * Hand-back and runtime notices are stored in English and shown in the interface language.
 * A tab the person named is called by that name, which is not translated.
 */
export function shownMessageText(message: Message): string {
  if (message.role === 'notice' && message.hookNotice)
    return formatRuntimeNotice(message);
  const { role, text } = message;
  if (role !== 'user') return text;
  const gave = /^the user gave terminal (\d+) back$/.exec(text);
  if (gave) return t('the user gave terminal {n} back', { n: gave[1] ?? '' });
  const named = /^the user gave “(.+)” back$/.exec(text);
  return named
    ? t('the user gave “{name}” back', { name: named[1] ?? '' })
    : text;
}

/**
 * A message as Claude shows one: yours in a bubble on the right, Circle's as plain text
 * with its thinking folded. The time, the usage and a copy button sit on one row under it.
 * It renders when the message changes, not with each publication.
 */
export const MessageView = memo(function MessageView({
  message,
  showThinking,
  interim,
  footer,
  onAttachment,
}: {
  message: Message;
  showThinking: boolean;
  /** Words on the way to more work: they read with what follows, the row shows on hover. */
  interim?: boolean;
  /** An action for the turn that ends here, on the row of its time and usage. */
  footer?: ReactNode;
  /** Used where no preview window is provided. */
  onAttachment?: () => void;
  /** Today, so that a time written as today's gains its date after midnight. */
  day?: string;
}) {
  useLocale();
  const sources = useSources();
  const [thinkingOpen, setThinkingOpen] = useSessionDisclosure(
    'thinking:' + message.id,
  );
  const preview = thinkingHeadline(message.thinking);
  const opens = thinkingHasBody(message.thinking);
  // The person's words are the design library's message; Circle's are its reply.
  const mine = message.role === 'user';
  return (
    <article
      className={`${
        mine ? msgClass({ shell: !!message.shell }) : replyClass({ interim })
      } message ${message.role}`}
      data-interim={interim || undefined}
    >
      {message.thinking && showThinking && (
        <details
          className={`${thinkClass()} thinking`}
          open={opens && thinkingOpen}
          data-heading-only={opens ? undefined : true}
        >
          <summary
            onClick={(event) => {
              event.preventDefault();
              // Headings alone have nothing more to show.
              if (opens) setThinkingOpen(!thinkingOpen);
            }}
          >
            <ChevronRight
              size={12}
              className={`${THINK_PARTS.chev} thinking-chevron`}
              aria-hidden="true"
            />
            <Brain size={13} className={THINK_PARTS.icon} aria-hidden="true" />
            <span className={THINK_PARTS.label}>
              {message.thinkingSeconds === undefined
                ? t('thinking')
                : t('thinking {time}', {
                    time: elapsedText(
                      formatBusyElapsed(message.thinkingSeconds),
                    ),
                  })}
            </span>
            <span className={`${THINK_PARTS.line} thinking-preview`}>
              {preview}
            </span>
          </summary>
          {opens && (
            <div className={`${THINK_PARTS.body} thinking-body`}>
              <Markdown text={cleanThinking(message.thinking)} />
            </div>
          )}
        </details>
      )}
      {(message.shell ||
        message.text.trim() ||
        message.attachments?.length) && (
        <div
          className={
            mine
              ? `${MSG_PARTS.bubble} bubble`
              : `${REPLY_PARTS.body} message-body`
          }
        >
          {message.shell ? (
            <>
              <ToolMessage
                tool={{
                  id: 'human-' + (message.shell.id ?? message.id),
                  name: message.shell.quiet ? '!!' : '!',
                  input: { command: message.shell.command },
                  output: message.shell.output,
                  status:
                    message.shell.status === 'done'
                      ? 'success'
                      : message.shell.status === 'error'
                        ? 'error'
                        : message.shell.status === 'stopped'
                          ? 'cancelled'
                          : 'running',
                }}
                ownerSessionId={message.shell.sourceSessionId}
                userShellId={
                  message.shell.interactive ? message.shell.id : undefined
                }
                expanded
                onFile={(path) => sources?.openFile(path)}
                onAgent={() => {}}
              />
              {message.shell.exitCode !== undefined && (
                <div className={MSG_PARTS.exit}>
                  {t('exit {code}', { code: message.shell.exitCode })}
                </div>
              )}
            </>
          ) : (
            <Markdown text={shownMessageText(message)} />
          )}
          {message.attachments?.length ? (
            <div className={`${MSG_PARTS.atts} message-attachments`}>
              {message.attachments.map((file) => (
                <FileChip
                  key={file.id}
                  name={file.name}
                  size="sm"
                  onClick={() =>
                    sources ? sources.openAttachment(file) : onAttachment?.()
                  }
                />
              ))}
            </div>
          ) : null}
        </div>
      )}
      <div
        className={`${mine ? MSG_PARTS.foot : REPLY_PARTS.foot} message-meta`}
      >
        {message.label && (
          <span className={tagClass({ size: 'sm' })}>{message.label}</span>
        )}
        {shownTime(message.at) ? (
          <time
            className={BASE.time}
            dateTime={fullTime(message.at) && message.at}
            title={fullTime(message.at)}
          >
            {shownTime(message.at)}
          </time>
        ) : null}
        {message.usage && (
          <footer className={REPLY_PARTS.usage} data-testid="turn-summary">
            {usageText(message.usage)}
          </footer>
        )}
        {message.text && (
          <CopyButton text={message.text} label={t('copy message')} xs />
        )}
        {footer}
      </div>
      {message.interrupted && (
        <p className={`${REPLY_PARTS.stopped} transcript-notice`}>
          {interruptedLabel()}
        </p>
      )}
    </article>
  );
});

const usageText = (usage: NonNullable<Message['usage']>) =>
  [
    elapsedText(usage.elapsed),
    `↑ ${usage.unreported && !usage.input ? t('N/A') : usage.input.toLocaleString() + (usage.unreported ? '+' : '')}`,
    `↓ ${usage.unreported && !usage.output ? t('N/A') : usage.output.toLocaleString() + (usage.unreported ? '+' : '')}`,
    usage.cost === undefined
      ? ''
      : usage.cost === null || !Number.isFinite(usage.cost)
        ? t('cost N/A')
        : formatUsdAmount(usage.cost, usage.estimated === true),
  ]
    .filter(Boolean)
    .join(' · ');

/** Only controller-owned failure identities are errors; quoted error text is ordinary content. */
export function RuntimeNotice({
  message,
  onConnection,
  onContinue,
  continuing,
}: {
  message: Message;
  /** Opens the connection's settings; none once the conversation went on past this line. */
  onConnection?: () => void;
  /** Goes on with the turn this line stopped; none when it cannot. */
  onContinue?: () => void;
  /** The turn was asked to go on and has not started yet. */
  continuing?: boolean;
}) {
  const line = pickIndexedLine(message.resultLine, message.resultLineZh);
  const failed = message.id.startsWith('failure-') || message.completionFailure;
  if (line && (!failed || message.compaction))
    return (
      <TechDetails summary={line}>
        <RuntimeNotice
          message={{
            ...message,
            resultLine: undefined,
            resultLineZh: undefined,
          }}
        />
      </TechDetails>
    );
  // A compaction's outcome sits on the line where it ran
  if (message.compaction && message.compaction.status !== 'running')
    return <CompactionOutcome state={message.compaction} text={message.text} />;
  // A failed turn, as it happened or as restored from the history, is one failure line
  if (!failed)
    return (
      <div
        className={`${message.planCompleted === undefined ? STREAM_PARTS.note : PLAN_PARTS.done} transcript-notice`}
      >
        {message.planCompleted === undefined
          ? formatRuntimeNotice(message)
          : t('plan completed · {n} steps', { n: message.planCompleted })}
      </div>
    );
  // The cause in the interface language on the line; folded under it, what the endpoint said
  const [cause, ...said] = message.text.split('\n');
  const rawCause = cause ?? '';
  const stripped = rawCause.replace(/^✖\s*/, '');
  const guidance = describeFailureCause(message.failureCause);
  const rest = said.join('\n').trim();
  const detail = guidance
    ? [stripped, rest].filter(Boolean).join('\n') || undefined
    : rest || undefined;
  // The settings are offered where they can be the cure: a key, a balance or a way to the
  // endpoint, not a plan's limit nor a request the endpoint refused
  const connection =
    message.failureCause && message.failureCause !== 'rate_limit'
      ? onConnection
      : undefined;
  return (
    <FailureRow
      label={t('action failed')}
      cause={line ?? (guidance ? `✖ ${guidance.headline}` : rawCause)}
      detail={
        line
          ? [message.text, guidance?.note].filter(Boolean).join('\n')
          : detail
      }
      copy={message.text}
      note={line ? undefined : guidance?.note}
      actions={
        (onContinue || connection) && (
          <>
            {onContinue && (
              <Button onClick={onContinue} disabled={continuing}>
                {t('resume conversation')}
              </Button>
            )}
            {connection && (
              <Button onClick={connection}>{t('review connection')}</Button>
            )}
          </>
        )
      }
    />
  );
}

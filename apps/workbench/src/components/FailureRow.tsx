import { STREAM_PARTS, streamClass } from 'circle-design/components/streaming';
import { ChevronRight } from 'lucide-react';
import { useId, useState, type ReactNode } from 'react';
import { t } from '../i18n';
import { textParts } from '../model/text-links';
import { CopyButton, IconButton } from './common';

/** Text as it is, its `https` addresses opened in the system's browser. */
export function LinkedText({
  text,
  className,
}: {
  text: string;
  /** The look of the addresses, where the text around them gives none. */
  className?: string;
}) {
  return (
    <>
      {textParts(text).map((part, index) =>
        part.href ? (
          <a
            key={index}
            className={className}
            href={part.href}
            target="_blank"
            rel="noreferrer"
          >
            {part.text}
          </a>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

/**
 * A failure in the conversation as a line of its own, as tool lines are: the cause in red,
 * whole, its details copied from the line's end. Under it what to check and what can be done,
 * where the failure has either. What the endpoint or the runtime said beyond the cause is the
 * one thing folded, and the arrow is there only for it. A turn that failed and a command the
 * window asked use the same line.
 */
export function FailureRow({
  label,
  cause,
  detail,
  copy,
  note,
  actions,
  testId,
}: {
  /** The alert's name. */
  label: string;
  /** The line that says what failed, in the interface language. */
  cause: string;
  /** What the endpoint or the runtime said, as sent; not the cause again. */
  detail?: string;
  /** What the copy button copies: the cause and the details. */
  copy: string;
  note?: string;
  actions?: ReactNode;
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const said = useId();
  return (
    // The design library's failed line. Its text is not a button, so that it can be selected and its addresses opened
    <section
      className={`${streamClass()} line-row failure-row`}
      data-state="error"
      role="alert"
      // The buttons come a moment after the words, once the turn has ended: the words are not read again for them
      aria-atomic={false}
      aria-label={label}
      data-testid={testId}
      data-open={(detail && open) || undefined}
    >
      <div className={STREAM_PARTS.fail}>
        <div className={STREAM_PARTS.failLine}>
          <p className={`${STREAM_PARTS.cause} runtime-failure-cause`}>
            <LinkedText text={cause} />
          </p>
          {detail && (
            <IconButton
              label={t('error details')}
              className="failure-summary"
              aria-expanded={open}
              aria-controls={open ? said : undefined}
              onClick={() => setOpen(!open)}
            >
              <ChevronRight
                size={13}
                className={STREAM_PARTS.chev}
                aria-hidden="true"
              />
            </IconButton>
          )}
        </div>
        {((detail && open) || note || actions) && (
          <div className={`${STREAM_PARTS.failBody} failure-row-body`}>
            {detail && open && (
              <pre
                id={said}
                className={`${STREAM_PARTS.detail} failure-row-detail`}
              >
                <LinkedText text={detail} />
              </pre>
            )}
            {note && <p className={STREAM_PARTS.hint}>{note}</p>}
            {actions && (
              <div className={`${STREAM_PARTS.acts} runtime-failure-actions`}>
                {actions}
              </div>
            )}
          </div>
        )}
      </div>
      <span className={STREAM_PARTS.copy}>
        <CopyButton text={copy} label={t('copy error details')} />
      </span>
    </section>
  );
}

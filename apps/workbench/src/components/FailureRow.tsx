import { STREAM_PARTS, streamClass } from 'circle-design/components/streaming';
import { ChevronRight } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { t } from '../i18n';
import { CopyButton } from './common';

/**
 * A failure in the conversation as a line of its own, as tool lines are: the cause in red,
 * its details copied from the line's end. Opened, the line shows what the endpoint or the
 * runtime said in its own words, what to check, and what can be done next. A turn that
 * failed and a command the window asked use the same line.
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
  /** The one line that says what failed, in the interface language. */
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
  return (
    <section
      className="line-row failure-row"
      role="alert"
      aria-label={label}
      data-testid={testId}
      data-open={open || undefined}
    >
      {/* The design library's failed line: the cause, opened by its head; its copy beside it */}
      <div className={`${streamClass()} failure-row-head`} data-state="error">
        <div className={STREAM_PARTS.fail}>
          <button
            type="button"
            className={`${STREAM_PARTS.failHead} failure-summary`}
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            <span className={`${STREAM_PARTS.cause} runtime-failure-cause`}>
              {cause}
            </span>
            <ChevronRight
              size={13}
              className={STREAM_PARTS.chev}
              aria-hidden="true"
            />
          </button>
          {open && (
            <div className={`${STREAM_PARTS.failBody} failure-row-body`}>
              {detail && (
                <pre className={`${STREAM_PARTS.detail} failure-row-detail`}>
                  {detail}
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
      </div>
    </section>
  );
}

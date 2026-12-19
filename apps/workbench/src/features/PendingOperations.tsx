import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import { SECTION_PARTS, sectionClass } from 'circle-design/components/section';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { BASE } from 'circle-design/base';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceService } from '../../../desktop/src/workspace-protocol';
import { workspaceCall } from '../model/workspace-client';
import { Button, CopyButton, RowActions, FIELD } from '../components/common';
import { operationLabel } from '../model/operation-label';
import { dateLocale, t } from '../i18n';
import './task-panel.css';

/** Safe metadata only: request parameters and fingerprints never enter this view. */
interface PendingOperation {
  cursor: number;
  id: string;
  sessionId: string;
  service: string;
  method: string;
  state: string;
  createdAt: number;
  updatedAt: number;
  errorCode?: string;
}
export function PendingOperations({
  sessionId,
  refreshKey = 0,
  card = false,
}: {
  sessionId: string;
  /** Changes when the panel's refresh is pressed. */
  refreshKey?: number;
  /** Drawn as a card of the overview. */
  card?: boolean;
}) {
  const [rows, setRows] = useState<PendingOperation[]>([]);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const generation = useRef(0);
  async function refresh(epoch = generation.current, before?: number) {
    try {
      const result = await workspaceCall<PendingOperation[]>(
        sessionId,
        'operations' as WorkspaceService,
        'list',
        { state: 'needs_review', limit: 100, ...(before ? { before } : {}) },
      );
      if (epoch !== generation.current) return;
      // A host that answers with no list has nothing to check: the window carries on.
      const list = Array.isArray(result) ? result : [];
      setRows((current) => (before ? [...current, ...list] : list));
      setHasMore(list.length === 100);
      setError('');
    } catch (err) {
      if (epoch === generation.current) setError(String(err));
    }
  }
  useEffect(() => {
    const epoch = ++generation.current;
    setRows([]);
    setNotes({});
    setReviewError('');
    setError('');
    setBusy(false);
    void refresh(epoch);
    return () => {
      generation.current++;
    };
  }, [sessionId]);
  useEffect(() => {
    if (refreshKey) void refresh();
  }, [refreshKey]);
  async function review(row: PendingOperation) {
    const note = notes[row.id]?.trim();
    if (!note || busy) return;
    const epoch = generation.current;
    setBusy(true);
    setReviewError('');
    try {
      await workspaceCall(
        sessionId,
        'operations' as WorkspaceService,
        'review',
        { id: row.id, note },
      );
      if (epoch === generation.current) await refresh(epoch);
    } catch (err) {
      if (epoch === generation.current) setReviewError(String(err));
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  }
  // Nothing to check: the panel shows no empty section for it.
  if (!rows.length && !error && !reviewError) return null;
  // What a person hands on when they report an operation, as one JSON object
  const diagnostic = (row: PendingOperation) =>
    JSON.stringify(
      {
        id: row.id,
        sessionId: row.sessionId,
        service: row.service,
        method: row.method,
        state: row.state,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        errorCode: row.errorCode,
      },
      null,
      2,
    );
  const count = rows.length > 0 ? rows.length : null;
  // Drawn as a card of the overview, the library's card with a head that does not fold;
  // elsewhere a section of the panel.
  const items = (
    <>
      {rows.length > 0 && (
        <p className={`${BASE.meta} panel-note`}>
          {t(
            'these actions stopped before their result was confirmed. check what actually happened, then note it here; nothing runs again.',
          )}
        </p>
      )}
      {error && (
        <p className={FIELD_PARTS.error} role="alert">
          {t('could not load actions to review')}: {error}
        </p>
      )}
      {reviewError && (
        <p className={FIELD_PARTS.error} role="alert">
          {t('action failed')}: {reviewError}
        </p>
      )}
      <div className={SECTION_PARTS.items}>
        {rows.map((row) => (
          <article
            key={row.id}
            className={`${SECTION_PARTS.item} task-operation`}
          >
            <header className={`${SECTION_PARTS.itemHead} head-row`}>
              <strong className={SECTION_PARTS.itemTitle}>
                {operationLabel(row.service, row.method)}
              </strong>
              <RowActions>
                <CopyButton
                  text={() => diagnostic(row)}
                  label={t('copy diagnostic')}
                />
              </RowActions>
            </header>
            <p className={SECTION_PARTS.itemMeta}>
              {new Date(row.createdAt).toLocaleString(dateLocale())}
            </p>
            <label className={`${FIELD_PARTS.field} task-field`}>
              <span className={FIELD_PARTS.label}>{t('what you found')}</span>
              <textarea
                className={FIELD}
                value={notes[row.id] ?? ''}
                onChange={(event) =>
                  setNotes((current) => ({
                    ...current,
                    [row.id]: event.target.value,
                  }))
                }
              />
            </label>
            <div className={SECTION_PARTS.itemActions}>
              <Button
                disabled={busy || !notes[row.id]?.trim()}
                onClick={() => void review(row)}
              >
                {t('mark as checked')}
              </Button>
            </div>
          </article>
        ))}
      </div>
      {hasMore && (
        <Button
          disabled={busy}
          onClick={() => void refresh(generation.current, rows.at(-1)?.cursor)}
        >
          {t('show more')}
        </Button>
      )}
    </>
  );
  return card ? (
    <section
      className={`${OVERVIEW_PARTS.card} task-operations overview-card`}
      aria-label={t('needs your review')}
      aria-busy={busy}
    >
      <h3 className={`${OVERVIEW_PARTS.head} task-section-heading`}>
        {t('needs your review')}
        {count && (
          <span className={`${OVERVIEW_PARTS.summary} count`}>{count}</span>
        )}
      </h3>
      <div className={OVERVIEW_PARTS.body}>{items}</div>
    </section>
  ) : (
    <section
      className={`${sectionClass()} task-operations panel-section`}
      aria-label={t('needs your review')}
      aria-busy={busy}
    >
      <header className={`${SECTION_PARTS.head} task-section-heading`}>
        <strong className={SECTION_PARTS.label}>
          {t('needs your review')}
          {count && (
            <span className={`${SECTION_PARTS.count} count`}>{count}</span>
          )}
        </strong>
      </header>
      {items}
    </section>
  );
}

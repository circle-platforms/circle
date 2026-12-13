import { linkClass } from 'circle-design/components/link';
import { replyActionsClass } from 'circle-design/components/response';
import { SECTION_PARTS } from 'circle-design/components/section';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { BASE } from 'circle-design/base';
import { useEffect, useRef, useState } from 'react';
import { useRuntime } from '../app/context';
import { sessionMode } from '../model/state';
import { BLOCK, Button } from '../components/common';
import { t } from '../i18n';
import type { FileRewindPreview } from '../../../../src/file_rewind';
import './safe-file-undo.css';

/** File effects have their own explicit preview and confirmation, separate from chat undo. */
export function SafeFileUndo({
  sessionId,
  turnId,
  disabled,
  quiet,
}: {
  sessionId: string;
  turnId: string;
  disabled?: boolean;
  /** An older turn's: it shows when the pointer is on its row. */
  quiet?: boolean;
}) {
  const { runtime, snapshot } = useRuntime();
  const session = snapshot.sessions.find((row) => row.id === sessionId);
  const unavailable =
    disabled ||
    !session ||
    !!session.archivedAt ||
    session.lifecycle === 'deleting' ||
    !!session.occupied;
  const readOnly = !!session && sessionMode(session) === 'plan';
  const [preview, setPreview] = useState<FileRewindPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [restored, setRestored] = useState(false);
  const inFlight = useRef<number | null>(null);
  const generation = useRef(0);
  useEffect(() => {
    generation.current++;
    setPreview(null);
    setRestored(false);
    inFlight.current = null;
    setError('');
    setBusy(false);
    return () => {
      generation.current++;
    };
  }, [sessionId, turnId]);
  async function run(restore = false) {
    if (
      inFlight.current !== null ||
      unavailable ||
      (restore && (readOnly || !preview || preview.conflicts.length > 0))
    )
      return;
    const epoch = generation.current;
    inFlight.current = epoch;
    setBusy(true);
    setRestored(false);
    setError('');
    try {
      if (restore && preview) {
        const receipt = await runtime.request(
          'restore-turn-files',
          { previewId: preview.id },
          sessionId,
        );
        const receiptPaths =
          receipt && typeof receipt === 'object' && 'paths' in receipt
            ? receipt.paths
            : undefined;
        if (
          !receipt ||
          typeof receipt !== 'object' ||
          !('restored' in receipt) ||
          receipt.restored !== true ||
          !('turnId' in receipt) ||
          receipt.turnId !== turnId ||
          !Array.isArray(receiptPaths) ||
          receiptPaths.length !== preview.paths.length ||
          !preview.paths.every((path) => receiptPaths.includes(path))
        )
          throw Error(t('file restore was not confirmed'));
        if (epoch === generation.current) {
          setPreview(null);
          setRestored(true);
        }
      } else {
        const result = await runtime.request(
          'preview-file-undo',
          { turnId },
          sessionId,
        );
        const previewPaths =
          result && typeof result === 'object' && 'paths' in result
            ? result.paths
            : undefined;
        if (
          !result ||
          typeof result !== 'object' ||
          !('id' in result) ||
          typeof result.id !== 'string' ||
          !result.id ||
          !('turnId' in result) ||
          result.turnId !== turnId ||
          !Array.isArray(previewPaths) ||
          !previewPaths.length ||
          !previewPaths.every((path) => typeof path === 'string' && !!path) ||
          !('conflicts' in result) ||
          !Array.isArray(result.conflicts) ||
          !result.conflicts.every(
            (path) => typeof path === 'string' && previewPaths.includes(path),
          )
        )
          throw Error(t('file undo preview is unavailable'));
        if (epoch === generation.current)
          setPreview(result as FileRewindPreview);
      }
    } catch (err) {
      if (epoch === generation.current)
        setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (epoch === generation.current) {
        inFlight.current = null;
        setBusy(false);
      }
    }
  }
  return (
    <div
      className={`${replyActionsClass({ quiet: quiet && !preview && !restored && !error })} safe-file-undo`}
      aria-busy={busy}
    >
      <button
        type="button"
        className={linkClass({ quiet: true })}
        disabled={unavailable || busy}
        onClick={() => void run()}
      >
        {t('undo file changes')}
      </button>
      {preview && (
        <section className={BLOCK} aria-label={t('file undo preview')}>
          <p className={SECTION_PARTS.text}>
            {t(
              'only recorded text-tool file changes will be restored. shell commands and external effects remain.',
            )}
          </p>
          <ul className={SECTION_PARTS.text}>
            {preview.paths.map((path) => (
              <li key={path}>
                {path}
                {preview.conflicts.includes(path) && (
                  <strong> · {t('file changed externally')}</strong>
                )}
              </li>
            ))}
          </ul>
          {preview.conflicts.length > 0 && (
            <p className={BASE.meta} role="status">
              {t('resolve external changes before undoing files')}
            </p>
          )}
          {readOnly && (
            <p className={BASE.meta} role="status">
              {t('read-only')}
            </p>
          )}
          <div className={BASE.actions}>
            <Button
              disabled={
                unavailable || readOnly || busy || preview.conflicts.length > 0
              }
              onClick={() => void run(true)}
            >
              {t('restore these files')}
            </Button>
            <Button disabled={busy} onClick={() => setPreview(null)}>
              {t('cancel')}
            </Button>
          </div>
        </section>
      )}
      {restored && (
        <p className={BASE.meta} role="status">
          {t('file changes restored')}
        </p>
      )}
      {error && (
        <p className={FIELD_PARTS.error} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}

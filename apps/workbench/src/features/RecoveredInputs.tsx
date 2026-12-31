import { SECTION_PARTS } from 'circle-design/components/section';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import { BASE } from 'circle-design/base';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceService } from '../../../desktop/src/workspace-protocol';
import { workspaceCall } from '../model/workspace-client';
import { recoveredDraft, type RecoveredInput } from '../model/recovered-input';
import { useRuntime } from '../app/context';
import { pickNoticeLine } from '../model/indexed-line';
import { Button, TechDetails, TECH_PRE } from '../components/common';
import { t, tn, dateLocale } from '../i18n';
import './task-panel.css';
import './recovered-inputs.css';
interface Recovery {
  version: number;
  items: RecoveredInput[];
}
interface Resolution extends Recovery {
  applied: boolean;
  action: string;
}
export function RecoveredInputs({ sessionId }: { sessionId: string }) {
  const { runtime, snapshot } = useRuntime();
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [{ error, unsaved }, report] = useState({ error: '', unsaved: false });
  const setError = (error: string, unsaved = false) =>
    report({ error, unsaved });
  const line =
    unsaved && pickNoticeLine(snapshot.runtime, 'changes_may_be_lost');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string[]>([]);
  const [memoryOnly, setMemoryOnly] = useState<string[]>([]);
  const [discarding, setDiscarding] = useState<string | null>(null);
  const generation = useRef(0);
  async function refresh(epoch = generation.current) {
    try {
      const next = await workspaceCall<Recovery>(
        sessionId,
        'inputs' as WorkspaceService,
        'list',
      );
      if (epoch === generation.current) {
        setRecovery(next);
        setError('');
      }
    } catch (err) {
      if (epoch === generation.current) setError(String(err));
    }
  }
  useEffect(() => {
    const epoch = ++generation.current;
    setRecovery(null);
    setCopied([]);
    setMemoryOnly([]);
    setDiscarding(null);
    setError('');
    setNotice('');
    setBusy(false);
    void refresh(epoch);
    return () => {
      generation.current++;
    };
  }, [sessionId]);
  async function resolve(
    input: RecoveredInput,
    action: 'resume' | 'returnToDraft' | 'discard',
  ) {
    if (!recovery || busy) return;
    const epoch = generation.current;
    const expectedVersion = recovery.version;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await workspaceCall<Resolution>(
        sessionId,
        'inputs' as WorkspaceService,
        'resolve',
        {
          ids: [input.id],
          expectedVersion,
          operationId: crypto.randomUUID(),
          action,
        },
      );
      if (epoch !== generation.current) return;
      await refresh(epoch);
      if (action === 'returnToDraft') {
        const payload = result.items.find((item) => item.id === input.id);
        if (!payload) throw Error(t('this message can no longer be restored'));
        const current = runtime
          .getSnapshot()
          .sessions.find((item) => item.id === sessionId);
        if (!current || current.lifecycle === 'deleting')
          throw Error(t('this conversation is closed; the message is kept'));
        const patch = recoveredDraft(
          payload,
          current.draft,
          current.attachments,
        );
        const persisted = runtime.updateSessionView(sessionId, patch);
        setCopied((current) => [...current, input.id]);
        if (!persisted) {
          setMemoryOnly((current) => [...current, input.id]);
          setError(
            t('added to the message box, but it could not be saved'),
            true,
          );
        } else
          setNotice(
            t(
              'added to the message box. this copy stays until you discard it.',
            ),
          );
      } else {
        setDiscarding(null);
        setNotice(action === 'resume' ? t('sent') : t('discarded'));
      }
    } catch (err) {
      if (epoch === generation.current) {
        // A failed version check must not silently retry or target a newer input.
        await refresh(epoch);
        setError(String(err));
      }
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  }
  function retrySaving() {
    const current = runtime
      .getSnapshot()
      .sessions.find((item) => item.id === sessionId);
    if (!current || current.lifecycle === 'deleting') return;
    if (
      runtime.updateSessionView(sessionId, {
        draft: current.draft,
        attachments: current.attachments,
      })
    ) {
      setMemoryOnly([]);
      setError('');
      setNotice(t('message box saved'));
    } else
      setError(t('added to the message box, but it could not be saved'), true);
  }
  if (recovery?.items.length === 0 && !error && !notice) return null;
  return (
    <section
      className={`${WB_PARTS.pageFoot} recovered-inputs task-recovery`}
      aria-label={t('unsent messages')}
    >
      <header className={`${SECTION_PARTS.head} task-section-heading`}>
        <strong className={SECTION_PARTS.label}>{t('unsent messages')}</strong>
      </header>
      <p className={`${BASE.meta} panel-note`}>
        {t(
          'these were waiting when Circle closed. nothing is sent until you choose.',
        )}
      </p>
      {error && (
        <div role="alert">
          {!line && (
            <p className={FIELD_PARTS.error}>
              {unsaved ? error : t('could not restore unsent messages')}
            </p>
          )}
          <TechDetails
            className="task-technical"
            summary={line || t('details')}
          >
            <pre className={TECH_PRE}>{error}</pre>
          </TechDetails>
        </div>
      )}
      {notice && (
        <p className={BASE.meta} role="status">
          {notice}
        </p>
      )}
      {memoryOnly.length > 0 && (
        <Button onClick={retrySaving}>{t('try saving again')}</Button>
      )}
      {recovery?.items.map((input) => {
        // The message itself, not the folded form with paste placeholders.
        const shown = (input.payload.text || input.payload.display).trim();
        const attachments = input.payload.attachments?.length ?? 0;
        return (
          <article key={input.id} className={SECTION_PARTS.item}>
            <div className={`${SECTION_PARTS.itemHead} task-recovery-title`}>
              <strong
                className={`${SECTION_PARTS.itemTitle} recovered-input-text`}
                title={shown}
              >
                {shown.split('\n')[0]}
              </strong>
              <small className={SECTION_PARTS.itemMeta}>
                {new Date(input.createdAt).toLocaleString(dateLocale())}
                {attachments > 0 &&
                  ' · ' + tn(attachments, '{n} attachment', '{n} attachments')}
              </small>
            </div>
            <TechDetails
              className="task-technical"
              summary={t('show full message')}
            >
              <pre className={TECH_PRE}>{input.payload.text}</pre>
              {Object.entries(input.payload.pastes ?? {}).map(([id, text]) => (
                <TechDetails key={id} summary={t('pasted text')}>
                  <pre className={TECH_PRE}>{text}</pre>
                </TechDetails>
              ))}
              {input.payload.attachments?.map((media, index) => (
                <p key={index}>{media.filename}</p>
              ))}
            </TechDetails>
            {discarding === input.id ? (
              <div
                className={`${SECTION_PARTS.itemActions} recovered-input-confirm`}
              >
                <span className={SECTION_PARTS.text}>
                  {t('discard this message?')}
                </span>
                <Button
                  className="danger"
                  disabled={busy}
                  onClick={() => void resolve(input, 'discard')}
                >
                  {t('discard')}
                </Button>
                <Button disabled={busy} onClick={() => setDiscarding(null)}>
                  {t('keep')}
                </Button>
              </div>
            ) : (
              <div className={SECTION_PARTS.itemActions}>
                <Button
                  className="primary"
                  disabled={busy}
                  onClick={() => void resolve(input, 'resume')}
                >
                  {t('send now')}
                </Button>
                <Button
                  disabled={busy || copied.includes(input.id)}
                  onClick={() => void resolve(input, 'returnToDraft')}
                >
                  {copied.includes(input.id)
                    ? t('added to the message box')
                    : t('edit in message box')}
                </Button>
                <Button disabled={busy} onClick={() => setDiscarding(input.id)}>
                  {t('discard')}
                </Button>
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}

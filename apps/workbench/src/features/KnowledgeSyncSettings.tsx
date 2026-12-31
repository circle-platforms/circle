import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { kvClass } from 'circle-design/components/description-list';
import { dotClass, statusClass } from 'circle-design/components/badge';
import { REFUSAL_PARTS, refusalClass } from 'circle-design/components/refusal';
import { sectionClass } from 'circle-design/components/section';
import { BASE } from 'circle-design/base';
import { Ban } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useRuntime } from '../app/context';
import {
  Button,
  CopyButton,
  Modal,
  Notice,
  Page,
  CHOICE,
} from '../components/common';
import { knowledgeSyncTone } from './KnowledgePage';
import { desktopHost } from '../host';
import { t } from '../i18n';
import { shownTime } from '../model/time';
import {
  knowledgeError,
  knowledgeServerBound,
  knowledgeSyncLine,
} from '../model/knowledge';
import {
  syncsAny,
  syncsKnowledge,
  syncsMemory,
  syncsPacks,
  type KnowledgePreview,
  type KnowledgeSyncView,
} from '../../../../src/knowledge/desktop-contract';
import './knowledge.css';
interface Settings {
  sync: KnowledgeSyncView;
  connections: { name: string }[];
}
/**
 * What the sync server last said, as it said it: its refusal, and the page where the account holder confirms a removal
 * it asked to have confirmed, until that expires.
 */
function ServerAnswer({
  sync,
  live = true,
}: {
  sync?: KnowledgeSyncView;
  /** Announced as it changes; not where the alert beside it already is. */
  live?: boolean;
}) {
  const confirmation = sync?.confirmation;
  if (!sync?.detail && !confirmation) return null;
  return (
    <div className={sectionClass()} role={live ? 'status' : undefined}>
      {sync?.detail && (
        <div className={refusalClass({ line: true })}>
          <Ban
            size={14}
            className={`${BASE.icon} ${REFUSAL_PARTS.icon}`}
            aria-hidden="true"
          />
          <p className={REFUSAL_PARTS.text}>
            {t('the server refused: {detail}', { detail: sync.detail })}
          </p>
        </div>
      )}
      {confirmation && (
        <>
          <p>
            {t(
              'confirm removing the personal copies on the server’s page by {time}; Circle finishes the change then',
              { time: shownTime(confirmation.expiresAt) },
            )}
          </p>
          <div className={BASE.actions}>
            <Button
              disabled={
                !confirmation.url.startsWith('https://') ||
                !desktopHost()?.openExternal
              }
              onClick={() =>
                void desktopHost()?.openExternal?.(confirmation.url)
              }
            >
              {t('open the page')}
            </Button>
            <CopyButton text={confirmation.url} label={t('copy link')} />
          </div>
        </>
      )}
    </div>
  );
}
export function KnowledgeSyncSettings() {
  const { runtime, snapshot, notify } = useRuntime();
  const [state, setState] = useState<Settings>(),
    [server, setServer] = useState(''),
    [preview, setPreview] = useState<KnowledgePreview>(),
    [checking, setChecking] = useState(false),
    [error, setError] = useState('');
  const call = useCallback(
    (p: Record<string, unknown>) =>
      runtime.mode === 'live'
        ? Promise.resolve(runtime.request('knowledge', p))
        : Promise.reject(Error('knowledge-preview-unavailable')),
    [runtime],
  );
  const load = useCallback(async () => {
    try {
      const result = (await call({ op: 'settings' })) as Settings;
      setState(result);
      setServer((prior) => prior || result.sync.server);
    } catch (e) {
      setError(knowledgeError(e));
    }
  }, [call]);
  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      void load();
    }, 5000);
    return () => clearInterval(timer);
  }, [load]);
  const run = async (action: () => Promise<unknown>) => {
    setChecking(true);
    setError('');
    try {
      return await action();
    } catch (e) {
      setError(knowledgeError(e));
    } finally {
      setChecking(false);
    }
  };
  const prepare = async (action: string, mode?: string) => {
    const result = await run(() =>
      call({ op: 'prepare', action, ...(mode ? { mode } : { server }) }),
    );
    if (result) setPreview(result as KnowledgePreview);
  };
  const cancel = () => {
    if (preview) void call({ op: 'cancel', ticket: preview.ticket });
    setPreview(undefined);
  };
  const sync = state?.sync ?? snapshot.knowledgeSync;
  const localOnly = !sync?.server || sync.mode === 'local';
  const statusVisible =
    !localOnly || sync?.clearing || sync?.condition === 'login-required';
  return (
    <Page title={t('sync')} className="knowledge-sync-settings">
      <label className={`${FIELD_PARTS.field} knowledge-field`}>
        <span className={FIELD_PARTS.label}>{t('MCP connection')}</span>
        <select
          className={CHOICE}
          aria-label={t('MCP connection')}
          value={server}
          onChange={(e) => setServer(e.target.value)}
        >
          <option value="">{t('select a connection')}</option>
          {state?.connections.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <div className={BASE.actions}>
        <Button
          disabled={!server || checking}
          onClick={() => void prepare('connect')}
        >
          {t('use this connection…')}
        </Button>
        {sync?.server && (
          <Button
            disabled={checking}
            onClick={() =>
              void run(() => call({ op: 'disconnect' })).then(load)
            }
          >
            {t('disconnect')}
          </Button>
        )}
      </div>
      <dl className={`${kvClass({ wide: true })} knowledge-sync-facts`}>
        <div>
          <dt>{t('connection')}</dt>
          <dd>
            {sync?.server && knowledgeServerBound(sync)
              ? sync.server
              : t('sync server not connected')}
          </dd>
        </div>
        {statusVisible && (
          <div>
            <dt>{t('status')}</dt>
            <dd>
              <span
                className={statusClass({
                  tone: knowledgeSyncTone(sync?.condition),
                })}
              >
                <span className={dotClass()} aria-hidden="true" />
                {knowledgeSyncLine(sync)}
              </span>
            </dd>
          </div>
        )}
        {(!localOnly || sync?.lastSyncedAt) && (
          <div>
            <dt>{t('last sync')}</dt>
            <dd>
              {sync?.lastSyncedAt
                ? shownTime(sync.lastSyncedAt)
                : t('not synced yet')}
            </dd>
          </div>
        )}
        <div>
          <dt>{t('sync mode')}</dt>
          <dd>
            {!sync?.server
              ? t('only on this device')
              : sync.mode === null
                ? t('not checked yet')
                : sync.mode === 'local'
                  ? t('only on this device')
                  : t('sync to server')}
          </dd>
        </div>
        {sync?.server && sync.syncedKinds !== undefined && (
          <div>
            <dt>{t('synced content')}</dt>
            <dd>
              {!syncsAny(sync)
                ? t('none (sync not offered by this server)')
                : [
                    ...(syncsKnowledge(sync) ? [t('knowledge')] : []),
                    ...(syncsMemory(sync) ? [t('memory')] : []),
                    ...(syncsPacks(sync)
                      ? [t('personal workflows and skills')]
                      : []),
                  ].join(' · ')}
            </dd>
          </div>
        )}
      </dl>
      {sync?.clearing && (
        <Notice tone="info" role="status">
          {t(
            'personal copies are being removed; local copies and team copies remain',
          )}
        </Notice>
      )}
      <ServerAnswer sync={sync} />
      {sync?.server && sync.discovery === 'fallback' && (
        <p className={`${BASE.meta} panel-note knowledge-note`}>
          {t(
            'this server publishes no discovery document: it syncs on the fixed v1 paths; team sharing and team memory are not available',
          )}
        </p>
      )}
      <div className={BASE.actions}>
        <Button
          disabled={
            !sync?.server ||
            checking ||
            (sync.mode === 'hub' &&
              !sync.clearing &&
              sync.condition !== 'paused')
          }
          onClick={() => void prepare('mode', 'hub')}
        >
          {t('sync to server…')}
        </Button>
        <Button
          disabled={!sync?.server || checking || sync.mode === 'local'}
          onClick={() => void prepare('mode', 'local')}
        >
          {t('only on this device…')}
        </Button>
      </div>
      <div className={BASE.actions}>
        {!localOnly && (
          <Button
            disabled={!sync?.server || checking}
            onClick={() => void run(() => call({ op: 'sync' })).then(load)}
          >
            {t('sync now')}
          </Button>
        )}
        {sync?.condition === 'login-required' && (
          <Button
            disabled={!sync?.server || checking}
            onClick={() => void run(() => call({ op: 'login' })).then(load)}
          >
            {t('sign in again')}
          </Button>
        )}
      </div>
      {error && (
        <div className="knowledge-error">
          <Notice tone="fail" role="alert">
            {error}
          </Notice>
        </div>
      )}
      <Modal
        open={!!preview}
        onOpenChange={(open) => {
          if (!open) cancel();
        }}
        title={
          preview?.action === 'mode'
            ? preview.title === 'local'
              ? t('Keep only on this device?')
              : t('sync to server')
            : t('use this connection')
        }
        restoreFocus
        dismissOutside={false}
        className="knowledge-dialog"
        parts
      >
        {preview && (
          <>
            <div className={`${DIALOG_PARTS.body} knowledge-dialog-body`}>
              {preview.impact ? (
                <>
                  <dl
                    className={`${kvClass({ wide: true })} knowledge-sync-facts`}
                  >
                    <div>
                      <dt>{t('personal content')}</dt>
                      <dd>
                        {t('{n} bytes', {
                          n: preview.impact.bytes.toLocaleString(),
                        })}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('folder shares that become unavailable')}</dt>
                      <dd>{preview.impact.grants.toLocaleString()}</dd>
                    </div>
                    <div>
                      <dt>{t('pending team shares')}</dt>
                      <dd>
                        {preview.impact.pending === null
                          ? t('unknown')
                          : preview.impact.pending.toLocaleString()}
                      </dd>
                    </div>
                    <div>
                      <dt>{t('team copies preserved')}</dt>
                      <dd>{preview.impact.teamCopies.toLocaleString()}</dd>
                    </div>
                  </dl>
                  <p>
                    {preview.title === 'local'
                      ? t(
                          'personal copies on the sync server and folder shares are removed; local copies and independent team copies remain',
                        )
                      : t(
                          'only content types accepted by this server will sync with this account; other content stays on this device',
                        )}
                  </p>
                </>
              ) : (
                <>
                  <p>{preview.title}</p>
                  <p>
                    {t(
                      'only content types accepted by this server will sync with this account; other content stays on this device',
                    )}
                  </p>
                  {/* The first time this account syncs on this device (#502) */}
                  {preview.firstSync && (
                    <p>
                      {t(
                        'only content types accepted by this server will sync to this server; everything else stays on this device. You can switch to only on this device at any time',
                      )}
                    </p>
                  )}
                </>
              )}
              {error && (
                <Notice tone="fail" role="alert">
                  {error}
                </Notice>
              )}
              {error && <ServerAnswer sync={sync} live={false} />}
            </div>
            <footer className={DIALOG_PARTS.foot}>
              <Button onClick={cancel}>{t('cancel')}</Button>
              <Button
                className={
                  preview.action === 'mode' && preview.title === 'local'
                    ? 'danger'
                    : 'primary'
                }
                disabled={checking}
                onClick={() =>
                  void run(() =>
                    call({
                      op: 'confirm',
                      ticket: preview.ticket,
                      confirmed: true,
                    }),
                  ).then((result) => {
                    // Read either way: a refusal or a confirmation the server asked for is in the status
                    void load();
                    if (!result) return;
                    setPreview(undefined);
                    notify(
                      preview.action !== 'mode'
                        ? t('connected · {name}', { name: server })
                        : preview.title === 'local'
                          ? t('kept only on this device')
                          : t('syncing to server'),
                    );
                  })
                }
              >
                {checking
                  ? t('checking…')
                  : preview.action === 'mode'
                    ? preview.title === 'local'
                      ? t('Keep only on this device')
                      : t('confirm sync to server')
                    : t('confirm connection')}
              </Button>
            </footer>
          </>
        )}
      </Modal>
    </Page>
  );
}

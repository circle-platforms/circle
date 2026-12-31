import { FIELD_PARTS } from 'circle-design/components/text-field';
import { WB_PARTS } from 'circle-design/components/workbench-shell';
import {
  COMPOSER_PARTS,
  composerClass,
} from 'circle-design/components/composer';
import { desktopHost } from '../host';
import type { ChatFile } from '../../../../src/remote_bot_protocol';
import type { CertificateChallenge } from '../model/types';
import { Link } from 'react-router-dom';
import { useEffect, useId, useRef, useState } from 'react';
import { useRuntime } from '../app/context';
import { pickNoticeLine } from '../model/indexed-line';
import { useStableCallback } from '../app/stable-callback';
import { MessageView } from '../components/MessageView';
import {
  Button,
  FileChip,
  EMPTY_STATE,
  FIELD,
  TechDetails,
} from '../components/common';
import {
  PAGE_HEAD_PARTS,
  pageHeadClass,
} from 'circle-design/components/page-header';
import { BASE } from 'circle-design/base';
import { EMPTY_PARTS } from 'circle-design/components/empty-state';
import {
  CertificateTrustPrompt,
  HubReloginForm,
  HubSignInButtons,
  HubSignInGuidance,
} from '../components/HubSignIn';
import { t, useLocale } from '../i18n';
import {
  HUB_SERVER,
  botIdentityKey,
  classifyRemoteBotFailure,
  answeredDecision,
  deliveryText,
  findHubConnection,
  formatApprovalSummary,
  formatRemoteBotNotice,
  isHubConnected,
  mergeDeliveryStates,
  nextBotRetryDelay,
  translateBotTransferError,
  uploadNotice,
  type BotApprovalDecision,
  type BotApprovalMode,
  type BotConversationSummary,
  type BotDeliverable,
  type BotDiscovery,
  type BotHistory,
  type BotPendingAnswer,
  type PendingBotApproval,
  type RemoteBotFailure,
  type RemoteEvent,
} from '../model/remote-bot';

function errorMessage(reason: unknown, fallback: string) {
  return translateBotTransferError(reason, fallback);
}

/** The words of a choice on an approval, as its button says them. */
function choiceLabel(choice: BotApprovalDecision): string {
  if (choice === 'approve') return t('approve once');
  return choice === 'always' ? t('always approve') : t('reject');
}

export function RemoteBotLink() {
  useLocale();
  const { snapshot } = useRuntime();
  return isHubConnected(snapshot) ? (
    <Link className={WB_PARTS.where} to="/page/remote-bot">
      {t('my bot')}
    </Link>
  ) : null;
}

function DisconnectedPanel({
  detail,
  signIn,
  certificate,
  onTrustCertificate,
  loginRequired,
  address,
  reconnecting,
  onRetry,
}: {
  detail?: string;
  signIn?: { url: string; code?: string };
  certificate?: CertificateChallenge;
  onTrustCertificate?: (permanent: boolean) => void;
  loginRequired?: { username: string };
  address?: string;
  reconnecting: boolean;
  onRetry: () => void;
}) {
  const [openError, setOpenError] = useState('');
  return (
    <div
      className={`${EMPTY_STATE} empty-state`}
      data-bot-error-kind="disconnected"
    >
      <h2 className={EMPTY_PARTS.title}>{t('remote bot disconnected')}</h2>
      {signIn ? (
        <HubSignInGuidance signIn={signIn} statusRole="status" />
      ) : certificate && onTrustCertificate ? (
        <CertificateTrustPrompt
          certificate={certificate}
          busy={reconnecting}
          connectAfterTrust={false}
          onTrust={onTrustCertificate}
        />
      ) : loginRequired ? (
        <HubReloginForm
          username={loginRequired.username}
          address={address}
          onSuccess={onRetry}
        />
      ) : (
        <>
          <p role="status">{t('Hub is not connected right now.')}</p>
          <p className={BASE.meta}>
            {t(
              'Check your Hub connection in Settings -> Extensions, or retry reconnecting.',
            )}
          </p>
        </>
      )}
      {detail && !signIn && !certificate && !loginRequired && (
        <p className={BASE.meta}>{detail}</p>
      )}
      {openError && (
        <p className={FIELD_PARTS.error} role="alert">
          {openError}
        </p>
      )}
      <span className={`${EMPTY_PARTS.actions} empty-state-actions`}>
        {signIn && (
          <HubSignInButtons signIn={signIn} onOpenError={setOpenError} />
        )}
        {!loginRequired && (
          <Button type="button" disabled={reconnecting} onClick={onRetry}>
            {t('retry')}
          </Button>
        )}
      </span>
    </div>
  );
}

export function RemoteBotChat() {
  useLocale();
  const { snapshot, runtime } = useRuntime();
  const connection = findHubConnection(snapshot);
  const [reconnecting, setReconnecting] = useState(false);
  return connection ? (
    <Chat
      key={connection.url}
      connected={
        isHubConnected(snapshot) &&
        !connection.signIn &&
        !connection.certificate &&
        !connection.loginRequired
      }
      connectionStatus={connection.status}
      connectionError={connection.error}
      signIn={connection.signIn}
      certificate={connection.certificate}
      loginRequired={connection.loginRequired}
      address={connection.url}
      hasAuthorizationHeader={connection.hasAuthorizationHeader}
      settingsPath={connection.settingsPath}
      request={runtime.request}
    />
  ) : (
    <DisconnectedPanel
      reconnecting={reconnecting}
      onRetry={() => {
        setReconnecting(true);
        void Promise.resolve(runtime.request('reload'))
          .catch(() => {})
          .finally(() => setReconnecting(false));
      }}
    />
  );
}

function Chat({
  request,
  connected,
  connectionStatus,
  connectionError,
  signIn,
  certificate,
  loginRequired,
  address,
  hasAuthorizationHeader,
  settingsPath,
}: {
  connected: boolean;
  connectionStatus: string;
  connectionError?: string;
  signIn?: { url: string; code?: string };
  certificate?: CertificateChallenge;
  loginRequired?: { username: string };
  address?: string;
  hasAuthorizationHeader?: boolean;
  settingsPath?: string;
  request: ReturnType<typeof useRuntime>['runtime']['request'];
}) {
  useLocale();
  const [bot, setBot] = useState<BotDiscovery>();
  const [delivery, setDelivery] = useState<Record<string, string>>({});
  const [events, setEvents] = useState<RemoteEvent[]>([]);
  const [queued, setQueued] = useState<NonNullable<BotHistory['queued']>>([]);
  const [active, setActive] = useState<BotHistory['active']>(null);
  const [mode, setMode] = useState<BotApprovalMode>('auto');
  const [approvals, setApprovals] = useState<PendingBotApproval[]>([]);
  const [pendingAnswer, setPendingAnswer] = useState<BotPendingAnswer | null>(
    null,
  );
  const [deliverables, setDeliverables] = useState<BotDeliverable[]>([]);
  const [showList, setShowList] = useState(false);
  const [conversations, setConversations] = useState<BotConversationSummary[]>(
    [],
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [searchFile, setSearchFile] = useState('');
  const [files, setFiles] = useState<ChatFile[]>([]);
  const [question, setQuestion] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [{ error, code }, report] = useState({ error: '', code: '' });
  const setError = (error: string, code = '') => report({ error, code });
  const line = pickNoticeLine(useRuntime().snapshot.runtime, code);
  const [offline, setOffline] = useState(false);
  const [failure, setFailure] = useState<RemoteBotFailure>();
  const [sending, setSending] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [epoch, setEpoch] = useState(0);
  const identity = useRef('');
  // The box's buttons stand under it, outside the form they send
  const form = useId();
  const cursor = useRef(0);
  const pending = useRef<
    | { request: string; text: string; conversation: string; files: ChatFile[] }
    | undefined
  >(undefined);
  const nextConversation = useRef<string | undefined>(undefined);
  // The conversation he opened from the list in this window. The Hub's contract has no operation that moves the bot's own
  // current conversation, so what he opened is this window's: it is read, and written to, by its own id
  const opened = useRef<string | undefined>(undefined);
  const invoke = useStableCallback((value: Record<string, unknown>) =>
    request('remote-bot', value),
  );

  useEffect(() => {
    if (!connected) {
      setBot(undefined);
      setActive(null);
      setFailure(undefined);
      setOffline(true);
      return;
    }
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let backoffMs = 0;
    async function read() {
      let nextDelay: number | undefined = 1000;
      try {
        const found = (await invoke({ action: 'discover' })) as BotDiscovery;
        const current = { ...found, current: opened.current ?? found.current };
        if (closed) return;
        const key = botIdentityKey(current);
        if (identity.current !== key) {
          identity.current = key;
          cursor.current = 0;
          pending.current = undefined;
          setEvents([]);
          setQueued([]);
          setActive(null);
          setText('');
          setFiles([]);
          setError('');
        }
        const history = (await invoke({
          action: 'history',
          conversation: current.current,
          binding: current.binding,
          after: cursor.current,
        })) as BotHistory;
        if (closed) return;
        setQueued(history.queued ?? []);
        setDelivery(mergeDeliveryStates(history));
        setMode(history.mode === 'manual' ? 'manual' : 'auto');
        setApprovals(history.approvals ?? []);
        setPendingAnswer(history.pending_answer ?? null);
        setDeliverables(history.deliverables ?? []);
        if (history.events.length) {
          cursor.current = history.events[history.events.length - 1]!.cursor;
          setEvents((old) => old.concat(history.events));
          if (history.events.length === 100) nextDelay = 0;
        }
        setQuestion(history.question ?? null);
        setBot(current);
        setActive(history.active);
        setFailure(undefined);
        setOffline(false);
        backoffMs = 0;
      } catch (reason) {
        if (!closed) {
          const classified = classifyRemoteBotFailure(reason, {
            hasAuthorizationHeader,
            settingsPath,
          });
          setFailure(classified);
          setOffline(true);
          setBot(undefined);
          setActive(null);
          if (classified.retryable) {
            backoffMs = nextBotRetryDelay(backoffMs);
            nextDelay = backoffMs;
          } else {
            nextDelay = undefined;
          }
        }
      }
      if (!closed && nextDelay !== undefined) {
        timer = setTimeout(() => void read(), nextDelay);
      }
    }
    void read();
    return () => {
      closed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [invoke, epoch, connected, hasAuthorizationHeader, settingsPath]);

  async function act(action: 'send' | 'stop' | 'new') {
    if (!bot || sending) return;
    setSending(true);
    setError('');
    try {
      const base = { action, binding: bot.binding };
      if (action === 'send') {
        if (
          !pending.current ||
          pending.current.text !== text ||
          pending.current.files !== files ||
          pending.current.conversation !== bot.current
        )
          pending.current = {
            request: crypto.randomUUID(),
            text,
            conversation: bot.current,
            files,
          };
        await invoke({
          ...base,
          ...pending.current,
          ...(question ? { replyTo: question } : {}),
        });
        pending.current = undefined;
        setText('');
        setFiles([]);
      } else if (action === 'new') {
        nextConversation.current ??= crypto.randomUUID();
        await invoke({ ...base, request: nextConversation.current });
        nextConversation.current = undefined;
        // A new conversation is the bot's current one, and this window shows it
        opened.current = undefined;
      } else if (active) {
        await invoke({
          ...base,
          conversation: bot.current,
          request: active.request,
        });
      }
      setEpoch((n) => n + 1);
    } catch (reason) {
      setError(errorMessage(reason, t('remote bot disconnected')));
    } finally {
      setSending(false);
    }
  }

  async function loadConversationList(query = searchQuery, file = searchFile) {
    if (!bot) return;
    setError('');
    try {
      const hasFilter = Boolean(query.trim() || file.trim());
      const res = (await invoke(
        hasFilter
          ? {
              action: 'search',
              binding: bot.binding,
              ...(query.trim() ? { query: query.trim() } : {}),
              ...(file.trim() ? { file: file.trim() } : {}),
            }
          : { action: 'list', binding: bot.binding },
      )) as { conversations?: BotConversationSummary[] };
      setConversations(res.conversations ?? []);
    } catch (reason) {
      setError(errorMessage(reason, t('remote bot disconnected')));
    }
  }

  async function decideApproval(
    approvalId: string,
    decision: BotApprovalDecision,
  ) {
    if (!bot || sending) return;
    setSending(true);
    setError('');
    try {
      await invoke({
        action: 'approve',
        conversation: bot.current,
        binding: bot.binding,
        approval_id: approvalId,
        decision,
      });
      setEpoch((n) => n + 1);
    } catch (reason) {
      setError(errorMessage(reason, t('remote bot disconnected')));
    } finally {
      setSending(false);
    }
  }

  async function toggleApprovalMode(nextMode: BotApprovalMode) {
    if (!bot || sending) return;
    setSending(true);
    setError('');
    try {
      await invoke({
        action: 'set_mode',
        conversation: bot.current,
        binding: bot.binding,
        mode: nextMode,
      });
      setMode(nextMode);
      setEpoch((n) => n + 1);
    } catch (reason) {
      setError(errorMessage(reason, t('remote bot disconnected')));
    } finally {
      setSending(false);
    }
  }

  function switchConversation(conversationId: string) {
    if (!bot || sending) return;
    opened.current = conversationId;
    setShowList(false);
    setEpoch((n) => n + 1);
  }

  if (!connected)
    return (
      <DisconnectedPanel
        detail={connectionError}
        signIn={signIn}
        certificate={certificate}
        onTrustCertificate={
          certificate
            ? (permanent) => {
                setReconnecting(true);
                void Promise.resolve(
                  request('trust-certificate', {
                    host: certificate.host,
                    fingerprint: certificate.fingerprint,
                    permanent,
                    server: HUB_SERVER,
                  }),
                )
                  .catch(() => {})
                  .finally(() => {
                    setReconnecting(false);
                    setEpoch((n) => n + 1);
                  });
              }
            : undefined
        }
        loginRequired={loginRequired}
        address={address}
        reconnecting={reconnecting}
        onRetry={() => {
          setReconnecting(true);
          void Promise.resolve(
            connectionStatus === 'reload required'
              ? request('reload')
              : request('mcp.reload-server', { name: HUB_SERVER }),
          )
            .catch(() => request('reload'))
            .catch(() => {})
            .finally(() => {
              setReconnecting(false);
              setEpoch((n) => n + 1);
            });
        }}
      />
    );
  if (offline) {
    const view =
      failure ??
      classifyRemoteBotFailure(undefined, {
        hasAuthorizationHeader,
        settingsPath,
      });
    return (
      <div
        className={`${EMPTY_STATE} empty-state`}
        data-bot-error-kind={view.kind}
      >
        <h2 className={EMPTY_PARTS.title}>{view.title}</h2>
        <p role="status">{view.cause}</p>
        <p className={BASE.meta}>{view.action}</p>
        {view.detail && <p className={BASE.meta}>{view.detail}</p>}
        {view.kind === 'auth' && loginRequired && (
          <HubReloginForm
            username={loginRequired.username}
            address={address}
            onSuccess={() => setEpoch((n) => n + 1)}
          />
        )}
        <span className={`${EMPTY_PARTS.actions} empty-state-actions`}>
          {view.canReauthorize && (
            <Button
              className="primary"
              type="button"
              disabled={reconnecting}
              onClick={() => {
                setReconnecting(true);
                void Promise.resolve(
                  request('mcp.reauthorize-server', {
                    name: HUB_SERVER,
                    ...(view.reauthorizeScope
                      ? { scope: view.reauthorizeScope }
                      : {}),
                  }),
                )
                  .catch(() => {})
                  .finally(() => {
                    setReconnecting(false);
                    setEpoch((n) => n + 1);
                  });
              }}
            >
              {t('sign in again')}
            </Button>
          )}
          <Button
            type="button"
            disabled={reconnecting}
            onClick={() => setEpoch((n) => n + 1)}
          >
            {t('retry')}
          </Button>
        </span>
      </div>
    );
  }
  const inputLabel = question ? t('answer the bot') : t('message your bot');
  const pendingApprovals = approvals.filter((a) => a.status === 'pending');
  return (
    <section
      className={`${BASE.contents} conversation`}
      aria-label={t('my bot')}
    >
      <header
        className={`${pageHeadClass()} ${WB_PARTS.pageTop} conversation-heading`}
      >
        <div className={PAGE_HEAD_PARTS.top}>
          <div className={PAGE_HEAD_PARTS.main}>
            <h1 className={PAGE_HEAD_PARTS.title}>
              {bot?.name || t('my bot')}
            </h1>
          </div>
          <div className={`${PAGE_HEAD_PARTS.actions} heading-actions`}>
            <Button
              type="button"
              disabled={!bot || sending}
              onClick={() =>
                void toggleApprovalMode(mode === 'auto' ? 'manual' : 'auto')
              }
            >
              {mode === 'auto' ? t('approval: auto') : t('approval: manual')}
            </Button>
            <Button
              type="button"
              disabled={!bot}
              onClick={() => {
                const next = !showList;
                setShowList(next);
                if (next) void loadConversationList();
              }}
            >
              {showList ? t('hide conversations') : t('conversations')}
            </Button>
            <Button disabled={!bot || sending} onClick={() => void act('new')}>
              {t('new bot conversation')}
            </Button>
          </div>
        </div>
      </header>
      {showList && (
        <div className="bot-conversations-panel">
          <form
            className="bot-conversations-search"
            onSubmit={(e) => {
              e.preventDefault();
              void loadConversationList();
            }}
          >
            <input
              className={FIELD}
              type="text"
              placeholder={t('search by keyword or file name')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <input
              className={FIELD}
              type="text"
              placeholder={t('file name')}
              value={searchFile}
              onChange={(e) => setSearchFile(e.target.value)}
            />
            <Button type="submit">{t('search')}</Button>
            <Button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setSearchFile('');
                void loadConversationList('', '');
              }}
            >
              {t('clear')}
            </Button>
          </form>
          {conversations.length === 0 ? (
            <p className={BASE.meta}>{t('no matching bot conversations')}</p>
          ) : (
            <ul className="bot-conversations-list">
              {conversations.map((item) => (
                <li key={item.id}>
                  <button
                    type="button"
                    disabled={item.id === bot?.current}
                    onClick={() => switchConversation(item.id)}
                  >
                    <span>{item.title}</span>
                    {item.id === bot?.current && (
                      <span className={BASE.meta}> · {t('current')}</span>
                    )}
                    {item.fileNames && item.fileNames.length > 0 && (
                      <span className={BASE.meta}>
                        {' '}
                        · {item.fileNames.join(', ')}
                      </span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <div
        className={`${WB_PARTS.convo} transcript`}
        style={{ scrollBehavior: 'smooth' }}
      >
        <div className={`${WB_PARTS.thread} transcript-column`}>
          {events.map(
            ({
              id,
              at,
              role,
              text,
              code,
              files: assets,
              delivery: initial,
            }) => (
              <MessageView
                key={id}
                footer={
                  <>
                    {assets?.map((file, slot) => {
                      const status = deliveryText(delivery[`${id}:${slot}`]);
                      return (
                        <span
                          className="file-chip"
                          key={`${slot}:${file.sha256}:${file.name}`}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              if (bot)
                                void desktopHost()
                                  ?.saveBotFile?.(bot.binding, file)
                                  .catch((e) =>
                                    setError(
                                      errorMessage(
                                        e,
                                        t('remote bot disconnected'),
                                      ),
                                    ),
                                  );
                            }}
                          >
                            {file.name} · {file.size} B
                          </button>
                          {status && <span>{status}</span>}
                        </span>
                      );
                    })}
                    {deliveryText(delivery[id] ?? initial)}
                  </>
                }
                message={{
                  id,
                  at,
                  role,
                  text:
                    role === 'notice'
                      ? formatRemoteBotNotice(code, text)
                      : text,
                  parentId: null,
                }}
                showThinking={false}
              />
            ),
          )}
          {queued.map((q) => (
            <MessageView
              key={q.request}
              message={{
                id: q.request,
                role: 'user',
                at: q.at,
                text: q.text,
                parentId: null,
              }}
              footer={
                q.queue_position !== undefined
                  ? t('queued · position {n}', { n: q.queue_position })
                  : t('queued')
              }
              showThinking={false}
            />
          ))}
          {pendingApprovals.map((card) => {
            // An answer of his that the bot has not taken yet: the Hub takes the same one again and refuses another
            const given = answeredDecision(pendingAnswer, card.id);
            const offered = (choice: BotApprovalDecision) =>
              given === undefined || given === choice;
            return (
              <div key={card.id} className="bot-approval-card" role="region">
                <strong>{t('pending approval')}</strong>
                <p>
                  {card.toolName}:{' '}
                  {formatApprovalSummary(card.toolName, card.summary)}
                </p>
                {given !== undefined && (
                  <p className="bot-approval-answered">
                    {t(
                      'your answer ({answer}) is on record, and the bot has not received it yet. choose it again to send it.',
                      { answer: choiceLabel(given) },
                    )}
                  </p>
                )}
                <div className="bot-approval-actions">
                  <Button
                    type="button"
                    className="primary"
                    disabled={sending || !offered('approve')}
                    onClick={() => void decideApproval(card.id, 'approve')}
                  >
                    {t('approve once')}
                  </Button>
                  <Button
                    type="button"
                    disabled={sending || !offered('always')}
                    onClick={() => void decideApproval(card.id, 'always')}
                  >
                    {t('always approve')}
                  </Button>
                  <Button
                    type="button"
                    disabled={sending || !offered('reject')}
                    onClick={() => void decideApproval(card.id, 'reject')}
                  >
                    {t('reject')}
                  </Button>
                </div>
              </div>
            );
          })}
          {deliverables.length > 0 && (
            <div className="bot-deliverables-bar">
              <span>{t('deliverables')}:</span>
              {deliverables.map((item) => (
                <button
                  key={`${item.sha256}:${item.path}`}
                  type="button"
                  className="file-chip"
                  onClick={() => {
                    if (bot) {
                      void desktopHost()
                        ?.saveBotFile?.(bot.binding, {
                          name: item.name,
                          size: item.size,
                          sha256: item.sha256,
                        })
                        .catch((e) =>
                          setError(
                            errorMessage(e, t('remote bot disconnected')),
                          ),
                        );
                    }
                  }}
                >
                  {item.name} · {item.size} B
                </button>
              ))}
            </div>
          )}
          {active && (active.draft || active.activeStep) && (
            <MessageView
              message={{
                id: active.request,
                at: '',
                role: 'assistant',
                text:
                  active.draft ||
                  t('step: {step}', { step: active.activeStep ?? '' }),
                parentId: null,
              }}
              footer={
                active.activeStep
                  ? t('step: {step}', { step: active.activeStep })
                  : undefined
              }
              interim
              showThinking={false}
            />
          )}
        </div>
      </div>
      <div className={`${WB_PARTS.compose} composer-area`}>
        <form
          id={form}
          className={`${composerClass()} composer remote-composer`}
          onSubmit={(event) => {
            event.preventDefault();
            void act('send');
          }}
        >
          <textarea
            id="remote-bot-input"
            className={COMPOSER_PARTS.input}
            rows={1}
            aria-label={inputLabel}
            placeholder={inputLabel}
            disabled={!bot}
            maxLength={16000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (bot && (text.trim() || files.length) && !sending)
                  void act('send');
              }
            }}
          />
          {files.length > 0 && (
            <div className={`${COMPOSER_PARTS.atts} attachment-strip`}>
              {files.map((file, index) => (
                <FileChip
                  key={`${index}:${file.sha256}:${file.name}`}
                  name={file.name}
                  onRemove={() =>
                    setFiles((prev) => prev.filter((_, i) => i !== index))
                  }
                />
              ))}
            </div>
          )}
        </form>
        {/* Its buttons stand under the box, as the conversation's do */}
        <div className={COMPOSER_PARTS.bar}>
          <div>
            <Button
              type="button"
              disabled={!bot || sending}
              onClick={async () => {
                if (!bot) return;
                const key = identity.current;
                try {
                  const selected = await desktopHost()?.attachBotFiles?.(
                    bot.binding,
                  );
                  if (
                    selected &&
                    selected.length > 0 &&
                    key === identity.current
                  ) {
                    setError('');
                    setFiles(selected);
                  }
                } catch (e) {
                  setError(
                    errorMessage(e, t('remote bot disconnected')),
                    uploadNotice(e),
                  );
                }
              }}
            >
              {t('attach files')}
            </Button>
          </div>
          <div>
            {active && (
              <Button
                type="button"
                disabled={sending}
                onClick={() => void act('stop')}
              >
                {t('stop')}
              </Button>
            )}
            <Button
              className="primary"
              type="submit"
              form={form}
              disabled={!bot || (!text.trim() && !files.length) || sending}
            >
              {t('send')}
            </Button>
          </div>
        </div>
        {error &&
          (line ? (
            <div role="status">
              <TechDetails summary={line}>{error}</TechDetails>
            </div>
          ) : (
            <p className={FIELD_PARTS.error} role="status">
              {error}
            </p>
          ))}
      </div>
    </section>
  );
}

import { CARD_PARTS, cardClass } from 'circle-design/components/card';
import { RADIO_PARTS, radioClass } from 'circle-design/components/radio';
import { ERROR_PARTS, errorClass } from 'circle-design/components/error-state';
import { BASE } from 'circle-design/base';
import './GitHubConnectionCard.css';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { NavLink } from 'react-router-dom';
import { Check, ChevronRight, CircleAlert } from 'lucide-react';
import type { GitHubConnectionState } from '../../../../src/github_connection';
import { useRuntime } from '../app/context';
import { desktopHost } from '../host';
import { t } from '../i18n';
import {
  Badge,
  Button,
  CopyableText,
  DeviceCode,
  Switch,
  TechDetails,
} from './common';
import { GitHubMark } from './marks';
import { githubPermissions } from '../model/github-permissions';

/** What each GitHub tool lets Circle do, in plain words. */
const capabilities = [
  [
    'github_connection',
    () => t('check the connection and Circle repository access'),
  ],
  [
    'github_candidate',
    () => t('inspect the exact commit and files before publishing'),
  ],
  ['github_checks', () => t('read pull request checks')],
  ['github_logs', () => t('read failed CI logs')],
  ['github_retry', () => t('retry failed CI jobs after approval')],
  ['github_publish', () => t('publish a reviewed draft PR after approval')],
] as const;

/**
 * The GitHub connection, laid out as a connector page: a summary with the
 * state and the one action that fits it, then repositories, sign-in and
 * permissions. `integration` adds the on/off switch when the card is the
 * plugin's page; `onTry` drafts an example once an account is connected.
 */
export function GitHubConnectionCard({
  embedded = false,
  integration,
  onTry,
  tryError,
}: {
  embedded?: boolean;
  integration?: {
    enabled: boolean;
    onToggle: (value: boolean) => void;
    feedback?: ReactNode;
  };
  onTry?: () => void;
  tryError?: string;
}) {
  const { snapshot, runtime } = useRuntime();
  const extension = snapshot.extensions.find(
    (item) => item.name === 'github' && item.scope === 'bundled',
  );
  const candidate = extension?.view as GitHubConnectionState | undefined;
  const view = candidate?.provider === 'github' ? candidate : undefined;
  const permissions = view ? githubPermissions(view) : undefined;
  const available = runtime.mode === 'live' && extension?.enabled && !!view;
  const loading =
    runtime.mode === 'live' && extension?.enabled && !extension.error && !view;
  const loadFailed =
    runtime.mode === 'live' && extension?.enabled && !!extension.error && !view;
  const [storage, setStorage] = useState<'encrypted' | 'session'>('encrypted');
  const [busyAction, setBusyAction] = useState('');
  const busy = !!busyAction;
  const commandRevision = useRef(0);
  const [error, setError] = useState('');
  useEffect(() => {
    setError('');
  }, [view?.epoch, view?.state]);
  const failure = error || view?.error || extension?.error;
  const storageUnavailable =
    !!failure &&
    /secure (?:credential )?storage.*unavailable|encrypt.*(?:unavailable|not available)/i.test(
      failure,
    );
  const expired =
    !!failure &&
    /authorization expired|HTTP 401|Bad credentials/i.test(failure);
  const denied = !!failure && /permission denied|HTTP 403/i.test(failure);
  const reentry = !!failure && /sign-in must be entered again/i.test(failure);
  const requestFailed =
    !!failure &&
    /GitHub request failed|network|ECONN|ENOTFOUND|fetch failed|timed? ?out/i.test(
      failure,
    );
  async function command(verb: string, params?: Record<string, unknown>) {
    const revision = ++commandRevision.current;
    setBusyAction(verb);
    setError('');
    try {
      const result = await runtime.command(
        'github',
        verb + (params ? ' ' + JSON.stringify(params) : ''),
      );
      if (result && 'error' in result && result.error)
        throw Error(String(result.error));
    } catch (reason) {
      if (revision !== commandRevision.current) return;
      setError(String(reason));
    } finally {
      if (revision === commandRevision.current) setBusyAction('');
    }
  }
  const attention = loadFailed || view?.state === 'error' || !!view?.error;
  const connected = view?.state === 'connected' && !!view.account;
  const code =
    view?.state === 'authorizing' &&
    view.authorizationPhase !== 'verifying-account'
      ? view.authorization?.code || undefined
      : undefined;
  const chip =
    !extension || runtime.mode !== 'live'
      ? { text: t('not available'), tone: 'neutral' as const }
      : !extension.enabled
        ? { text: t('turned off'), tone: 'neutral' as const }
        : loading
          ? { text: t('loading…'), tone: 'neutral' as const }
          : attention
            ? { text: t('needs attention'), tone: 'amber' as const }
            : connected
              ? {
                  text: t('connected as {account}', {
                    account: view!.account!.login,
                  }),
                  tone: 'green' as const,
                }
              : view?.state === 'authorizing'
                ? { text: t('connecting…'), tone: 'blue' as const }
                : { text: t('not connected'), tone: 'neutral' as const };
  const status = !available
    ? loading
      ? t('loading GitHub integration')
      : loadFailed
        ? ''
        : integration
          ? t('Turn on GitHub to connect your account.')
          : t(
              'GitHub connection is unavailable; enable the bundled GitHub extension in Circle desktop.',
            )
    : view.state === 'authorizing'
      ? view.authorizationPhase === 'verifying-account'
        ? t('verifying GitHub account')
        : code && view.authorization?.url
          ? t('waiting for GitHub authorization')
          : t('preparing GitHub authorization code')
      : connected
        ? view.storage === 'session'
          ? t('GitHub connection lasts only for this Circle session.')
          : t('Repository access follows your GitHub account permissions.')
        : t(
            'Connect your GitHub account to read pull request checks and CI, and to publish reviewed changes after your approval.',
          );
  const usable = capabilities.filter(
    ([tool]) => available && !extension.error && extension.tools.includes(tool),
  );
  return (
    <section
      className={'github-connector' + (embedded ? ' embedded' : '')}
      id="github-connection"
      aria-labelledby="github-connection-title"
    >
      <div className={`${cardClass()} github-summary`}>
        <div className={`${CARD_PARTS.head} github-summary-head`}>
          <span className={`${CARD_PARTS.mark} github-mark`}>
            <GitHubMark />
          </span>
          <div className={`${CARD_PARTS.titles} github-summary-title`}>
            <h2 className={CARD_PARTS.title} id="github-connection-title">
              {t('GitHub account')}
            </h2>
            <span role="status">
              <Badge tone={chip.tone}>{chip.text}</Badge>
            </span>
          </div>
          {integration && (
            <Switch
              label={t('enable {name}', { name: 'GitHub' })}
              checked={integration.enabled}
              onChange={integration.onToggle}
            />
          )}
        </div>
        <div
          className={`${CARD_PARTS.body} ${CARD_PARTS.stack} github-summary-body`}
        >
          {integration?.feedback}
          {status && (
            <p className="github-status" role={loading ? 'status' : undefined}>
              {status}
            </p>
          )}
          {!available && !loading && !integration && (
            <NavLink to="/page/extensions">{t('extensions')}</NavLink>
          )}
          {available && code && (
            <DeviceCode
              prompt={t('enter this code in your browser')}
              code={code}
            />
          )}
          {failure && (
            <div
              className={`${errorClass({ inline: true, framed: true })} github-alert`}
              role="alert"
            >
              <CircleAlert
                size={16}
                className={ERROR_PARTS.icon}
                aria-hidden="true"
              />
              <div className={ERROR_PARTS.body}>
                <p className={ERROR_PARTS.title}>
                  {loadFailed
                    ? t('GitHub integration could not be loaded.')
                    : reentry
                      ? t('The saved GitHub sign-in needs to be entered again.')
                      : storageUnavailable
                        ? t('Secure credential storage is unavailable.')
                        : expired
                          ? t('GitHub authorization has expired.')
                          : denied
                            ? t('GitHub denied access to this repository.')
                            : requestFailed
                              ? t(
                                  'GitHub could not be reached or the request failed.',
                                )
                              : t('GitHub action could not be completed.')}
                </p>
                <p className={ERROR_PARTS.text}>
                  {reentry
                    ? t(
                        'Circle now keeps sign-ins in a file only this account can read, and the earlier one could not be moved there. Sign in again below. Edits are kept.',
                      )
                    : storageUnavailable
                      ? t(
                          'To continue without saving your sign-in, choose sign out when Circle closes, then start again.',
                        )
                      : expired
                        ? t(
                            'Reconnect this GitHub account here. Your edits are kept.',
                          )
                        : denied
                          ? t(
                              'Review this account’s repository permissions on GitHub before retrying. Your edits are kept.',
                            )
                          : requestFailed
                            ? t(
                                'Check your network and retry the read when ready. Your edits are kept.',
                              )
                            : t(
                                'Review the connection and try the action again. Your edits are kept.',
                              )}
                </p>
                <details className={ERROR_PARTS.more}>
                  <summary>
                    <ChevronRight
                      size={12}
                      className={BASE.icon}
                      aria-hidden="true"
                    />
                    {t('technical details')}
                  </summary>
                  <CopyableText
                    text={failure}
                    tabIndex={0}
                    label={t('copy error details')}
                  />
                </details>
              </div>
            </div>
          )}
          {available && (
            <div className="github-actions">
              {view.state === 'authorizing' ? (
                <>
                  {code && view.authorization?.url && (
                    <Button
                      className="primary"
                      disabled={!desktopHost()?.openExternal}
                      onClick={async () => {
                        try {
                          await desktopHost()?.openExternal?.(
                            view.authorization!.url!,
                          );
                        } catch (reason) {
                          setError(String(reason));
                        }
                      }}
                    >
                      {t('open GitHub')}
                    </Button>
                  )}
                  <Button
                    disabled={busy && busyAction !== 'connect'}
                    onClick={() => command('cancel', { epoch: view.epoch })}
                  >
                    {t('cancel')}
                  </Button>
                </>
              ) : view.state === 'connected' ? (
                <>
                  {onTry && (
                    <Button className="github-try" onClick={onTry}>
                      {t('try in a conversation')}
                    </Button>
                  )}
                  <Button disabled={busy} onClick={() => command('status')}>
                    {t('refresh')}
                  </Button>
                  <Button
                    className="danger github-disconnect"
                    disabled={busy}
                    onClick={() => command('disconnect', { epoch: view.epoch })}
                  >
                    {t('disconnect')}
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    className="primary"
                    disabled={busy}
                    onClick={() => void command('connect', { storage })}
                  >
                    {t('connect GitHub')}
                  </Button>
                  <Button disabled={busy} onClick={() => command('status')}>
                    {t('refresh')}
                  </Button>
                </>
              )}
            </div>
          )}
          {tryError && (
            <p className="github-message" role="alert">
              {tryError}
            </p>
          )}
          {available &&
            view.lastAuthorizationOutcome === 'cancelled-before-code' && (
              <p className="github-message" role="status">
                {t(
                  'GitHub authorization was cancelled before a code was ready. No new connection was established.',
                )}
              </p>
            )}
          {available && view.lastAuthorizationOutcome === 'cancelled' && (
            <p className="github-message" role="status">
              {t('GitHub authorization was cancelled.')}
            </p>
          )}
          {available &&
            view.state === 'disconnected' &&
            view.remoteRevocation === 'unconfirmed' && (
              <p className="github-message">
                {t(
                  'Disconnected from Circle. GitHub authorization revocation is not confirmed.',
                )}
              </p>
            )}
        </div>
      </div>
      {available &&
        view.state !== 'connected' &&
        view.state !== 'authorizing' && (
          <section
            className={`${cardClass()} github-section`}
            aria-labelledby="github-sign-in-title"
          >
            <div className={CARD_PARTS.head}>
              <h3 className={CARD_PARTS.title} id="github-sign-in-title">
                {t('sign-in')}
              </h3>
            </div>
            <div className={`${CARD_PARTS.body} ${CARD_PARTS.stack}`}>
              <div
                className={`${RADIO_PARTS.cards} github-choices`}
                role="radiogroup"
                aria-labelledby="github-sign-in-title"
              >
                {(
                  [
                    [
                      'encrypted',
                      t('stay signed in on this computer'),
                      t(
                        'Your sign-in is kept in a file only this account can read.',
                      ),
                    ],
                    [
                      'session',
                      t('sign out when Circle closes'),
                      t('You sign in again the next time.'),
                    ],
                  ] as const
                ).map(([value, title, note]) => (
                  <label key={value} className={radioClass({ card: true })}>
                    <input
                      type="radio"
                      aria-label={title}
                      name="github-storage"
                      value={value}
                      checked={storage === value}
                      onChange={() => setStorage(value)}
                    />
                    <span className={RADIO_PARTS.text}>
                      <span className={RADIO_PARTS.title}>{title}</span>
                      <span className={RADIO_PARTS.hint}>{note}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          </section>
        )}
      {available && (
        <section
          className={`${cardClass()} github-section`}
          aria-labelledby="github-permissions-title"
        >
          <div className={CARD_PARTS.head}>
            <h3 className={CARD_PARTS.title} id="github-permissions-title">
              {t('permissions')}
            </h3>
          </div>
          <div className={`${CARD_PARTS.body} ${CARD_PARTS.stack}`}>
            <p className={`${CARD_PARTS.note} github-section-note`}>
              {t(
                'Circle uses your connected GitHub credentials for the current workspace repository. GitHub decides which actions are allowed.',
              )}
            </p>
            {usable.length > 0 && (
              <>
                <p className={`${CARD_PARTS.note} github-section-note`}>
                  {t('what Circle can do')}
                </p>
                <ul className={`${CARD_PARTS.checks} github-capabilities`}>
                  {usable.map(([tool, label]) => (
                    <li key={tool}>
                      <Check size={14} aria-hidden="true" />
                      <span>{label()}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!connected && (
              <p className={`${CARD_PARTS.note} github-section-note`}>
                {t(
                  'Repository tools appear after connecting an account. Writes require approval; merging remains your decision.',
                )}
              </p>
            )}
            <TechDetails
              className="context-source github-permissions"
              summary={t('permission details')}
            >
              <p>
                {t('additional requested permissions')}:{' '}
                {permissions?.requested === undefined
                  ? t('not reported')
                  : permissions.requested.length
                    ? permissions.requested.join(', ')
                    : t('none')}
              </p>
              {permissions?.requested?.includes('workflow') && (
                <p className={`${BASE.meta} panel-note`}>
                  {t(
                    'workflow allows creating or updating GitHub Actions workflow files.',
                  )}
                </p>
              )}
              <p>
                {t('permissions reported by GitHub')}:{' '}
                {permissions?.granted === undefined
                  ? t('GitHub has not reported granted permissions.')
                  : permissions.granted.length
                    ? permissions.granted.join(', ')
                    : t('GitHub reported no permissions.')}
              </p>
            </TechDetails>
          </div>
        </section>
      )}
    </section>
  );
}

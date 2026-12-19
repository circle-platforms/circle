import { BANNER_PARTS, bannerClass } from 'circle-design/components/banner';
import { kvClass } from 'circle-design/components/description-list';
import { TriangleAlert } from 'lucide-react';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { FORM_PARTS } from 'circle-design/components/form';
import { BASE } from 'circle-design/base';
import './HubConnectionCard.css';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useRuntime } from '../app/context';
import { desktopHost } from '../host';
import { locale, t } from '../i18n';
import type { CertificateChallenge } from '../model/types';
import { Button, CopyButton, DeviceCode, FIELD } from './common';

export interface HubSignInInfo {
  url: string;
  code?: string;
}

/** What finding a Hub at a typed address or signing in says, in the window's language; anything else as it is. */
export function hubErrorText(message: string): string {
  const nowhere = /no Circle Hub answers at (.+)$/.exec(message);
  if (nowhere)
    return t('no Circle Hub answers at {addresses}', {
      // The addresses tried, as a list in the window's language
      addresses: new Intl.ListFormat(locale(), { type: 'disjunction' }).format(
        (nowhere[1] ?? '').split(/, | or /),
      ),
    });
  const known: [string, () => string][] = [
    [
      'type the address of a Circle Hub',
      () => t('type the IP address of your Hub'),
    ],
    [
      'that is not a web address',
      () => t('that is not an IP address or a web address'),
    ],
    [
      'a Hub address starts with https:// or http://',
      () => t('a Hub address starts with https:// or http://'),
    ],
    [
      'a Hub address carries no user name or password',
      () =>
        t(
          'type your user name and password on the Hub’s page, not in its address',
        ),
    ],
    [
      'a Hub address has no query or fragment',
      () => t('a Hub address has no query or fragment'),
    ],
    [
      'type the Hub address without a path',
      () => t('type the Hub address without a path'),
    ],
    [
      'You must change your initial password on the Hub page before connecting.',
      () =>
        t(
          'You must change your initial password on the Hub page before connecting.',
        ),
    ],
  ];
  return known.find(([english]) => message.includes(english))?.[1]() ?? message;
}

export function HubReloginForm({
  username,
  address,
  onSuccess,
  className,
}: {
  username: string;
  address?: string;
  onSuccess?: () => void;
  className?: string;
}) {
  const { runtime } = useRuntime();
  const userId = useId();
  const passwordId = useId();
  const [account, setAccount] = useState(username);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [mustChangeNotice, setMustChangeNotice] = useState('');

  useEffect(() => {
    setAccount(username);
  }, [username]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const user = account.trim();
    const pass = password;
    if (!user || !pass) {
      setError(t('Enter your Hub password.'));
      return;
    }
    setBusy(true);
    setError('');
    setMustChangeNotice('');
    try {
      const reply = (await runtime.request('hub-login', {
        ...(address ? { address } : {}),
        username: user,
        password: pass,
      })) as { mustChangePassword?: boolean; message?: string } | undefined;
      if (reply?.mustChangePassword) {
        setMustChangeNotice(
          reply.message
            ? hubErrorText(reply.message)
            : t(
                'You must change your initial password on the Hub page before connecting.',
              ),
        );
      } else {
        onSuccess?.();
      }
    } catch (reason) {
      setError(
        hubErrorText(reason instanceof Error ? reason.message : String(reason)),
      );
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  return (
    <form
      className={className ? `hub-relogin ${className}` : 'hub-relogin'}
      onSubmit={submit}
    >
      <p className={BANNER_PARTS.text} role="note">
        {t(
          'Your Hub sign-in expired or was revoked. Enter your password to reconnect in place without losing this conversation.',
        )}
      </p>
      <div className={FORM_PARTS.row}>
        <div className={FIELD_PARTS.field}>
          <label className={FIELD_PARTS.label} htmlFor={userId}>
            {t('user name')}
          </label>
          <input
            className={FIELD}
            id={userId}
            name="username"
            value={account}
            onChange={(event) => setAccount(event.target.value)}
            autoComplete="username"
            spellCheck={false}
            maxLength={512}
            disabled={busy}
          />
        </div>
        <div className={FIELD_PARTS.field}>
          <label className={FIELD_PARTS.label} htmlFor={passwordId}>
            {t('password')}
          </label>
          <input
            className={FIELD}
            id={passwordId}
            name="password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            autoComplete="current-password"
            maxLength={2048}
            disabled={busy}
          />
        </div>
      </div>
      {mustChangeNotice && (
        <p className={BANNER_PARTS.text} role="note">
          {mustChangeNotice}
        </p>
      )}
      {error && (
        <p className={BANNER_PARTS.text} role="alert">
          {error}
        </p>
      )}
      {/* The design library's actions row, last in a banner that holds a form. */}
      <div className={BASE.actions}>
        <Button
          className="primary"
          type="submit"
          disabled={busy || !account.trim() || !password}
        >
          {busy ? t('connecting…') : t('sign in')}
        </Button>
      </div>
    </form>
  );
}

export function HubSignInGuidance({
  signIn,
  statusClassName,
  statusRole,
  hint,
}: {
  signIn: HubSignInInfo;
  statusClassName?: string;
  statusRole?: 'status';
  hint?: string;
}) {
  return (
    <>
      <p className={statusClassName} role={statusRole}>
        {t('sign in on the Hub’s page with your Hub user name and password')}
      </p>
      {hint && <p className={BASE.meta}>{hint}</p>}
      {signIn.code && (
        <DeviceCode
          prompt={t('then enter this code there')}
          code={signIn.code}
        />
      )}
    </>
  );
}

export function HubSignInButtons({
  signIn,
  onOpenError,
}: {
  signIn: HubSignInInfo;
  onOpenError: (message: string) => void;
}) {
  const https = signIn.url.startsWith('https://');
  return (
    <>
      <Button
        className="primary"
        type="button"
        disabled={!https || !desktopHost()?.openExternal}
        onClick={async () => {
          onOpenError('');
          try {
            await desktopHost()?.openExternal?.(signIn.url);
          } catch (reason) {
            onOpenError(String(reason));
          }
        }}
      >
        {t('open the Hub’s page')}
      </Button>
      <CopyButton text={signIn.url} label={t('copy link')} />
    </>
  );
}

export function CertificateTrustPrompt({
  certificate,
  busy,
  connectAfterTrust,
  onTrust,
  onCancel,
}: {
  certificate: CertificateChallenge;
  busy: boolean;
  connectAfterTrust: boolean;
  onTrust: (permanent: boolean) => void;
  onCancel?: () => void;
}) {
  return (
    <div
      className={`${bannerClass({ tone: 'warn' })} hub-cert`}
      role="region"
      aria-label={t('Verify the certificate before connecting.')}
    >
      <div className={BANNER_PARTS.in}>
        <TriangleAlert
          className={BANNER_PARTS.icon}
          size={16}
          aria-hidden="true"
        />
        {/* The design library's banner that holds facts: the title, the facts, a note
            for a public address, then the actions row, one under another. */}
        <div className={BANNER_PARTS.body}>
          <strong className={BANNER_PARTS.title}>
            {t('Verify the certificate before connecting.')}
          </strong>
          <dl className={`${kvClass()} hub-cert-facts`}>
            <dt>{t('Certificate host')}</dt>
            <dd>
              <code>{certificate.host}</code>
            </dd>
            <dt>{t('SHA-256 fingerprint')}</dt>
            <dd>
              <code className="hub-cert-fingerprint" tabIndex={0}>
                {certificate.fingerprint256 || certificate.fingerprint}
              </code>
            </dd>
            <dt>{t('Certificate subject')}</dt>
            <dd>{certificate.subject}</dd>
            <dt>{t('Certificate valid until')}</dt>
            <dd>{certificate.validTo}</dd>
          </dl>
          {!certificate.privateHost && (
            <p className={BANNER_PARTS.text}>
              {t(
                'Only internal network addresses can be saved permanently; public addresses must be confirmed each time.',
              )}
            </p>
          )}
          <div className={BASE.actions}>
            {certificate.privateHost && (
              <Button
                className="primary"
                type="button"
                disabled={busy}
                onClick={() => onTrust(true)}
              >
                {connectAfterTrust
                  ? t('Trust permanently and connect')
                  : t('Trust permanently and reconnect')}
              </Button>
            )}
            <Button
              className={certificate.privateHost ? undefined : 'primary'}
              type="button"
              disabled={busy}
              onClick={() => onTrust(false)}
            >
              {connectAfterTrust
                ? t('Trust once and connect')
                : t('Trust once')}
            </Button>
            {onCancel && (
              <Button type="button" disabled={busy} onClick={onCancel}>
                {t('cancel')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

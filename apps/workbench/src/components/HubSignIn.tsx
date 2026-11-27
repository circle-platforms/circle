import { desktopHost } from '../host';
import { t } from '../i18n';
import type { CertificateChallenge } from '../model/types';
import { Button, CopyButton, DeviceCode } from './common';

export interface HubSignInInfo {
  url: string;
  code?: string;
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
      {hint && <p className="muted small">{hint}</p>}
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
      className="hub-cert"
      role="region"
      aria-label={t('Verify the certificate before connecting.')}
    >
      <p className="hub-cert-title">
        {t('Verify the certificate before connecting.')}
      </p>
      <dl className="hub-cert-facts">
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
        <p className="hub-status">
          {t(
            'Only internal network addresses can be saved permanently; public addresses must be confirmed each time.',
          )}
        </p>
      )}
      <div className="hub-actions hub-cert-actions">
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
          {connectAfterTrust ? t('Trust once and connect') : t('Trust once')}
        </Button>
        {onCancel && (
          <Button type="button" disabled={busy} onClick={onCancel}>
            {t('cancel')}
          </Button>
        )}
      </div>
    </div>
  );
}

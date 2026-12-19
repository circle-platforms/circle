import { CARD_PARTS, cardClass } from 'circle-design/components/card';
import { ERROR_PARTS, errorClass } from 'circle-design/components/error-state';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import { FORM_PARTS } from 'circle-design/components/form';
import { BASE } from 'circle-design/base';
import './HubConnectionCard.css';
import { CircleAlert } from 'lucide-react';
import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { useRuntime } from '../app/context';
import { t, tn } from '../i18n';
import { HUB_SERVER, mcpDisplayStatus } from '../model/remote-bot';
import type { CertificateChallenge, McpServer } from '../model/types';
import { Badge, Button, CARD_STACK, Switch, FIELD } from './common';
import {
  CertificateTrustPrompt,
  hubErrorText,
  HubReloginForm,
  HubSignInButtons,
  HubSignInGuidance,
} from './HubSignIn';

export { HUB_SERVER, hubErrorText };

/**
 * The state of a connection an extension keeps as an MCP server entry, as its card shows it: connected, waiting for its
 * sign-in, needing a reload to take a change, or not connected (also when there is no entry yet).
 */
export function connectionChip(row: McpServer | undefined): {
  tone: 'neutral' | 'green' | 'amber' | 'blue';
  text: string;
} {
  switch (mcpDisplayStatus(row)) {
    case 'waiting for sign-in':
      return { tone: 'blue', text: t('waiting for sign-in') };
    case 're-authorization required':
      return { tone: 'amber', text: t('re-authorization required') };
    case 'login required':
      return { tone: 'amber', text: t('sign-in required') };
    case 'connected':
      return { tone: 'green', text: t('connected') };
    case 'reload required':
      return { tone: 'amber', text: t('reload required') };
    case 'error':
      return { tone: 'amber', text: t('not connected') };
    default:
      return { tone: 'neutral', text: t('not connected') };
  }
}

/** What the core said of the components the Hub listed and it left out (hub-connect, hub-login): one line each. */
function leftOutOf(reply: unknown): string[] {
  const lines = (reply as { componentsLeftOut?: unknown } | undefined)
    ?.componentsLeftOut;
  return Array.isArray(lines)
    ? lines.filter((line): line is string => typeof line === 'string')
    : [];
}

/** The Hub's address as a person reads it: the origin of its MCP endpoint. */
function hubAddress(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

/**
 * The Hub connection: a Hub's address becomes the MCP entry named Hub, and its sign-in shows here, with the code to
 * type on the Hub's page when the Hub offers sign-in by code. No address is built in.
 */
export function HubConnectionCard({
  integration,
}: {
  integration: {
    enabled: boolean;
    onToggle: (enabled: boolean) => void;
    feedback?: ReactNode;
  };
}) {
  const { snapshot, runtime } = useRuntime();
  const [address, setAddress] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [mustChangeNotice, setMustChangeNotice] = useState('');
  // The components the Hub listed that were left out, told once after connecting
  const [leftOut, setLeftOut] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pendingCert, setPendingCert] = useState<{
    address: string;
    certificate: CertificateChallenge;
  } | null>(null);
  const extension = snapshot.extensions.find(
    (item) => item.name === 'hub' && item.scope === 'bundled',
  );
  const available =
    runtime.mode === 'live' &&
    integration.enabled &&
    !!extension?.enabled &&
    !extension.error;
  const row = snapshot.mcp.find((item) => item.name === HUB_SERVER);
  const signIn = row?.signIn;
  const activeCertificate = row?.certificate ?? pendingCert?.certificate;
  // What finding a Hub said belongs to the address form: once there is a Hub, it is past
  const present = !!row;
  useEffect(() => {
    if (present) {
      setError('');
      setPendingCert(null);
    }
  }, [present]);
  useEffect(() => {
    if (row?.status === 'connected') setMustChangeNotice('');
  }, [row?.status]);
  useEffect(() => {
    if (!present) setLeftOut([]);
  }, [present]);
  const chip = connectionChip(row);
  async function run(kind: string, payload: Record<string, unknown> = {}) {
    setBusy(true);
    setError('');
    try {
      const reply = await runtime.request(kind, payload);
      return { ok: true as const, reply };
    } catch (reason) {
      const cert =
        reason && typeof reason === 'object' && 'certificate' in reason
          ? (reason as { certificate?: CertificateChallenge }).certificate
          : undefined;
      if (kind === 'hub-connect' && cert) {
        setPendingCert({
          address: String(payload.address ?? address),
          certificate: cert,
        });
        return { ok: false as const };
      }
      setError(
        hubErrorText(reason instanceof Error ? reason.message : String(reason)),
      );
      return { ok: false as const };
    } finally {
      setBusy(false);
    }
  }
  async function connect(event: FormEvent) {
    event.preventDefault();
    setPendingCert(null);
    setMustChangeNotice('');
    setLeftOut([]);
    const user = username.trim();
    const pass = password;
    if (!user && !pass) {
      const result = await run('hub-connect', { address });
      if (result.ok) {
        setAddress('');
        setLeftOut(leftOutOf(result.reply));
      }
      return;
    }
    if (!user || !pass) {
      setError(
        t(
          'Enter both Hub user name and password, or leave both empty to sign in in the browser.',
        ),
      );
      return;
    }
    const result = await run('hub-login', {
      address,
      username: user,
      password: pass,
    });
    setPassword('');
    if (result.ok) {
      setAddress('');
      setUsername('');
      const data = result.reply as
        { mustChangePassword?: boolean; message?: string } | undefined;
      setLeftOut(leftOutOf(result.reply));
      if (data?.mustChangePassword) {
        setMustChangeNotice(
          data.message
            ? hubErrorText(data.message)
            : t(
                'You must change your initial password on the Hub page before connecting.',
              ),
        );
      }
    }
  }
  async function trustAndConnect(permanent: boolean) {
    const cert = activeCertificate;
    if (!cert) return;
    if (row?.certificate) {
      await run('trust-certificate', {
        host: cert.host,
        fingerprint: cert.fingerprint,
        permanent,
        server: HUB_SERVER,
      });
      return;
    }
    const targetAddress = pendingCert?.address ?? address;
    setBusy(true);
    setError('');
    try {
      await runtime.request('trust-certificate', {
        host: cert.host,
        fingerprint: cert.fingerprint,
        permanent,
        reload: false,
      });
      setPendingCert(null);
      const reply = await runtime.request('hub-connect', {
        address: targetAddress,
      });
      setAddress('');
      setLeftOut(leftOutOf(reply));
    } catch (reason) {
      const retryCert =
        reason && typeof reason === 'object' && 'certificate' in reason
          ? (reason as { certificate?: CertificateChallenge }).certificate
          : undefined;
      if (retryCert) {
        setPendingCert({ address: targetAddress, certificate: retryCert });
      } else {
        setError(
          hubErrorText(
            reason instanceof Error ? reason.message : String(reason),
          ),
        );
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <section
      className={CARD_STACK}
      id="hub-connection"
      aria-labelledby="hub-connection-title"
    >
      <div className={`${cardClass()} hub-summary`}>
        <div className={`${CARD_PARTS.head} hub-summary-head`}>
          <div className={`${CARD_PARTS.titles} hub-summary-title`}>
            <h2 className={CARD_PARTS.title} id="hub-connection-title">
              {t('Hub connection')}
            </h2>
            <span role="status">
              <Badge tone={chip.tone}>{chip.text}</Badge>
            </span>
          </div>
          <Switch
            label={t('enable {name}', { name: 'Hub' })}
            checked={integration.enabled}
            onChange={integration.onToggle}
          />
        </div>
        <div
          className={`${CARD_PARTS.body} ${CARD_PARTS.stack} hub-summary-body`}
        >
          {integration.feedback}
          {!row && (
            <p className={CARD_PARTS.note}>
              {t(
                'Type your Hub’s IP address. Circle then opens the Hub’s page, where you sign in with your Hub user name and password.',
              )}
            </p>
          )}
          {available && !row && (
            // The form lays out as if it were not there, as the design library's Hub
            // sign-in form does: the address field, then the user name and password, in
            // the card's own rhythm.
            <form className={BASE.contents} onSubmit={connect}>
              <div className={FIELD_PARTS.field}>
                <label className={FIELD_PARTS.label} htmlFor="hub-address">
                  {t('hub IP address')}
                </label>
                <div className={FIELD_PARTS.row}>
                  <input
                    className={FIELD}
                    id="hub-address"
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                    placeholder="192.0.2.10"
                    autoComplete="off"
                    spellCheck={false}
                    maxLength={2048}
                    disabled={busy}
                  />
                  <Button
                    className="primary"
                    type="submit"
                    disabled={busy || !address.trim()}
                  >
                    {busy ? t('connecting…') : t('connect')}
                  </Button>
                </div>
              </div>
              <div className={FORM_PARTS.row}>
                <div className={FIELD_PARTS.field}>
                  <label className={FIELD_PARTS.label} htmlFor="hub-username">
                    {t('user name')}
                  </label>
                  <input
                    className={FIELD}
                    id="hub-username"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    autoComplete="username"
                    spellCheck={false}
                    maxLength={512}
                    disabled={busy}
                  />
                </div>
                <div className={FIELD_PARTS.field}>
                  <label className={FIELD_PARTS.label} htmlFor="hub-password">
                    {t('password')}
                  </label>
                  <input
                    className={FIELD}
                    id="hub-password"
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    autoComplete="current-password"
                    maxLength={2048}
                    disabled={busy}
                  />
                </div>
              </div>
            </form>
          )}
          {row && (
            <p className={CARD_PARTS.note}>
              {t('Hub at {address}', { address: hubAddress(row.url) })}
              {(row.status === 'connected' || row.mcpConnected) &&
                ' · ' +
                  tn(
                    row.tools.length,
                    '{n} tool available',
                    '{n} tools available',
                  )}
            </p>
          )}
          {mustChangeNotice && (
            <p className={CARD_PARTS.note} role="note">
              {mustChangeNotice}
            </p>
          )}
          {leftOut.length > 0 && (
            <p className={CARD_PARTS.note} role="note">
              {t('Hub components left out: {list}', {
                list: leftOut.join('; '),
              })}
            </p>
          )}
          {available && signIn && (
            <HubSignInGuidance
              signIn={signIn}
              statusClassName={CARD_PARTS.note}
            />
          )}
          {available && activeCertificate && !signIn && (
            <CertificateTrustPrompt
              certificate={activeCertificate}
              busy={busy}
              connectAfterTrust={!row && !!pendingCert}
              onTrust={(permanent) => void trustAndConnect(permanent)}
              onCancel={
                !row && pendingCert ? () => setPendingCert(null) : undefined
              }
            />
          )}
          {available && row?.loginRequired && !signIn && !activeCertificate && (
            <HubReloginForm
              username={row.loginRequired.username}
              address={row.url}
            />
          )}
          {available &&
            row?.status === 'error' &&
            !signIn &&
            !row.certificate &&
            !row.loginRequired &&
            row.error && (
              <div
                className={`${errorClass({ inline: true, framed: true })} hub-alert`}
                role="alert"
              >
                <CircleAlert
                  size={16}
                  className={ERROR_PARTS.icon}
                  aria-hidden="true"
                />
                <div className={ERROR_PARTS.body}>
                  {!row.mcpConnected && (
                    <p className={ERROR_PARTS.title}>
                      {t('The Hub could not be connected.')}
                    </p>
                  )}
                  <div className={ERROR_PARTS.server}>
                    <p>{row.error}</p>
                  </div>
                </div>
              </div>
            )}
          {error && (
            <p className={CARD_PARTS.note} role="alert">
              {error}
            </p>
          )}
          {available && row && (
            <div className={BASE.actions}>
              {signIn && (
                <HubSignInButtons signIn={signIn} onOpenError={setError} />
              )}
              {(row.status === 'error' ||
                row.status === 'reload required' ||
                row.status === 're-authorization required') &&
                !row.loginRequired &&
                !signIn && (
                  <Button
                    disabled={busy}
                    onClick={() =>
                      void run(
                        row.status === 're-authorization required'
                          ? 'mcp.reload-server'
                          : 'reload',
                        row.status === 're-authorization required'
                          ? { name: HUB_SERVER }
                          : {},
                      )
                    }
                  >
                    {t('retry')}
                  </Button>
                )}
              <Button
                className="hub-disconnect"
                disabled={busy}
                onClick={() => {
                  setMustChangeNotice('');
                  void run('hub-disconnect');
                }}
              >
                {t('disconnect')}
              </Button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

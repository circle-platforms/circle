import { BROWSER_PARTS } from 'circle-design/components/browser';
import { DIALOG_PARTS, dialogClass } from 'circle-design/components/dialog';
import { radioGroupClass } from 'circle-design/components/radio';
import { FIELD_PARTS } from 'circle-design/components/text-field';
import {
  REQUEST_PARTS,
  requestClass,
} from 'circle-design/components/permission-request';
import { BASE } from 'circle-design/base';
import { useEffect, useId, useRef, useState } from 'react';
import { Globe, KeyRound } from 'lucide-react';
import { desktopHost } from '../host';
import { useRuntime } from '../app/context';
import { Button, FIELD_BLOCK, OptionRow } from '../components/common';
import { dialogSource } from '../model/browser';
import type {
  BrowserCertificateChoice,
  BrowserDialog,
} from '../../../desktop/src/contracts';
import { t } from '../i18n';

const title = (dialog: BrowserDialog) =>
  dialog.type === 'beforeunload'
    ? t('leave site?')
    : dialog.type === 'auth'
      ? dialog.proxy
        ? t('the proxy {host} asks you to sign in', { host: dialog.origin })
        : t('sign in to {host}', { host: dialog.origin })
      : t('{host} says', { host: dialogSource(dialog) || t('this page') });
const body = (dialog: BrowserDialog) =>
  dialog.type === 'beforeunload'
    ? t('Changes you made may not be saved.')
    : dialog.type === 'auth'
      ? (dialog.realm ?? '')
      : dialog.message;

/** One answer per dialog, from wherever the person answers it. */
function useAnswer(sessionId: string, dialog: BrowserDialog) {
  const { notify } = useRuntime();
  const [text, setText] = useState(dialog.defaultPrompt);
  // A sign-in's password stays here and goes only to the browser
  const [password, setPassword] = useState('');
  const [sent, setSent] = useState(false);
  useEffect(() => {
    setText(dialog.defaultPrompt);
    setPassword('');
    setSent(false);
  }, [dialog.id, dialog.defaultPrompt]);
  const answer = (accept: boolean) => {
    if (sent || dialog.answering) return;
    setSent(true);
    const auth = dialog.type === 'auth' && accept;
    void desktopHost()!
      .browserDialog(
        sessionId,
        dialog.id,
        accept,
        dialog.type === 'prompt' || auth ? text : undefined,
        auth ? password : undefined,
      )
      .catch(() => {
        setSent(false);
        notify(t('the dialog was already answered'));
      });
  };
  return {
    text,
    setText,
    password,
    setPassword,
    answer,
    busy: sent || !!dialog.answering,
  };
}

/** What the person types into a dialog: a prompt's answer, or a sign-in's name and password. */
function Fields({
  dialog,
  form,
  focus,
}: {
  dialog: BrowserDialog;
  form: ReturnType<typeof useAnswer>;
  focus?: boolean;
}) {
  const { text, setText, password, setPassword, answer, busy } = form;
  const enter = (event: React.KeyboardEvent) => {
    if (event.key === 'Enter') answer(true);
  };
  if (dialog.type === 'prompt')
    return (
      <input
        className={FIELD_BLOCK}
        aria-label={t('dialog answer')}
        value={text}
        disabled={busy}
        autoFocus={focus}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={enter}
      />
    );
  if (dialog.type !== 'auth') return null;
  return (
    <div className={FIELD_PARTS.control}>
      <input
        className={FIELD_BLOCK}
        aria-label={t('user name')}
        placeholder={t('user name')}
        autoComplete="off"
        value={text}
        disabled={busy}
        autoFocus={focus}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={enter}
      />
      <input
        className={FIELD_BLOCK}
        type="password"
        aria-label={t('password')}
        placeholder={t('password')}
        autoComplete="off"
        value={password}
        disabled={busy}
        onChange={(event) => setPassword(event.target.value)}
        onKeyDown={enter}
      />
    </div>
  );
}

const Buttons = ({
  dialog,
  answer,
  busy,
  ok,
  cancel,
  className,
  note,
}: {
  dialog: BrowserDialog;
  answer: (accept: boolean) => void;
  busy: boolean;
  ok?: React.Ref<HTMLButtonElement>;
  cancel?: React.Ref<HTMLButtonElement>;
  /** The dialog's foot in the panel, the request's actions in the conversation. */
  className: string;
  /** A line at the start of the row: Circle answering. */
  note?: React.ReactNode;
}) => (
  <div className={className}>
    {note}
    {dialog.type !== 'alert' && (
      <Button ref={cancel} disabled={busy} onClick={() => answer(false)}>
        {dialog.type === 'beforeunload' ? t('stay') : t('cancel')}
      </Button>
    )}
    <Button
      ref={ok}
      className="primary"
      disabled={busy}
      onClick={() => answer(true)}
    >
      {dialog.type === 'beforeunload'
        ? t('leave')
        : dialog.type === 'auth'
          ? t('sign in')
          : t('OK')}
    </Button>
  </div>
);

/**
 * A page's dialog where the page is: over the browser panel's view, on a picture of the
 * page as it stopped, as a browser shows it over its tab.
 */
export function BrowserDialogPanel({
  sessionId,
  dialog,
}: {
  sessionId: string;
  dialog: BrowserDialog;
}) {
  const form = useAnswer(sessionId, dialog);
  const { answer, busy } = form;
  const [screen, setScreen] = useState<string | null>(null);
  const [pointer, setPointer] = useState<{
    x: number;
    y: number;
    pressed: boolean;
  } | null>(null);
  const area = useRef<HTMLDivElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    setScreen(null);
    if (dialog.type === 'beforeunload') return;
    let live = true;
    void desktopHost()!
      .browserDialogScreen(sessionId, dialog.id)
      .then((value) => live && setScreen(value))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [sessionId, dialog.id, dialog.type]);
  // Circle answers: its pointer moves to the button and presses it.
  useEffect(() => {
    if (!dialog.answering) {
      setPointer(null);
      return;
    }
    const target = (dialog.answering.accept ? ok : cancel).current;
    const box = area.current?.getBoundingClientRect();
    if (!target || !box) return;
    const rect = target.getBoundingClientRect();
    setPointer({ x: 16, y: 16, pressed: false });
    const frame = requestAnimationFrame(() =>
      setPointer({
        x: rect.x - box.x + rect.width / 2,
        y: rect.y - box.y + rect.height / 2,
        pressed: false,
      }),
    );
    const press = setTimeout(
      () => setPointer((value) => value && { ...value, pressed: true }),
      430,
    );
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(press);
    };
  }, [dialog.answering]);
  return (
    <div
      className={`${BROWSER_PARTS.held} browser-dialog-layer`}
      ref={area}
      data-testid="browser-page-dialog"
    >
      {screen && (
        <img
          className={`${BROWSER_PARTS.heldScreen} browser-dialog-screen`}
          src={screen}
          alt=""
        />
      )}
      <div
        className={`${dialogClass({ size: 'sm' })} browser-dialog-box`}
        role="alertdialog"
        aria-label={title(dialog)}
      >
        <div className={DIALOG_PARTS.head}>
          <strong className={DIALOG_PARTS.title}>{title(dialog)}</strong>
        </div>
        <div className={DIALOG_PARTS.body}>
          {body(dialog) && (
            <p className="browser-dialog-message">{body(dialog)}</p>
          )}
          <Fields dialog={dialog} form={form} focus />
        </div>
        <Buttons
          dialog={dialog}
          answer={answer}
          busy={busy}
          ok={ok}
          cancel={cancel}
          className={DIALOG_PARTS.foot}
          note={
            dialog.answering && (
              <span className={DIALOG_PARTS.note}>
                {t('Circle is answering')}
              </span>
            )
          }
        />
      </div>
      {pointer && (
        <svg
          className={`${BROWSER_PARTS.pointer} browser-dialog-pointer${pointer.pressed ? ' is-pressed pressed' : ''}`}
          // Moved with translate, which the press's scale leaves alone, so the tip stays put.
          style={{ translate: `${pointer.x}px ${pointer.y}px` }}
          viewBox="0 0 24 24"
          width="24"
          height="24"
          aria-hidden="true"
        >
          <path d="M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z" />
        </svg>
      )}
    </div>
  );
}

/** The same dialog in the conversation while Circle works, to answer it from there. */
export function BrowserDialogRequest({
  sessionId,
  dialog,
}: {
  sessionId: string;
  dialog: BrowserDialog;
}) {
  const form = useAnswer(sessionId, dialog);
  const { answer, busy } = form;
  return (
    <section
      className={`${requestClass()} inline-request`}
      data-kind="browser-dialog"
      data-testid="browser-dialog-request"
    >
      <header className={REQUEST_PARTS.head}>
        <Globe size={14} className={BASE.icon} aria-hidden />
        <strong>{title(dialog)}</strong>
        <span className={REQUEST_PARTS.why}>
          {t('the page in the browser waits for an answer')}
        </span>
      </header>
      {body(dialog) && <p className="browser-dialog-message">{body(dialog)}</p>}
      <Fields dialog={dialog} form={form} />
      <Buttons
        dialog={dialog}
        answer={answer}
        busy={busy}
        className={`${REQUEST_PARTS.acts} request-actions`}
      />
    </section>
  );
}

/**
 * The person has the browser while the turn runs, whether Circle asked for help or they took
 * over: they go on here or with a message. Auto mode goes on by itself once they are done.
 */
export function BrowserHandoffRequest({
  sessionId,
  reason,
  auto = false,
}: {
  sessionId: string;
  reason?: string;
  auto?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <section
      className={`${requestClass()} inline-request`}
      data-kind="browser-handoff"
      data-testid="browser-handoff-request"
    >
      <header className={REQUEST_PARTS.head}>
        <Globe size={14} className={BASE.icon} aria-hidden />
        <strong>{t('you have the browser')}</strong>
        <span className={REQUEST_PARTS.why}>
          {auto
            ? t('Circle goes on by itself once you are done')
            : t('When you are done, continue here or send a message')}
        </span>
      </header>
      {reason && <p className="browser-dialog-message">{reason}</p>}
      <div className={`${REQUEST_PARTS.acts} request-actions`}>
        <Button
          className="primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void desktopHost()
              ?.browserControl(sessionId, 'return')
              .finally(() => setBusy(false));
          }}
        >
          {t('continue')}
        </Button>
      </div>
    </section>
  );
}

/** One answer per certificate request: the certificate picked, or none. */
function useChoice(sessionId: string, choice: BrowserCertificateChoice) {
  const { notify } = useRuntime();
  const [picked, setPicked] = useState(0);
  const [sent, setSent] = useState(false);
  useEffect(() => {
    setPicked(0);
    setSent(false);
  }, [choice.id]);
  const answer = (index: number | null) => {
    if (sent) return;
    setSent(true);
    void desktopHost()!
      .browserCertificate(sessionId, choice.id, index)
      .catch(() => {
        setSent(false);
        notify(t('the certificate request was already answered'));
      });
  };
  return { picked, setPicked, answer, busy: sent };
}

/** The certificates the person can identify themselves with, one to pick. */
function CertificateChoices({
  choice,
  form,
}: {
  choice: BrowserCertificateChoice;
  form: ReturnType<typeof useChoice>;
}) {
  const { picked, setPicked, busy } = form;
  // The panel and the conversation show the same request: each its own group
  const group = useId();
  return (
    <>
      <p className="browser-dialog-message">
        {t('{host} asks for a certificate to identify you', {
          host: choice.origin,
        })}
      </p>
      <div
        className={`${radioGroupClass()} browser-certificates`}
        role="radiogroup"
        aria-label={t('certificates')}
      >
        {choice.certificates.map((certificate, index) => (
          <OptionRow
            key={index}
            type="radio"
            name={group}
            checked={picked === index}
            disabled={busy}
            onChange={() => setPicked(index)}
            label={certificate.subject}
            hint={`${t('issued by')} ${certificate.issuer} · ${t('valid until')} ${new Date(
              certificate.validExpiry * 1000,
            )
              .toISOString()
              .slice(0, 10)}`}
          />
        ))}
      </div>
    </>
  );
}

function CertificateButtons({
  form,
  className,
}: {
  form: ReturnType<typeof useChoice>;
  /** The dialog's foot in the panel, the request's actions in the conversation. */
  className: string;
}) {
  const { picked, answer, busy } = form;
  return (
    <div className={className}>
      <Button disabled={busy} onClick={() => answer(null)}>
        {t('send none')}
      </Button>
      <Button
        className="primary"
        disabled={busy}
        onClick={() => answer(picked)}
      >
        {t('OK')}
      </Button>
    </div>
  );
}

/** A site's request for a client certificate, in the panel in the page's place. */
export function CertificateChoicePanel({
  sessionId,
  choice,
}: {
  sessionId: string;
  choice: BrowserCertificateChoice;
}) {
  const form = useChoice(sessionId, choice);
  return (
    <div
      className={`${BROWSER_PARTS.held} browser-dialog-layer`}
      data-testid="browser-certificate-choice"
    >
      <div
        className={`${dialogClass({ size: 'sm' })} browser-dialog-box`}
        role="dialog"
        aria-label={t('select a certificate')}
      >
        <div className={DIALOG_PARTS.head}>
          <strong className={DIALOG_PARTS.title}>
            {t('select a certificate')}
          </strong>
        </div>
        <div className={DIALOG_PARTS.body}>
          <CertificateChoices choice={choice} form={form} />
        </div>
        <CertificateButtons form={form} className={DIALOG_PARTS.foot} />
      </div>
    </div>
  );
}

/** The same request in the conversation while Circle works: it waits for the choice. */
export function CertificateChoiceRequest({
  sessionId,
  choice,
}: {
  sessionId: string;
  choice: BrowserCertificateChoice;
}) {
  const form = useChoice(sessionId, choice);
  return (
    <section
      className={`${requestClass()} inline-request`}
      data-kind="browser-dialog"
      data-testid="browser-certificate-request"
    >
      <header className={REQUEST_PARTS.head}>
        <KeyRound size={14} className={BASE.icon} aria-hidden />
        <strong>{t('select a certificate')}</strong>
        <span className={REQUEST_PARTS.why}>
          {t('Circle waits for your choice')}
        </span>
      </header>
      <CertificateChoices choice={choice} form={form} />
      <CertificateButtons
        form={form}
        className={`${REQUEST_PARTS.acts} request-actions`}
      />
    </section>
  );
}

import { DIALOG_PARTS } from 'circle-design/components/dialog';
import { linkClass } from 'circle-design/components/link';
import { REQUEST_PARTS } from 'circle-design/components/permission-request';
import { WAIT_PARTS, waitClass } from 'circle-design/components/waiting';
import { spinnerClass } from 'circle-design/components/spinner';
import {
  listClass,
  rowClass,
  ROW_PARTS,
} from 'circle-design/components/list-row';
import { radioGroupClass } from 'circle-design/components/radio';
import { checkGroupClass } from 'circle-design/components/checkbox';
import { TOOLBAR_PARTS, toolbarClass } from 'circle-design/components/toolbar';
import { dotClass } from 'circle-design/components/badge';
import { pickIndexedLine } from '../model/indexed-line';
import {
  TABLE_PARTS,
  tableClass,
  tableWrapClass,
} from 'circle-design/components/data-table';
import { FIELD_PARTS, controlClass } from 'circle-design/components/text-field';
import { segClass } from 'circle-design/components/segmented';
import { kbdClass } from 'circle-design/components/kbd';
import { BASE } from 'circle-design/base';
import { ExternalFileAccessPanel } from './ExternalFileAccess';
import { MoveSession } from './MoveSession';
import { desktopHost, saveExport } from '../host';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  Download,
  FileText,
  GitBranch,
  Plus,
  ShieldCheck,
  Terminal,
  X,
  Clock,
  Trash2,
  Archive,
  Power,
  CircleStop,
} from 'lucide-react';
import {
  PROVIDER_PRESETS,
  providerPreset,
  PROVIDER_PRESET_DATE,
} from '../../../../src/providers';
import { PROTOCOLS, type Protocol } from '../../../../src/protocols';
import { VERSION } from '../../../../src/version';
import { useRuntime } from '../app/context';
import { t, tn } from '../i18n';
import { requestOrigin } from '../model/overview';
import { describeModelConnectionFailure } from '../model/runtime-notice';
import { modelNote, openCodeText } from '../model/opencode-text';
import { LinkedText } from '../components/FailureRow';
import { PlanChoices, planAnswerReady, planReply } from './PlanChoices';
import {
  DESKTOP_SEARCH_CHORD,
  DESKTOP_SETTINGS_CHORD,
  formatChord,
} from '../model/shortcuts';
import { DiffBlock } from '../components/DiffBlock';
import { BrowserApproval, requestReason } from './InlineRequest';
import { approvalHeading } from '../model/reasons.ts';
import { hasToolInput } from '../model/browser';
import {
  afterDeleteRoute,
  archiveStopsWork,
  canArchiveSession,
  deletionUnderWay,
} from '../model/session-management';
import { workspaceLabel } from '../model/workspace-label';
import { openHome } from './home-selection';
import {
  branchMessages,
  currentSession,
  matchesModel,
  sessionText,
} from '../model/state';
import type { DialogId, Interaction, Session } from '../model/types';
import {
  Button,
  ConfirmMain,
  CopyableText,
  Modal,
  SearchInput,
  DataBlock,
  Facts,
  Switch,
  Status,
  Notice,
  CHOICE,
  FIELD,
  FIELD_BLOCK,
  BLOCK,
  OptionRow,
  TechDetails,
  TECH_PRE,
} from '../components/common';

// A draft typed as it is: the design library's text box in its code face.
const CODE_EDITOR = controlClass({ block: true, code: true });
export const downloadFile = saveExport;
// Dialog titles. Functions, so a title follows the language when it changes.
// The dialogs that confirm an action that cannot be undone, or that stops work: the library's
// confirmation, danger where the action cannot be undone.
const CONFIRMS: Partial<Record<string, { tone?: 'danger' }>> = {
  'delete-session': { tone: 'danger' },
  'archive-session': { tone: 'danger' },
  'archive-workspace': { tone: 'danger' },
  exit: {},
  'job-stop': {},
};
const NAMES: Record<DialogId, () => string> = {
  rename: () => t('rename session'),
  'delete-session': () => t('delete session'),
  'archive-session': () => t('archive session'),
  'archive-workspace': () => t('archive all sessions'),
  tree: () => t('session tree'),
  fork: () => t('fork session'),
  session: () => t('session details'),
  export: () => t('export session'),
  editor: () => t('draft editor'),
  connect: () => t('connection'),
  trust: () => t('workspace trust'),
  'move-session': () => t('move to another folder'),
  preview: () => t('frontend preview'),
  hotkeys: () => t('keyboard shortcuts'),
  exit: () => t('close session'),
  secret: () => t('secret input'),
  'job-stop': () => t('stop background job'),
  'external-files': () => t('external file access'),
};
// Who wrote a message in the session tree.
const ROLE_TEXT: Record<string, () => string> = {
  user: () => t('you'),
  assistant: () => 'circle',
  tool: () => t('tool'),
  notice: () => t('notice'),
};
// The app's own keys, as the composer and the menus handle them (Conversation.tsx,
// App.tsx, the main process menu); the terminal's keys differ.
function desktopShortcuts(): [string, string][] {
  return [
    [
      'Enter',
      t('send; while Circle works, it reads it after its current step'),
    ],
    ['Ctrl+Enter', t('send queued messages and the draft now')],
    ['Shift+Enter', t('new line')],
    ['Alt+Enter', t('queue a follow-up for after the turn')],
    ['Shift+Tab', t('next approval mode')],
    ['Esc', t('stop the turn, or clear the box')],
    ['Esc Esc', t('session tree, with an empty box')],
    ['↑ ↓', t('earlier messages, at the start of the box')],
    ['Alt+↑', t('take back queued messages')],
    ['?', t('this list, with an empty box')],
    [formatChord(DESKTOP_SEARCH_CHORD), t('search')],
    // ctrl+r is history.search. It opens this same search on purpose.
    [formatChord('ctrl+r'), t('search')],
    [formatChord('mod+f'), t('find in conversation')],
    [formatChord('mod+n'), t('new session')],
    [formatChord('mod+o'), t('open folder')],
    [formatChord(DESKTOP_SETTINGS_CHORD), t('settings')],
    ['Alt+M', t('next model')],
    [formatChord('mod+shift+m'), t('models')],
    [formatChord('mod+b'), t('show or hide the sidebar')],
    ['Alt+B', t('background the turn')],
    // The terminal's Control keys; on macOS ⌘ stays the system's.
    [formatChord('ctrl+t'), t('show or hide thinking')],
    [formatChord('ctrl+g'), t('write the message in a larger editor')],
    [formatChord('ctrl+alt+s'), t('enter a secret')],
    ['Alt+C', t('copy the last answer, when nothing is selected')],
    ['F2', t('rename session')],
  ];
}
// What the runtime's probe-connection answers (src/probe.ts resolveEndpoint): the kind of
// API, the models it lists and the URL that answered. Never the key.
interface ConnectionProbe {
  resultLine?: string;
  resultLineZh?: string;
  status: 'discovered' | 'empty' | 'failed' | 'preset';
  protocol: Protocol;
  models: string[];
  /** What the service calls a model, and what to know of it before choosing it. */
  named?: Record<string, { name: string; note: string }>;
  /** The provider that the address belongs to, where the form asked with another. */
  provider?: string;
  /** The list is the one from before: its date, and why there is no newer one. */
  kept?: string;
  baseUrl: string;
  inferred: boolean;
  summary: string;
  detail: string;
}
const hostOf = (url: string): string => {
  try {
    return new URL(url.trim()).host.toLowerCase();
  } catch {
    return '';
  }
};
// While the runtime is down nothing can probe or save a connection. Say so,
// say the saved one is kept, and offer to start the runtime again.
function RuntimeStopped() {
  const { snapshot, runtime, perform } = useRuntime();
  const restarting = !!snapshot.runtime?.stopped?.restarting;
  return (
    <>
      <div className={`${DIALOG_PARTS.body} form-stack`}>
        <div className={`${BLOCK} connection-banner`}>
          <Status
            value={
              snapshot.runtime?.configured ? 'configured' : 'not configured'
            }
          />
          <span>{t('runtime stopped')}</span>
        </div>
        <p>
          {t(
            'The Circle runtime stopped. The saved connection is kept; the connection can be changed once the runtime runs again.',
          )}
        </p>
      </div>
      {runtime.restartRuntime && (
        <div className={DIALOG_PARTS.foot}>
          <Button
            type="button"
            className="primary"
            disabled={restarting}
            onClick={() => perform(() => runtime.restartRuntime!())}
          >
            {restarting ? t('restarting…') : t('restart runtime')}
          </Button>
        </div>
      )}
    </>
  );
}
// The connection, asked as the terminal's /login asks it: the URL and the key, then what the
// endpoint lists, or the kind of API and a typed model id when it lists nothing. The key is
// kept in this component's state only and is gone when the dialog closes.
function ConnectionWizard({ onClose }: { onClose: () => void }) {
  const { snapshot, runtime, notify } = useRuntime();
  const current = currentSession(snapshot);
  // A provider that asks for nothing but a key is shown again as it was connected: its address, typed as
  // an endpoint of any kind, answers nothing
  const [providerId, setProviderId] = useState(
    () =>
      PROVIDER_PRESETS.find(
        (item) => item.keyPage && item.id === snapshot.settings.provider,
      )?.id ?? 'custom',
  );
  const provider = providerPreset(providerId);
  const [endpoint, setEndpoint] = useState(
    snapshot.settings.endpoint || provider.baseUrl,
  );
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [probe, setProbe] = useState<ConnectionProbe | null>(null);
  const [protocol, setProtocol] = useState<Protocol>('openai');
  const [query, setQuery] = useState('');
  const [focus, setFocus] = useState(0);
  const [typedModel, setTypedModel] = useState('');
  // Sign in with ChatGPT: the address the browser was sent to, and what was pasted back.
  const [signInUrl, setSignInUrl] = useState('');
  const [pasted, setPasted] = useState('');
  const signsIn = provider.source === 'signin';
  // A sign-in still waiting when the dialog closes is cancelled, so nothing waits on it.
  const waitingSignIn = useRef(false);
  useEffect(
    () => () => {
      if (waitingSignIn.current)
        void Promise.resolve(
          runtime.request('chatgpt-sign-in', { action: 'cancel' }),
        ).catch(() => {});
    },
    [runtime],
  );
  const list = useRef<HTMLDivElement>(null);
  // As in the terminal: an empty key keeps the saved one only on the saved endpoint's host.
  const savedHost = hostOf(snapshot.settings.endpoint);
  const keepsKey =
    !!snapshot.runtime?.hasKey && !!savedHost && hostOf(endpoint) === savedHost;
  // Nothing listed to choose from: the kind of API when it could not tell, and a typed id
  const manual = !!probe && (probe.status === 'failed' || probe.inferred);
  const listed = !!probe && !manual && probe.models.length > 0;
  const typed = query.trim();
  const choices = probe
    ? [
        ...probe.models
          .map((id) => ({ id, listed: true, ...probe.named?.[id] }))
          .filter(({ id, name }) => matchesModel(query, id, name)),
        ...(typed && !probe.models.includes(typed)
          ? [{ id: typed, listed: false, name: undefined, note: undefined }]
          : []),
      ]
    : [];
  const chosenIndex = Math.min(focus, choices.length - 1);
  const chosen = choices[chosenIndex];
  useEffect(() => {
    list.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  }, [focus, query, probe]);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setError('');
    setBusy(true);
    try {
      if (!probe && signsIn) {
        // The system browser signs in; this waits until it comes back (or is pasted).
        const { url } = (await runtime.request('chatgpt-sign-in', {
          action: 'start',
        })) as { url: string };
        setSignInUrl(url);
        waitingSignIn.current = true;
        openOutside(url);
        // Each wait is short (the runtime answers `pending`); ask until the sign-in ends.
        let done: { email: string; models: string[]; pending?: boolean };
        do {
          done = (await runtime.request('chatgpt-sign-in', {
            action: 'wait',
          })) as typeof done;
        } while (done.pending);
        waitingSignIn.current = false;
        setSignInUrl('');
        setPasted('');
        setQuery('');
        setTypedModel('');
        setFocus(Math.max(0, done.models.indexOf(current.model)));
        setProbe({
          status: done.models.length ? 'discovered' : 'empty',
          protocol: 'chatgpt',
          models: done.models,
          baseUrl: provider.baseUrl,
          inferred: false,
          summary: '',
          detail: '',
        });
        return;
      }
      if (!probe) {
        let url: URL | undefined;
        try {
          url = new URL(endpoint.trim());
        } catch {
          url = undefined;
        }
        if (
          !url ||
          !['http:', 'https:'].includes(url.protocol) ||
          url.username ||
          url.password
        )
          throw Error(
            t('use an http or https endpoint without credentials in the URL'),
          );
        const found = (await runtime.request('probe-connection', {
          endpoint: endpoint.trim(),
          apiKey: secret,
          provider: providerId,
        })) as ConnectionProbe;
        setProtocol(
          (PROTOCOLS as readonly string[]).includes(found.protocol)
            ? found.protocol
            : 'openai',
        );
        setQuery('');
        setTypedModel('');
        setFocus(Math.max(0, found.models.indexOf(current.model)));
        if (found.provider) setProviderId(found.provider);
        setProbe(found);
        return;
      }
      const model = listed ? chosen?.id : typedModel.trim();
      if (!model) throw Error(t('choose a model or type its id'));
      if (probe.protocol === 'chatgpt') {
        await runtime.request('chatgpt-connect', { model });
        notify(t('connection saved'));
        onClose();
        return;
      }
      await runtime.request('configure-connection', {
        // The URL that answered; for a kind of API chosen here, the URL as typed
        endpoint: manual ? endpoint.trim() : probe.baseUrl,
        protocol: manual ? protocol : probe.protocol,
        provider: providerId,
        model,
        apiKey: secret,
      });
      setSecret('');
      notify(t('connection saved'));
      onClose();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : t('action failed'));
    } finally {
      setBusy(false);
    }
  };
  const openOutside = (url: string) => {
    // Only HTTPS goes to the system browser; any other address is shown to open by hand.
    if (!url.startsWith('https://')) return;
    const host = desktopHost();
    if (host?.openExternal)
      void host.openExternal(url).catch((e) => notify(String(e)));
    else window.open(url, '_blank', 'noopener,noreferrer');
  };
  const paste = async () => {
    setError('');
    try {
      await runtime.request('chatgpt-sign-in', {
        action: 'paste',
        url: pasted.trim(),
      });
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : t('action failed'));
    }
  };
  const cancelSignIn = () => {
    void Promise.resolve(
      runtime.request('chatgpt-sign-in', { action: 'cancel' }),
    ).catch(() => {});
    setSignInUrl('');
  };
  const actions = (primary: string) => (
    <div className={DIALOG_PARTS.foot}>
      {probe ? (
        <Button
          type="button"
          disabled={busy}
          onClick={() => {
            setError('');
            setProbe(null);
          }}
        >
          {t('back')}
        </Button>
      ) : (
        <Button
          type="button"
          onClick={() => {
            setSecret('');
            onClose();
          }}
        >
          {t('cancel')}
        </Button>
      )}
      <Button type="submit" className="primary" disabled={busy}>
        {primary}
      </Button>
    </div>
  );
  const errorGuidance = error
    ? describeModelConnectionFailure(error)
    : undefined;
  const problem = error && (
    <>
      <Notice tone="fail" role="alert">
        {errorGuidance ? (
          `${errorGuidance.headline} (${error})`
        ) : provider.keyPage ? (
          <LinkedText text={error} className={linkClass()} />
        ) : (
          error
        )}
      </Notice>
      {errorGuidance && (
        <p className={`${BASE.meta} panel-note`}>{errorGuidance.note}</p>
      )}
    </>
  );
  if (!probe && signsIn)
    return (
      <form onSubmit={submit}>
        <div className={`${DIALOG_PARTS.body} form-stack`}>
          <label className={FIELD_PARTS.field}>
            <span className={FIELD_PARTS.label}>{t('provider')}</span>
            <select
              className={CHOICE}
              aria-label={t('provider')}
              value={providerId}
              disabled={busy}
              onChange={(event) => {
                const next = providerPreset(event.target.value);
                setProviderId(next.id);
                setEndpoint(
                  next.baseUrl ||
                    (next.id === 'custom' ? snapshot.settings.endpoint : ''),
                );
                setError('');
              }}
            >
              {PROVIDER_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id === 'custom' ? t('custom endpoint') : item.name}
                </option>
              ))}
            </select>
          </label>
          <p>
            {t(
              'Use your ChatGPT plan: complete eligible AI requests in Circle with usage included in your ChatGPT plan.',
            )}
          </p>
          {signInUrl ? (
            <>
              <p
                className={`${waitClass()} pending-message`}
                data-state="waiting-user"
                role="status"
              >
                <span className={WAIT_PARTS.mark}>
                  <Clock size={14} className={BASE.icon} aria-hidden />
                </span>
                <span className={WAIT_PARTS.text}>
                  {t(
                    'Sign in in your browser. If it did not open, open this address:',
                  )}
                </span>
              </p>
              <CopyableText
                text={signInUrl}
                className="sign-in-address"
                label={t('copy link')}
                selectAll
              />
              <label className={FIELD_PARTS.field}>
                <span className={FIELD_PARTS.label}>
                  {t(
                    'If the browser cannot reach this machine, paste the address it ends on',
                  )}
                </span>
                <input
                  className={FIELD}
                  aria-label={t('address the browser ended on')}
                  value={pasted}
                  onChange={(event) => setPasted(event.target.value)}
                />
              </label>
              {problem}
            </>
          ) : (
            problem
          )}
        </div>
        {signInUrl ? (
          <div className={DIALOG_PARTS.foot}>
            <Button type="button" onClick={cancelSignIn}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              className="primary"
              disabled={!pasted.trim()}
              onClick={() => void paste()}
            >
              {t('continue')}
            </Button>
          </div>
        ) : (
          actions(t('Continue with ChatGPT'))
        )}
      </form>
    );
  if (!probe)
    return (
      <form onSubmit={submit}>
        <div className={`${DIALOG_PARTS.body} form-stack`}>
          <div className={`${BLOCK} connection-banner`}>
            <Status
              value={
                snapshot.runtime?.configured ? 'configured' : 'not configured'
              }
            />
            <span>{t('API URL, key and model')}</span>
          </div>
          {!snapshot.runtime?.configured && (
            <p>
              {t(
                'Circle answers with your own model endpoint. Enter its API URL, key and model to start.',
              )}
            </p>
          )}
          <label className={FIELD_PARTS.field}>
            <span className={FIELD_PARTS.label}>{t('provider')}</span>
            <select
              className={CHOICE}
              aria-label={t('provider')}
              value={providerId}
              disabled={busy}
              onChange={(event) => {
                const next = providerPreset(event.target.value);
                setProviderId(next.id);
                setEndpoint(
                  next.baseUrl ||
                    (next.id === 'custom' ? snapshot.settings.endpoint : ''),
                );
                setSecret('');
                setError('');
              }}
            >
              {PROVIDER_PRESETS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.id === 'custom' ? t('custom endpoint') : item.name}
                </option>
              ))}
            </select>
          </label>
          <p className={`${BASE.meta} panel-note`}>
            {provider.source === 'preset'
              ? t(
                  'Choose from provider presets next, or type a model id. The key and model are not checked.',
                )
              : provider.keyPage
                ? t('Next checks the key and asks for the models it can use.')
                : t(
                    'Next asks this endpoint for its online model list. You can also type a model id.',
                  )}
          </p>
          {provider.keyPage && (
            <p className={`${BASE.meta} panel-note`}>
              <LinkedText
                className={linkClass()}
                text={t('Make a key at {page}, under API keys.', {
                  page: provider.keyPage,
                })}
              />
            </p>
          )}
          {provider.id === 'bedrock-anthropic' && (
            <p className={`${BASE.meta} panel-note`}>
              {t(
                'Use a Bedrock API key and choose your region in the base URL.',
              )}
            </p>
          )}
          {(provider.id === 'azure' || provider.id === 'foundry-anthropic') && (
            <p className={`${BASE.meta} panel-note`}>
              {t(
                'Enter your resource base URL and deployment name. Public model names are not deployment names.',
              )}
            </p>
          )}
          <label className={FIELD_PARTS.field}>
            <span className={FIELD_PARTS.label}>{t('base url')}</span>
            <input
              className={FIELD}
              type="url"
              required
              autoFocus
              placeholder="https://api.example.com/v1"
              aria-label={t('base url')}
              value={endpoint}
              onChange={(event) => setEndpoint(event.target.value)}
            />
          </label>
          <label className={FIELD_PARTS.field}>
            <span className={FIELD_PARTS.label}>{t('api key')}</span>
            <input
              className={FIELD}
              type="password"
              autoComplete="off"
              aria-label={t('api key')}
              required={!keepsKey}
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder={
                keepsKey
                  ? t('leave empty to keep the saved key')
                  : t('required')
              }
            />
          </label>
          <p className={`${BASE.meta} panel-note`}>
            {t(
              'The key is saved privately by Circle. It is excluded from conversations and frontend storage.',
            )}
          </p>
          {busy && (
            <p className={`${waitClass()} pending-message`} role="status">
              <span className={WAIT_PARTS.mark}>
                <span
                  className={spinnerClass({ size: 'sm' })}
                  aria-hidden="true"
                />
              </span>
              <span className={WAIT_PARTS.text}>
                {t('looking for models…')}
              </span>
            </p>
          )}
          {problem}
        </div>
        {actions(t('next'))}
      </form>
    );
  const dot = <span key="dot" className={dotClass()} aria-hidden="true" />;
  const move = (delta: number) => {
    if (choices.length)
      setFocus((chosenIndex + delta + choices.length) % choices.length);
  };
  return (
    <form onSubmit={submit}>
      <div className={`${DIALOG_PARTS.body} form-stack`}>
        <div className={`${BLOCK} connection-banner`}>
          {pickIndexedLine(probe.resultLine, probe.resultLineZh) ? (
            <TechDetails
              summary={[
                dot,
                pickIndexedLine(probe.resultLine, probe.resultLineZh)!,
              ]}
            >
              {probe.detail || probe.summary}
            </TechDetails>
          ) : (
            <span>
              {dot}
              {probe.status === 'preset'
                ? provider.catalogId
                  ? t('provider models · access unverified')
                  : t('provider presets ({date}); unverified', {
                      date: PROVIDER_PRESET_DATE,
                    })
                : manual
                  ? probe.detail
                    ? t('model discovery failed ({detail})', {
                        detail: probe.detail,
                      })
                    : t('model discovery failed')
                  : probe.models.length
                    ? tn(
                        probe.models.length,
                        'discovered {n} model ({protocol})',
                        'discovered {n} models ({protocol})',
                        { protocol: probe.protocol },
                      )
                    : t('the endpoint listed no models')}
            </span>
          )}
          <code className={BASE.meta}>
            {manual ? endpoint.trim() : probe.baseUrl}
          </code>
        </div>
        {manual &&
          probe.detail &&
          (() => {
            const probeGuidance = describeModelConnectionFailure(probe.detail);
            return probeGuidance ? (
              <p className={`${BASE.meta} panel-note`}>
                {probeGuidance.headline} — {probeGuidance.note}
              </p>
            ) : null;
          })()}
        {probe.kept && (
          <p className={`${BASE.meta} panel-note`} role="status">
            {t('Not refreshed: {detail}', { detail: openCodeText(probe.kept) })}
          </p>
        )}
        {probe.status === 'preset' && (
          <p className={`${BASE.meta} panel-note`}>
            {t(
              'These ids ship with Circle. Availability depends on your provider and account; you can enter another id.',
            )}
          </p>
        )}
        {listed ? (
          <>
            <SearchInput
              value={query}
              onChange={(value) => {
                setQuery(value);
                setFocus(0);
              }}
              label={t('search models')}
              inputProps={{
                autoFocus: true,
                role: 'combobox',
                'aria-expanded': true,
                'aria-controls': 'connection-model-choices',
                'aria-activedescendant': chosen
                  ? `connection-choice-${chosenIndex}`
                  : undefined,
                onKeyDown: (event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    move(event.key === 'ArrowDown' ? 1 : -1);
                  }
                },
              }}
            />
            <div
              className={`${listClass({ dense: true })} model-choices`}
              role="listbox"
              id="connection-model-choices"
              aria-label={t('models')}
              ref={list}
            >
              {choices.map((choice, index) => (
                <button
                  type="button"
                  role="option"
                  id={`connection-choice-${index}`}
                  tabIndex={-1}
                  key={(choice.listed ? 'model:' : 'use:') + choice.id}
                  aria-selected={index === chosenIndex}
                  className={rowClass({ selected: index === chosenIndex })}
                  onClick={() => setFocus(index)}
                >
                  <span className={ROW_PARTS.body}>
                    <span className={ROW_PARTS.title}>
                      {choice.listed
                        ? (choice.name ?? choice.id)
                        : t('use “{model}”', { model: choice.id })}
                    </span>
                    <span className={ROW_PARTS.meta}>
                      {choice.name && <span>{choice.id}</span>}
                      {choice.note && <span>{modelNote(choice.note)}</span>}
                      {choice.listed && probe.status === 'preset' && (
                        <span>{t('preset')}</span>
                      )}
                      {choice.listed && choice.id === current.model && (
                        <span>{t('current')}</span>
                      )}
                      {!choice.listed && <span>{t('not listed')}</span>}
                    </span>
                  </span>
                </button>
              ))}
              {!choices.length && (
                <p className="model-choices-empty">
                  {t('no model has that name')}
                </p>
              )}
            </div>
          </>
        ) : (
          <>
            {manual && !provider.protocol && (
              <div className={FIELD_PARTS.field}>
                <span className={FIELD_PARTS.label}>{t('kind of API')}</span>
                <div
                  className={`${segClass()} segmented`}
                  role="radiogroup"
                  aria-label={t('kind of API')}
                >
                  {PROTOCOLS.map((kind) => (
                    <button
                      type="button"
                      role="radio"
                      key={kind}
                      aria-checked={protocol === kind}
                      onClick={() => setProtocol(kind)}
                    >
                      {kind === 'openai'
                        ? t('openai-style')
                        : kind === 'anthropic'
                          ? t('anthropic-style')
                          : t('responses api')}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('model')}</span>
              <input
                className={FIELD}
                required
                autoFocus
                aria-label={t('connection model')}
                placeholder={t('the model id your endpoint uses')}
                value={typedModel}
                onChange={(event) => setTypedModel(event.target.value)}
              />
            </label>
            <p className={`${BASE.meta} panel-note`}>
              {probe.status === 'preset'
                ? t('Enter the deployment name from your provider console.')
                : t(
                    'The endpoint did not list its models, so the id is not checked: type the one your provider documents.',
                  )}
            </p>
          </>
        )}
        {problem}
      </div>
      {actions(t('connect'))}
    </form>
  );
}
export function DialogHost({
  dialog,
  selection,
  onClose,
  onSession,
}: {
  dialog: DialogId | null;
  selection: string;
  onClose: () => void;
  onSession: () => void;
}) {
  const { snapshot, runtime, perform, notify } = useRuntime();
  const navigate = useNavigate();
  const location = useLocation();
  const current = currentSession(snapshot);
  const target =
    snapshot.sessions.find((session) => session.id === selection) ?? current;
  // What is to be deleted has gone: the question never turns to another conversation
  const gone = dialog === 'delete-session' && target.id !== selection;
  useEffect(() => {
    if (gone) onClose();
  }, [gone]);
  const workspace = snapshot.workspaces.find(
    (item) =>
      item.id ===
      ((dialog === 'trust' || dialog === 'archive-workspace') && selection
        ? selection
        : target.workspaceId),
  )!;
  const [title, setTitle] = useState('');
  const [editor, setEditor] = useState('');
  const [query, setQuery] = useState('');
  const [userOnly, setUserOnly] = useState(false);
  const [selectedNode, setSelectedNode] = useState('');
  const [label, setLabel] = useState('');
  const [format, setFormat] = useState('markdown');
  const [endpoint, setEndpoint] = useState('');
  const [protocol, setProtocol] = useState<Protocol>('openai');
  const [model, setModel] = useState('');
  const [secret, setSecret] = useState('');
  const [resetConfirm, setResetConfirm] = useState(false);
  useEffect(() => {
    setTitle(target.title);
    setEditor(current.draft);
    setQuery('');
    setSelectedNode(current.leafId ?? '');
    setLabel('');
    setEndpoint(snapshot.settings.endpoint);
    setProtocol(snapshot.settings.protocol);
    setModel(snapshot.runtime?.configured === false ? '' : current.model);
    setSecret('');
    setFormat(
      selection === 'html'
        ? 'html'
        : selection === 'jsonl'
          ? 'json'
          : 'markdown',
    );
    setResetConfirm(false);
  }, [dialog, selection]);
  const selectedJob = snapshot.jobs.find((job) => job.id === selection);
  const selectedSecret = snapshot.interactions.find(
    (item) =>
      item.kind === 'secret' &&
      item.status === 'pending' &&
      item.sessionId === current.id,
  );
  const nodes = current.messages.filter(
    (message) =>
      ((dialog !== 'fork' && (!userOnly || message.role === 'user')) ||
        message.role === 'user') &&
      (message.text + ' ' + message.label + ' ' + message.role)
        .toLowerCase()
        .includes(query.toLowerCase()),
  );
  const selectedMessage = current.messages.find(
    (message) => message.id === selectedNode,
  );
  const cancelSecret = () =>
    perform(async () => {
      setSecret('');
      if (runtime.mode === 'live' && selectedSecret?.status === 'pending')
        await runtime.request('cancel-interaction', {
          id: selectedSecret.id,
          revision: selectedSecret.revision,
          cancel: true,
        });
      onClose();
    });
  return (
    <Modal
      open={!!dialog && !gone}
      onOpenChange={(open) => {
        if (!open) {
          if (dialog === 'secret') {
            cancelSecret();
            return;
          }
          setSecret('');
          onClose();
        }
      }}
      title={dialog ? NAMES[dialog]() : ''}
      wide={['tree', 'fork', 'editor', 'hotkeys', 'session', 'export'].includes(
        dialog ?? '',
      )}
      confirm={dialog ? CONFIRMS[dialog] : undefined}
      parts
    >
      {dialog === 'external-files' && (
        <div className={DIALOG_PARTS.body}>
          <ExternalFileAccessPanel />
        </div>
      )}
      {dialog === 'rename' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            perform(() => {
              runtime.change((state) => {
                state.sessions.find(
                  (session) => session.id === target.id,
                )!.title = title.trim() || target.title;
              });
              onClose();
            });
          }}
        >
          <div className={`${DIALOG_PARTS.body} form-stack`}>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('session name')}</span>
              <input
                className={FIELD}
                autoFocus
                aria-label={t('session name')}
                value={title}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose} type="button">
              {t('cancel')}
            </Button>
            <Button className="primary" type="submit">
              {t('save')}
            </Button>
          </div>
        </form>
      )}
      {dialog === 'delete-session' && !gone && (
        <>
          <ConfirmMain icon={<Trash2 size={18} />}>
            <p>
              {runtime.mode === 'live'
                ? !canArchiveSession(snapshot, target) ||
                  archiveStopsWork([target])
                  ? t(
                      'Stop all work in “{title}”, then delete its saved conversation?',
                      {
                        title: target.title,
                      },
                    )
                  : t('Delete “{title}” and its saved conversation?', {
                      title: target.title,
                    })
                : `Delete “${target.title}” from this browser preview?`}
            </p>
            {target.usedTasks && (
              <p>
                {t(
                  'Its tasks go too, except those you wrote to or ran something in and those another session uses. The files they changed stay.',
                )}
              </p>
            )}
          </ConfirmMain>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose}>{t('keep session')}</Button>
            <Button
              className="danger"
              disabled={deletionUnderWay(target)}
              onClick={() =>
                perform(async () => {
                  const workspaceId = target.workspaceId;
                  // A cleanup that fails leaves the session in deletion with its
                  // history: say why, and the dialog stays for another try.
                  try {
                    await runtime.deleteSession(target.id, true);
                  } catch (error) {
                    throw Error(
                      t('could not delete the session: {reason}', {
                        reason:
                          error instanceof Error
                            ? error.message
                            : String(error),
                      }),
                    );
                  }
                  onClose();
                  // Deleting a folder's last conversation returns to that folder's
                  // home, not to the empty session the runtime kept to draft in.
                  const after = runtime.getSnapshot();
                  const route = afterDeleteRoute(
                    after.sessions,
                    after.activeSessionId,
                    workspaceId,
                  );
                  if (route.kind === 'session')
                    navigate(`/session/${route.id}`);
                  else
                    openHome(
                      navigate,
                      `${location.pathname}${location.search}`,
                      route.workspaceId,
                    );
                })
              }
            >
              {runtime.mode === 'live' &&
              (!canArchiveSession(snapshot, target) ||
                archiveStopsWork([target]))
                ? t('stop work and delete session')
                : t('delete local session')}
            </Button>
          </div>
        </>
      )}
      {dialog === 'archive-session' && (
        <>
          <ConfirmMain icon={<Archive size={18} />}>
            <p>
              {t(
                'Close the terminal tabs and stop the tasks of “{title}”, then archive it?',
                { title: target.title },
              )}
            </p>
          </ConfirmMain>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose}>{t('keep session')}</Button>
            <Button
              className="danger"
              onClick={() =>
                perform(async () => {
                  await runtime.request('archive-session', {
                    id: target.id,
                    archived: true,
                    confirmed: true,
                  });
                  onClose();
                })
              }
            >
              {t('stop work and archive')}
            </Button>
          </div>
        </>
      )}
      {dialog === 'archive-workspace' && workspace && (
        <>
          <ConfirmMain icon={<Archive size={18} />}>
            <p>
              {t(
                'Close the terminal tabs and stop the tasks in “{name}”, then archive all its sessions?',
                { name: workspaceLabel(workspace) },
              )}
            </p>
          </ConfirmMain>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose}>{t('cancel')}</Button>
            <Button
              className="danger"
              onClick={() =>
                perform(async () => {
                  await runtime.request('archive-workspace', {
                    workspaceId: workspace.id,
                    confirmed: true,
                  });
                  onClose();
                })
              }
            >
              {t('stop work and archive all')}
            </Button>
          </div>
        </>
      )}
      {(dialog === 'tree' || dialog === 'fork') && (
        <div className={DIALOG_PARTS.body}>
          <div className={`${toolbarClass()} list-toolbar`}>
            <div className={TOOLBAR_PARTS.row}>
              <SearchInput
                className={TOOLBAR_PARTS.grow}
                value={query}
                onChange={setQuery}
                label={t('search session tree')}
              />
              {dialog === 'tree' && (
                <Switch
                  label={t('user messages only')}
                  checked={userOnly}
                  onChange={setUserOnly}
                />
              )}
            </div>
          </div>
          <p className={`${BASE.meta} panel-note`}>
            {dialog === 'fork'
              ? t('Create a new session from before a user message.')
              : t('Choose what the next message continues from.')}{' '}
            {t('File changes are not reverted.')}
          </p>
          <div className={`${listClass({ lined: true })} session-tree`}>
            {nodes.map((message) => {
              const depth = branchMessages({
                ...current,
                leafId: message.id,
              }).length;
              return (
                <button
                  type="button"
                  key={message.id}
                  className={`${rowClass({ selected: selectedNode === message.id })} tree-node`}
                  // Each message sits under the one it follows, a step in for each turn.
                  style={{ paddingLeft: Math.min(depth, 6) * 12 + 12 }}
                  onClick={() => {
                    setSelectedNode(message.id);
                    setLabel(message.label ?? '');
                  }}
                >
                  <span className={ROW_PARTS.lead}>
                    <GitBranch size={13} />
                  </span>
                  <span className={ROW_PARTS.body}>
                    <span className={ROW_PARTS.title}>
                      {message.text || message.tool?.name}
                    </span>
                    <span className={ROW_PARTS.meta}>
                      <span>
                        {ROLE_TEXT[message.role]?.() ?? message.role}
                        {message.label ? ' · ' + message.label : ''}
                      </span>
                    </span>
                  </span>
                  {current.leafId === message.id && (
                    <span className={ROW_PARTS.side}>
                      <Status value="active" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          {selectedMessage && (
            <div className="tree-selection">
              <label className={FIELD_PARTS.field}>
                <span className={FIELD_PARTS.label}>{t('label')}</span>
                <input
                  className={FIELD}
                  aria-label={t('node label')}
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </label>
              <Button
                disabled={Boolean(current.archivedAt)}
                onClick={() =>
                  perform(() => {
                    runtime.change((state) => {
                      currentSession(state).messages.find(
                        (message) => message.id === selectedNode,
                      )!.label = label;
                    });
                    notify(t('message label saved'));
                  })
                }
              >
                {t('save label')}
              </Button>
              <Button
                className="primary"
                disabled={
                  current.state === 'waiting' ||
                  (dialog !== 'fork' && Boolean(current.archivedAt))
                }
                onClick={() =>
                  perform(async () => {
                    await runtime.branch(
                      selectedNode,
                      dialog === 'fork' ? 'fork' : 'tree',
                    );
                    onClose();
                    onSession();
                  })
                }
              >
                {dialog === 'fork' ? t('create fork') : t('continue from here')}
              </Button>
            </div>
          )}
        </div>
      )}
      {dialog === 'session' && (
        <div className={DIALOG_PARTS.body}>
          <Facts
            values={{
              [t('session')]: current.id,
              [t('title')]: current.title,
              [t('workspace')]: workspace.path,
              [t('model')]: current.model,
              [t('effort')]: current.effort,
              [t('messages')]: current.messages.length,
              [t('visible branch')]: branchMessages(current).length,
              [t('tool calls')]: current.messages.filter(
                (message) => message.tool,
              ).length,
              [t('active node')]: current.leafId ?? t('none'),
              [t('storage')]:
                runtime.mode === 'live'
                  ? t('Circle data folder')
                  : 'isolated browser preview',
              [t('runtime')]:
                runtime.mode === 'live'
                  ? snapshot.runtime?.connected
                    ? t('running')
                    : t('stopped')
                  : 'not connected',
            }}
          />
          <TechDetails
            className="raw-session"
            summary={t('raw session and pending input')}
          >
            <DataBlock title={t('session snapshot')} value={current} />
          </TechDetails>
        </div>
      )}
      {dialog === 'editor' && (
        <>
          <div className={DIALOG_PARTS.body}>
            <textarea
              autoFocus
              className={`${CODE_EDITOR} code-editor editor-draft`}
              aria-label={t('expanded message draft')}
              value={editor}
              onChange={(event) => setEditor(event.target.value)}
            />
          </div>
          <div className={DIALOG_PARTS.foot}>
            {runtime.mode === 'preview' && (
              <Button
                onClick={() => {
                  runtime.request('external-editor', { draft: editor });
                  notify('external editor requires a native host');
                }}
              >
                external editor
              </Button>
            )}
            <Button
              className="primary"
              onClick={() =>
                perform(() => {
                  runtime.change((state) => {
                    currentSession(state).draft = editor;
                  });
                  onClose();
                })
              }
            >
              {t('use draft')}
            </Button>
          </div>
        </>
      )}
      {dialog === 'export' && runtime.mode === 'live' && (
        <div className={`${DIALOG_PARTS.body} form-stack`}>
          <p>
            {t(
              'Export the saved Circle conversation. JSONL includes its native checkpoint graph and receipts.',
            )}
          </p>
          {(['jsonl', 'html', 'md'] as const).map((kind) => (
            <Button
              key={kind}
              onClick={() =>
                perform(async () => {
                  const saved = await runtime.request('export-session', {
                    format: kind,
                  });
                  notify(saved ? t('session exported') : t('export cancelled'));
                })
              }
            >
              {t('export {kind}', { kind })}
            </Button>
          ))}
        </div>
      )}
      {dialog === 'export' && runtime.mode === 'preview' && (
        <>
          <div className={DIALOG_PARTS.body}>
            <div className={`${toolbarClass()} list-toolbar`}>
              <div className={TOOLBAR_PARTS.row}>
                <label className={FIELD_PARTS.field}>
                  <span className={FIELD_PARTS.label}>format</span>
                  <select
                    className={CHOICE}
                    aria-label="export format"
                    value={format}
                    onChange={(event) => setFormat(event.target.value)}
                  >
                    <option value="markdown">markdown</option>
                    <option value="html">html</option>
                    <option value="json">preview bundle</option>
                  </select>
                </label>
                <Button
                  onClick={async () => {
                    const plain = sessionText(current);
                    const escaped = plain
                      .replaceAll('&', '&amp;')
                      .replaceAll('<', '&lt;')
                      .replaceAll('>', '&gt;');
                    const content =
                      format === 'json'
                        ? JSON.stringify(
                            {
                              schema: 'circle-workbench-preview/v1',
                              session: current,
                            },
                            null,
                            2,
                          )
                        : format === 'html'
                          ? `<!doctype html><meta charset="utf-8"><title>Circle preview</title><pre>${escaped}</pre>`
                          : plain;
                    const saved = await downloadFile(
                      'circle-preview.' +
                        (format === 'json'
                          ? 'json'
                          : format === 'html'
                            ? 'html'
                            : 'md'),
                      content,
                    );
                    notify(saved ? 'preview exported' : 'export cancelled');
                  }}
                >
                  <Download size={14} />
                  download preview
                </Button>
              </div>
            </div>
            <DataBlock title="preview content" value={sessionText(current)} />
            <p className={`${BASE.meta} panel-note`}>
              Native Circle JSONL export and checksums need the connected
              runtime. A preview bundle is only for this frontend.
            </p>
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button
              onClick={() => {
                runtime.request('export-session', {
                  format: selection || format,
                });
                notify('native export request recorded');
              }}
            >
              request native export
            </Button>
            <Button
              onClick={async () => {
                const saved = await downloadFile(
                  'circle-share.md',
                  sessionText(current),
                );
                if (saved) {
                  perform(() =>
                    runtime.change((state) => {
                      currentSession(state).shared = true;
                    }),
                  );
                  notify('local copy saved; nothing was uploaded');
                }
              }}
            >
              share local copy
            </Button>
          </div>
        </>
      )}
      {dialog === 'connect' &&
        runtime.mode === 'live' &&
        (snapshot.runtime?.connected === false ? (
          <RuntimeStopped />
        ) : (
          <ConnectionWizard onClose={onClose} />
        ))}
      {dialog === 'connect' && runtime.mode !== 'live' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            perform(async () => {
              const url = new URL(endpoint);
              if (
                !['http:', 'https:'].includes(url.protocol) ||
                url.username ||
                url.password
              )
                throw Error(
                  t(
                    'use an http or https endpoint without credentials in the URL',
                  ),
                );
              runtime.change((state) => {
                state.settings.endpoint = endpoint;
                state.settings.protocol = protocol;
                currentSession(state).model = model;
              });
              runtime.request('configure-connection', {
                endpoint,
                protocol,
                provider: 'custom',
                model,
                credentialProvided: !!secret,
              });
              setSecret('');
              notify(
                'connection draft saved; key discarded, no endpoint contacted',
              );
              onClose();
            });
          }}
        >
          <div className={`${DIALOG_PARTS.body} form-stack`}>
            <div className={`${BLOCK} connection-banner`}>
              <Status value="not configured" />
              <span>{t('API URL, key and model')}</span>
            </div>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('base url')}</span>
              <input
                className={FIELD}
                type="url"
                required
                autoFocus
                placeholder="https://api.example.com/v1"
                aria-label={t('base url')}
                value={endpoint}
                onChange={(event) => setEndpoint(event.target.value)}
              />
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('protocol')}</span>
              <select
                className={CHOICE}
                value={protocol}
                onChange={(event) =>
                  setProtocol(event.target.value as typeof protocol)
                }
              >
                <option value="openai">openai</option>
                <option value="anthropic">anthropic</option>
                <option value="responses">responses</option>
              </select>
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('api key')}</span>
              <input
                className={FIELD}
                type="password"
                autoComplete="off"
                aria-label={t('api key')}
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                placeholder="not saved or sent by this preview"
              />
            </label>
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('model')}</span>
              <input
                className={FIELD}
                required
                aria-label={t('connection model')}
                placeholder={t('the model id your endpoint uses')}
                list="connection-models"
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
              <datalist id="connection-models">
                {snapshot.models
                  .filter((item) => item.id !== 'not connected')
                  .map((item) => (
                    <option key={item.id}>{item.id}</option>
                  ))}
              </datalist>
            </label>
            <p className={`${BASE.meta} panel-note`}>
              Credentials stay in this form and are discarded when it closes.
              The desktop host will own the actual connection.
            </p>
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button
              type="button"
              onClick={() => {
                setSecret('');
                onClose();
              }}
            >
              {t('cancel')}
            </Button>
            <Button type="submit" className="primary">
              save connection draft
            </Button>
          </div>
        </form>
      )}
      {dialog === 'trust' && (
        <>
          <div className={DIALOG_PARTS.body}>
            <p>{workspace.path}</p>
            <p>
              {t(
                "Circle can load this workspace's instructions, skills, commands, settings, extensions and hooks after you trust it. Extensions and hooks run code.",
              )}
            </p>
            {workspace.instructions.map((item) => (
              <TechDetails
                key={item.name}
                className="context-source"
                summary={item.name}
              >
                <pre className={TECH_PRE}>{item.content}</pre>
              </TechDetails>
            ))}
            <p className={`${BASE.meta} panel-note`}>
              {workspace.origin === 'native'
                ? t(
                    'This choice is kept locally. The connected Circle runtime must enforce workspace trust before loading project code.',
                  )
                : 'This choice applies only to the sample workspace. No folder is opened or loaded.'}
            </p>
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose}>{t('cancel')}</Button>
            <Button
              className="primary"
              onClick={() =>
                perform(async () => {
                  if (runtime.mode === 'live') {
                    await runtime.request('trust-workspace', {
                      enabled: true,
                      // The folder this row is about, which need not be the active one.
                      workspaceId: workspace.id,
                    });
                    onClose();
                    notify(t('workspace trusted'));
                    return;
                  }
                  runtime.change((state) => {
                    state.workspaces.find(
                      (item) => item.id === workspace.id,
                    )!.trusted = true;
                  });
                  onClose();
                  notify('sample workspace marked trusted');
                })
              }
            >
              {runtime.mode === 'live'
                ? t('trust workspace')
                : 'trust in preview'}
            </Button>
          </div>
        </>
      )}
      {dialog === 'move-session' && (
        <MoveSession key={target.id} session={target} onClose={onClose} />
      )}
      {dialog === 'hotkeys' && (
        <div className={DIALOG_PARTS.body}>
          <div className={`${tableWrapClass()} shortcut-table`}>
            <div className={TABLE_PARTS.scroll}>
              <table className={tableClass()}>
                <tbody>
                  {desktopShortcuts().map(([keys, what]) => (
                    <tr key={keys}>
                      <td>
                        <kbd className={kbdClass()}>{keys}</kbd>
                      </td>
                      <td>{what}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
      {dialog === 'exit' && (
        <>
          <ConfirmMain icon={<Power size={18} />}>
            <p>
              {desktopHost()
                ? t('Quitting stops Circle and the background jobs it started.')
                : 'Closing a real Circle process stops its owned background jobs. This preview can only record the request.'}
            </p>
          </ConfirmMain>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose}>{t('keep working')}</Button>
            <Button
              onClick={() => {
                runtime.request('exit');
                onClose();
                if (desktopHost()) void desktopHost()!.windowControl('quit');
                else notify('exit requested; no runtime process was stopped');
              }}
            >
              {desktopHost() ? t('quit application') : 'request exit'}
            </Button>
          </div>
        </>
      )}
      {dialog === 'job-stop' && selectedJob && (
        <>
          <ConfirmMain icon={<CircleStop size={18} />}>
            <p>
              <strong>
                {selectedJob.id} · {selectedJob.title}
              </strong>
            </p>
            <p>
              {t(
                'The runtime must confirm that the process and its children stopped. A request alone does not establish that.',
              )}
            </p>
          </ConfirmMain>
          <div className={DIALOG_PARTS.foot}>
            <Button onClick={onClose}>{t('keep running')}</Button>
            <Button
              onClick={() => {
                runtime.request('stop-job', { id: selectedJob.id });
                onClose();
                notify(t('stop requested; execution state is unverified'));
              }}
            >
              {t('request stop')}
            </Button>
          </div>
        </>
      )}
      {dialog === 'secret' && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!secret.trim()) {
              notify(t('enter a value or cancel'));
              return;
            }
            if (selectedSecret)
              perform(async () => {
                await runtime.answer(
                  selectedSecret.id,
                  selectedSecret.revision,
                  secret,
                );
                setSecret('');
                onClose();
                notify(
                  runtime.mode === 'live'
                    ? t('secret sent privately')
                    : 'secret discarded by preview; nothing was sent',
                );
              });
          }}
        >
          <div className={`${DIALOG_PARTS.body} form-stack`}>
            <Facts
              values={{
                [t('request')]: selectedSecret?.title ?? t('no pending secret'),
                [t('destination')]: selectedSecret?.target ?? t('none'),
              }}
            />
            <label className={FIELD_PARTS.field}>
              <span className={FIELD_PARTS.label}>{t('secret')}</span>
              <input
                className={FIELD}
                autoFocus
                type="password"
                autoComplete="off"
                aria-label={t('secret value')}
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
              />
            </label>
            <p className={`${BASE.meta} panel-note`}>
              {runtime.mode === 'live'
                ? t(
                    'The value goes directly to the pending secret request. It is excluded from the conversation.',
                  )
                : 'This preview does not retain or transmit the value.'}
            </p>
          </div>
          <div className={DIALOG_PARTS.foot}>
            <Button type="button" onClick={cancelSecret}>
              {t('cancel')}
            </Button>
            <Button type="submit" disabled={!selectedSecret}>
              {runtime.mode === 'live'
                ? t('submit secret')
                : 'record preview response'}
            </Button>
          </div>
        </form>
      )}
      {dialog === 'preview' && (
        <>
          <div className={DIALOG_PARTS.body}>
            <Facts
              values={{
                version: VERSION,
                scope: 'frontend only',
                data: 'synthetic records and your local input',
                runtime: 'not connected',
                models: 'not contacted',
                workspace: desktopHost()
                  ? 'user-selected files through granted handles'
                  : 'no real files accessed',
              }}
            />
            <p>
              Use the interface to review sessions, tools, branches, approvals,
              jobs and settings. Requests remain local. Your real Circle
              settings and sessions are not read.
            </p>
          </div>
          <div className={DIALOG_PARTS.foot}>
            {resetConfirm ? (
              <>
                <Button onClick={() => setResetConfirm(false)}>
                  keep local data
                </Button>
                <Button
                  className="danger"
                  onClick={() => {
                    runtime.reset();
                    onClose();
                    onSession();
                  }}
                >
                  confirm reset
                </Button>
              </>
            ) : (
              <Button onClick={() => setResetConfirm(true)}>
                reset sample data
              </Button>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
export function InteractionDialog({
  item,
  onClose,
}: {
  item: Interaction | null;
  onClose: () => void;
}) {
  const { runtime, perform, notify, snapshot } = useRuntime();
  const [selected, setSelected] = useState<string[]>([]);
  const [comment, setComment] = useState('');
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const planHeading = useId();
  useEffect(() => {
    setSelected([]);
    setComment('');
    setCancelConfirm(false);
  }, [item?.id]);
  const finish = (answer: string) => {
    if (!item) return;
    perform(async () => {
      await runtime.answer(item.id, item.revision, answer);
      onClose();
      notify(
        runtime.mode === 'live'
          ? t('response sent to Circle')
          : 'response recorded locally; runtime not connected',
      );
    });
  };
  const close = () => {
    if (!item) return;
    if (item.status === 'recorded') {
      onClose();
      return;
    }
    // A question or a plan card closes unanswered; only an approval says no
    const asks = item.kind === 'question' || item.kind === 'plan-exit';
    if (asks && (selected.length || comment) && !cancelConfirm) {
      setCancelConfirm(true);
      return;
    }
    finish(asks ? 'cancelled' : 'reject');
  };
  return (
    <Modal
      open={!!item}
      onOpenChange={(open) => {
        if (!open) close();
      }}
      title={
        item?.kind === 'approval' && item.tool
          ? [approvalHeading(item), requestReason(item.reason)]
              .filter(Boolean)
              .join(' · ')
          : item?.kind === 'plan-exit'
            ? t('plan')
            : (item?.title ?? t('request'))
      }
      wide={!!item?.before || !!item?.diff}
      parts
    >
      {item && (
        <>
          <div className={DIALOG_PARTS.body}>
            <div className={`${BASE.meta} interaction-meta`}>
              <Status
                value={item.status === 'pending' ? 'waiting' : 'recorded'}
              />
              {runtime.mode !== 'live' && (
                <code>
                  {item.id} · revision {item.revision}
                </code>
              )}
              <span>
                {runtime.mode === 'live'
                  ? (requestOrigin(item, snapshot.agents) ??
                    t('Circle request'))
                  : 'sample request'}
              </span>
            </div>
            {item.hookReason && (
              <p className={`${BASE.meta} panel-note`}>
                {t('hook')} · {item.hookReason}
              </p>
            )}
            {item.tool?.startsWith('browser_') ? (
              <BrowserApproval input={item.input} />
            ) : item.command ? (
              <pre className={`${REQUEST_PARTS.what} approval-command`}>
                {item.command}
              </pre>
            ) : item.diff ? (
              <DiffBlock diff={item.diff} path={item.target || undefined} />
            ) : (
              item.target && (
                <code className={`${BASE.meta} file-path`}>{item.target}</code>
              )
            )}
            {!item.tool?.startsWith('browser_') &&
              hasToolInput(item.input) &&
              (item.command || item.diff ? (
                <TechDetails
                  className="request-input"
                  summary={t('tool input')}
                >
                  <DataBlock title={t('tool input')} value={item.input} />
                </TechDetails>
              ) : (
                <DataBlock title={t('tool input')} value={item.input} />
              ))}
            {item.before !== undefined && (
              <div className="approval-diff">
                <DataBlock title={t('before')} value={item.before} />
                <DataBlock title={t('after')} value={item.after} />
              </div>
            )}
            {item.status === 'recorded' ? (
              <DataBlock title={t('local response')} value={item.decision} />
            ) : item.kind === 'question' ? (
              <>
                <div
                  className={`${item.multiple ? checkGroupClass() : radioGroupClass()} question-options`}
                >
                  {item.choices?.map((choice) => (
                    <OptionRow
                      key={choice}
                      label={choice}
                      type={item.multiple ? 'checkbox' : 'radio'}
                      name="question"
                      checked={selected.includes(choice)}
                      onChange={(event) =>
                        setSelected(
                          item.multiple
                            ? event.target.checked
                              ? [...selected, choice]
                              : selected.filter((value) => value !== choice)
                            : [choice],
                        )
                      }
                    />
                  ))}
                </div>
                <label className={FIELD_PARTS.label} htmlFor="question-comment">
                  {t('your answer')}
                </label>
                <textarea
                  id="question-comment"
                  className={`${FIELD_BLOCK} short`}
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                />
                {cancelConfirm && (
                  <Notice tone="warn">
                    {t(
                      'Cancel this answer? Press escape again or choose cancel.',
                    )}
                  </Notice>
                )}
              </>
            ) : item.kind === 'plan-exit' ? (
              <>
                <p id={planHeading}>{t('the plan is ready, what next?')}</p>
                <PlanChoices
                  name={item.id}
                  choices={item.choices ?? []}
                  choice={selected[0]}
                  words={comment}
                  disabled={false}
                  labelledBy={planHeading}
                  onChoice={(choice) => setSelected([choice])}
                  onWords={setComment}
                />
                {cancelConfirm && (
                  <Notice tone="warn">
                    {t(
                      'Cancel this answer? Press escape again or choose cancel.',
                    )}
                  </Notice>
                )}
              </>
            ) : (
              <>
                <div className="approval-options">
                  <Button
                    className="primary"
                    onClick={() => finish('allow once')}
                    disabled={
                      runtime.mode === 'live' &&
                      !item.choices?.includes('approve')
                    }
                  >
                    {t('allow once')}
                  </Button>
                  <Button
                    disabled={
                      runtime.mode === 'live' &&
                      !item.choices?.includes('always')
                    }
                    onClick={() => finish('allow for this session')}
                  >
                    {t('allow for this session')}
                  </Button>
                  <Button onClick={() => finish('reject')}>
                    {t('reject')}
                  </Button>
                  {runtime.mode === 'live' &&
                    item.choices?.includes('prefix') && (
                      <Button onClick={() => finish('prefix')}>
                        {t('allow command prefix')}
                      </Button>
                    )}
                </div>
                <label className={FIELD_PARTS.label} htmlFor="reject-reason">
                  {t('reject and explain')}
                </label>
                {/* The reason and its button share a row, as in the inline request, and the
                    button goes under the reason only where the dialog has no room for both */}
                <div className={REQUEST_PARTS.explain}>
                  <input
                    id="reject-reason"
                    className={FIELD_BLOCK}
                    value={comment}
                    onChange={(event) => setComment(event.target.value)}
                  />
                  <Button
                    onClick={() =>
                      finish(comment.trim() ? 'reject: ' + comment : 'reject')
                    }
                  >
                    {t('send rejection')}
                  </Button>
                </div>
              </>
            )}
          </div>
          {item.status !== 'recorded' && item.kind === 'question' && (
            <div className={DIALOG_PARTS.foot}>
              <Button onClick={() => finish('cancelled')}>{t('cancel')}</Button>
              <Button
                className="primary"
                disabled={!selected.length && !comment.trim()}
                onClick={() =>
                  finish(JSON.stringify({ choices: selected, comment }))
                }
              >
                {t('save response')}
              </Button>
            </div>
          )}
          {item.status !== 'recorded' && item.kind === 'plan-exit' && (
            <div className={DIALOG_PARTS.foot}>
              <Button onClick={() => finish('cancelled')}>{t('cancel')}</Button>
              <Button
                className="primary"
                disabled={!planAnswerReady(selected[0], comment)}
                onClick={() => finish(planReply(selected[0]!, comment))}
              >
                {t('send answer')}
              </Button>
            </div>
          )}
        </>
      )}
    </Modal>
  );
}

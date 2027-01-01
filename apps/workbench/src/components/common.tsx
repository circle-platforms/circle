import {
  searchClass,
  searchClearClass,
} from 'circle-design/components/search-field';
import {
  dotClass,
  statusClass,
  type BadgeTone,
} from 'circle-design/components/badge';
import {
  createContext,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  useContext,
} from 'react';
import { wbPageClass } from 'circle-design/components/workbench-shell';
import { segClass } from 'circle-design/components/segmented';
import { switchClass, switchCtlClass } from 'circle-design/components/switch';
import { FILE_PARTS, fileClass } from 'circle-design/components/file-chip';
import { TECH_PARTS, techClass } from 'circle-design/components/tech-details';
import {
  PAGE_HEAD_PARTS,
  pageHeadClass,
} from 'circle-design/components/page-header';
import { kvClass } from 'circle-design/components/description-list';
import { ChevronRight, FileText, Search, X } from 'lucide-react';
import { Button, IconButton, ICON_BUTTON, EMPTY_STATE, SETTING } from './ui';
import { SETTING_PARTS } from 'circle-design/components/section';
import { BASE } from 'circle-design/base';
import { t } from '../i18n';
export {
  Button,
  IconButton,
  ICON_BUTTON,
  EMPTY_STATE,
  Modal,
  ConfirmMain,
  Badge,
  DataBlock,
  CopyButton,
  CopyableText,
  CodeLines,
  DeviceCode,
  RowActions,
  PathLink,
  OpenInTerminalButton,
  EmptyState,
  PaneEmpty,
  Notice,
  FIELD,
  FIELD_BLOCK,
  CHOICE,
  SECTION,
  SETTING,
  BLOCK,
  CARD_STACK,
  OptionRow,
  AskOption,
  TechDetails,
  TECH_PRE,
  usePressAction,
} from './ui';
/** Pages shown inside another frame, the settings dialog's, which gives them their room and
 *  their scroll. */
export const EmbeddedPages = createContext(false);
export function Page({
  title,
  description,
  action,
  className = '',
  children,
}: {
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const embedded = useContext(EmbeddedPages);
  return (
    <section className={`${wbPageClass({ embedded })} ${className}`.trim()}>
      <header className={pageHeadClass()}>
        <div className={PAGE_HEAD_PARTS.top}>
          <div className={PAGE_HEAD_PARTS.main}>
            <h1 className={PAGE_HEAD_PARTS.title}>{title}</h1>
            {description && (
              <p className={PAGE_HEAD_PARTS.facts}>{description}</p>
            )}
          </div>
          {action ? (
            <div className={PAGE_HEAD_PARTS.actions}>{action}</div>
          ) : null}
        </div>
      </header>
      {children}
    </section>
  );
}
export function SearchInput({
  value,
  onChange,
  label = t('search'),
  placeholder = t('search…'),
  autoFocus = false,
  inputProps,
  className,
  size,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
  // The dialog close button is the first tab stop, so this marks the field.
  autoFocus?: boolean;
  // keys, focus and the list it controls, for a search over a list of choices
  inputProps?: InputHTMLAttributes<HTMLInputElement>;
  // where it sits, such as a toolbar's part that takes the room left
  className?: string;
  // the small box of a bar, such as a find bar
  size?: 'sm';
}) {
  const focus = autoFocus || Boolean(inputProps?.autoFocus);
  return (
    <div
      className={`${searchClass({ size })} search-field${className ? ` ${className}` : ''}`}
    >
      <Search size={14} className={BASE.icon} aria-hidden="true" />
      <input
        {...inputProps}
        aria-label={label}
        value={value}
        placeholder={placeholder}
        autoFocus={focus}
        data-initial-focus={focus ? '' : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {/* Shown by the library's style once there is text; the placeholder tells it there is none. */}
      <button
        type="button"
        className={searchClearClass()}
        aria-label={t('clear search')}
        title={t('clear search')}
        onClick={() => onChange('')}
      >
        <X size={14} className={BASE.icon} aria-hidden="true" />
      </button>
    </div>
  );
}
export function Facts({
  values,
  notes = [],
}: {
  values: Record<string, ReactNode>;
  notes?: readonly string[];
}) {
  return (
    <dl className={kvClass()}>
      {Object.entries(values).map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
      {notes.map((note) => (
        <div key={note} className="facts-note">
          <dd>{note}</dd>
        </div>
      ))}
    </dl>
  );
}
export function Switch({
  label,
  checked,
  onChange,
  disabled = false,
}: {
  label: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className={switchClass()}>
      <span>{label}</span>
      <input
        className={switchCtlClass()}
        aria-label={label}
        type="checkbox"
        role="switch"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
    </label>
  );
}
/** A setting with a few named values, one of them chosen: a row with a radio group (one Tab stop, arrow keys move the choice). */
export function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly (readonly [T, string, string?])[];
  onChange: (value: T) => void;
}) {
  const choose = (event: KeyboardEvent<HTMLDivElement>) => {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    const at = options.findIndex(([option]) => option === value);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? options.length - 1
          : step
            ? (at + step + options.length) % options.length
            : -1;
    if (next < 0) return;
    event.preventDefault();
    onChange(options[next][0]);
    const buttons = event.currentTarget.querySelectorAll('button');
    buttons[next]?.focus();
  };
  return (
    <div className={SETTING}>
      <span className={SETTING_PARTS.text}>{label}</span>
      <div
        className={segClass()}
        role="radiogroup"
        aria-label={label}
        onKeyDown={choose}
      >
        {options.map(([option, text, size]) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={value === option}
            tabIndex={value === option ? 0 : -1}
            style={size ? { fontSize: size } : undefined}
            onClick={() => onChange(option)}
          >
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}
export function Fold({
  title,
  open,
  onToggle,
  children,
}: {
  title: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  // The design library's technical details: a summary with its chevron, the body folded away.
  return (
    <details
      className={techClass()}
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open !== open) onToggle();
      }}
    >
      <summary>
        <ChevronRight
          size={12}
          className={`${BASE.icon} ${TECH_PARTS.chev}`}
          aria-hidden="true"
        />
        <span>{title}</span>
      </summary>
      <div className={TECH_PARTS.body}>{children}</div>
    </details>
  );
}
// The states records and cards show; a state not listed is shown as it is.
const STATES: Record<string, () => string> = {
  waiting: () => t('waiting'),
  running: () => t('running'),
  'in progress': () => t('in progress'),
  success: () => t('done'),
  completed: () => t('completed'),
  error: () => t('error'),
  failed: () => t('failed'),
  unknown: () => t('result unavailable'),
  queued: () => t('queued'),
  preparing: () => t('preparing workspace'),
  cancelling: () => t('stopping…'),
  stopping: () => t('stopping…'),
  succeeded: () => t('completed'),
  blocked: () => t('blocked'),
  interrupted: () => t('interrupted'),
  needs_review: () => t('needs review'),
  cancelled: () => t('cancelled'),
  rejected: () => t('rejected'),
  pending: () => t('pending'),
  recorded: () => t('answered'),
  idle: () => t('idle'),
  active: () => t('active'),
  trusted: () => t('trusted'),
  'not trusted': () => t('not trusted'),
  configured: () => t('configured'),
  'not configured': () => t('not configured'),
  connected: () => t('connected'),
  'not connected': () => t('not connected'),
  'reload required': () => t('reload required'),
  're-authorization required': () => t('re-authorization required'),
  'login required': () => t('sign-in required'),
  'waiting for sign-in': () => t('waiting for sign-in'),
  added: () => t('added'),
  modified: () => t('modified'),
  'native browser': () => t('native browser'),
  'not opened': () => t('not opened'),
  'signed in': () => t('signed in'),
  'signed out': () => t('signed out'),
};
// The colour each state has always had, in the shared design library's tones; the rest take the plain grey dot.
const STATUS_TONE: Record<string, BadgeTone> = {
  running: 'info',
  'in progress': 'info',
  active: 'info',
  waiting: 'info',
  'waiting for sign-in': 'info',
  failed: 'fail',
  error: 'fail',
  'not trusted': 'fail',
  trusted: 'pass',
};
/** A run's, task's or terminal's state as a dot in the design library's tones: under way blue, waiting amber, failed
 * red, finished or not started a ring, anything else grey. data-state stays for the interface tests. */
const DOT_TONE: Record<string, BadgeTone> = {
  run: 'info',
  running: 'info',
  preparing: 'info',
  queued: 'info',
  cancelling: 'info',
  wait: 'warn',
  waiting: 'warn',
  needs_review: 'warn',
  blocked: 'warn',
  fail: 'fail',
  failed: 'fail',
  done: 'pending',
  completed: 'pending',
  pending: 'pending',
};
export function StateDot({
  state,
  className,
  ...props
}: { state?: string } & HTMLAttributes<HTMLElement>) {
  return (
    <i
      className={[
        dotClass({ tone: state ? DOT_TONE[state] : undefined }),
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      data-state={state}
      {...props}
    />
  );
}
/** An extension's lamp in the sidebar's footer: the design library's compact status, its dot in the lamp's tone. */
const LAMP_TONE: Record<string, BadgeTone | undefined> = {
  running: 'info',
  wait: 'info',
  error: 'fail',
};
export function LampStatus({
  lamp,
  title,
  children,
}: {
  lamp: string;
  title?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`${statusClass({ tone: LAMP_TONE[lamp] })} extension-lamp-${lamp}`}
      title={title}
    >
      <span className={dotClass()} aria-hidden="true" />
      {children}
    </span>
  );
}
/** Something is waiting for the person: the design library's amber dot. */
export function AttentionDot(props: HTMLAttributes<HTMLElement>) {
  return (
    <i className={`${dotClass({ tone: 'warn' })} attention-dot`} {...props} />
  );
}
export function Status({ value }: { value: string }) {
  return (
    <span
      className={statusClass({ tone: STATUS_TONE[value] })}
      data-status={value}
    >
      <span className={dotClass()} aria-hidden="true" />
      {STATES[value]?.() ?? value}
    </span>
  );
}
/** A file as the Circle design library's file chip: its name, the extension always
 * showing, opened from the name and removed from the cross. In a message box it has
 * the library's size for attachments; under a message, the small one. */
export function FileChip({
  name,
  size,
  onClick,
  onRemove,
}: {
  name: string;
  size?: 'sm';
  onClick?: () => void;
  onRemove?: () => void;
}) {
  const dot = name.lastIndexOf('.');
  const parts = (
    <>
      <span className={FILE_PARTS.base}>
        {dot > 0 ? name.slice(0, dot) : name}
      </span>
      {dot > 0 && <span className={FILE_PARTS.ext}>{name.slice(dot)}</span>}
    </>
  );
  return (
    <span className={`${fileClass({ size })} file-chip`}>
      <FileText
        size={size ? 13 : 16}
        className={BASE.icon}
        aria-hidden="true"
      />
      {onClick ? (
        // The library lays the name's base and extension out as two boxes, which a
        // reader would name with a space between them: the button says the name whole
        <button
          type="button"
          className={FILE_PARTS.name}
          aria-label={name}
          onClick={onClick}
        >
          {parts}
        </button>
      ) : (
        <span className={FILE_PARTS.name}>{parts}</span>
      )}
      {onRemove && (
        <button
          type="button"
          className={FILE_PARTS.remove}
          aria-label={t('remove {name}', { name })}
          onClick={onRemove}
        >
          <X size={size ? 12 : 13} className={BASE.icon} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
export function PreviewNotice() {
  return (
    <div className={`${BASE.meta} preview-note`}>
      local preview · runtime not connected
    </div>
  );
}
export function RequestNotice() {
  return (
    <p className={BASE.meta}>
      Requests stay in this browser until a runtime is connected.
    </p>
  );
}

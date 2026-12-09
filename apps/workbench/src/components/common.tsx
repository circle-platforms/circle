import {
  dotClass,
  statusClass,
  type BadgeTone,
} from 'circle-design/components/badge';
import { useId, type InputHTMLAttributes, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, FileText, Search, X } from 'lucide-react';
import { Button, IconButton, ICON_BUTTON } from './ui';
import { t } from '../i18n';
export {
  Button,
  IconButton,
  ICON_BUTTON,
  Modal,
  Badge,
  DataBlock,
  CopyButton,
  CopyableText,
  DeviceCode,
  RowActions,
  PathLink,
  OpenInTerminalButton,
  EmptyState,
  PaneEmpty,
  usePressAction,
} from './ui';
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
  return (
    <section className={`page ${className}`.trim()}>
      <header className="page-heading">
        <div>
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {action}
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
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  placeholder?: string;
  // The dialog close button is the first tab stop, so this marks the field.
  autoFocus?: boolean;
  // keys, focus and the list it controls, for a search over a list of choices
  inputProps?: InputHTMLAttributes<HTMLInputElement>;
}) {
  const focus = autoFocus || Boolean(inputProps?.autoFocus);
  return (
    <div className="search-field">
      <Search size={15} />
      <input
        {...inputProps}
        aria-label={label}
        value={value}
        placeholder={placeholder}
        autoFocus={focus}
        data-initial-focus={focus ? '' : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <IconButton
          type="button"
          label={t('clear search')}
          onClick={() => onChange('')}
        >
          <X size={13} />
        </IconButton>
      )}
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
    <dl className="facts">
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
    <label className="toggle">
      <span>{label}</span>
      <input
        aria-label={label}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <i />
    </label>
  );
}
/** A setting with a few named values, one of them chosen: a row with its buttons. */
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
  return (
    <div className="setting-row">
      <span>{label}</span>
      <div className="segmented" role="group" aria-label={label}>
        {options.map(([option, text, size]) => (
          <button
            key={option}
            aria-pressed={value === option}
            className={value === option ? 'active' : ''}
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
  const bodyId = useId();
  return (
    <div className="fold">
      <button
        type="button"
        className="fold-title"
        onClick={onToggle}
        aria-expanded={open}
        aria-controls={bodyId}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{title}</span>
      </button>
      {open && (
        <div id={bodyId} className="fold-body">
          {children}
        </div>
      )}
    </div>
  );
}
// The states records and cards show; a state not listed is shown as it is.
const STATES: Record<string, () => string> = {
  waiting: () => t('waiting'),
  running: () => t('running'),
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
  active: 'info',
  waiting: 'info',
  'waiting for sign-in': 'info',
  failed: 'fail',
  error: 'fail',
  'not trusted': 'fail',
  trusted: 'pass',
};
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
export function FileChip({
  name,
  onClick,
  onRemove,
}: {
  name: string;
  onClick?: () => void;
  onRemove?: () => void;
}) {
  return (
    <span className="file-chip">
      <button type="button" onClick={onClick}>
        <FileText size={12} />
        {name}
      </button>
      {onRemove && (
        <button
          type="button"
          aria-label={t('remove {name}', { name })}
          onClick={onRemove}
        >
          <X size={11} />
        </button>
      )}
    </span>
  );
}
export function PreviewNotice() {
  return (
    <div className="preview-note">local preview · runtime not connected</div>
  );
}
export function RequestNotice() {
  return (
    <p className="muted small">
      Requests stay in this browser until a runtime is connected.
    </p>
  );
}

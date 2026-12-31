import { linkClass } from 'circle-design/components/link';
import { COPY_PARTS, copyClass } from 'circle-design/components/copy-button';
import {
  CONFIRM_PARTS,
  confirmClass,
} from 'circle-design/components/confirm-dialog';
import { DIALOG_PARTS, dialogClass } from 'circle-design/components/dialog';
import { tooltipClass } from 'circle-design/components/tooltip';
import { CARD_PARTS } from 'circle-design/components/card';
import { badgeClass, dotClass } from 'circle-design/components/badge';
import { btnClass, type ButtonVariant } from 'circle-design/components/button';
import { iconBtnClass } from 'circle-design/components/icon-button';
import { EMPTY_PARTS, emptyClass } from 'circle-design/components/empty-state';
import { controlClass } from 'circle-design/components/text-field';
import { selectClass } from 'circle-design/components/select';
import { sectionClass, settingClass } from 'circle-design/components/section';
import { CODE_PARTS, codeClass } from 'circle-design/components/code-block';
import { RADIO_PARTS, radioClass } from 'circle-design/components/radio';
import { ASK_PARTS } from 'circle-design/components/question-card';
import { TECH_PARTS, techClass } from 'circle-design/components/tech-details';
import {
  CHECK_MARKS,
  CHECK_PARTS,
  checkClass,
} from 'circle-design/components/checkbox';
import {
  BANNER_PARTS,
  bannerClass,
  type BannerTone,
} from 'circle-design/components/banner';
import { BASE } from 'circle-design/base';
import {
  Check,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  Copy,
  Info,
  Search,
  ShieldAlert,
  SquareTerminal,
  TriangleAlert,
  X,
} from 'lucide-react';
import { Dialog, Tooltip } from 'radix-ui';
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ComponentType,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  type InputHTMLAttributes,
  createContext,
  useContext,
} from 'react';
import { runControlAction } from '../model/session-row';
import { focusDialogField, focusMarkedField } from '../model/dialog-focus';
import { t } from '../i18n';
import { useNotify } from '../app/context';
import { copyText } from '../host';
/** Handlers for a button that acts as soon as it is pressed and must not act
 * again on that press's click. A press whose click never comes, because the
 * pointer left before the release or the press was cancelled, must not swallow
 * the next activation, and keyboard activation (`detail` 0) is its own action. */
export function usePressAction(action: () => void) {
  const actedOnPress = useRef(false);
  return {
    onPointerDown: (event: PointerEvent<HTMLButtonElement>) => {
      if (
        !runControlAction({
          kind: 'press',
          button: event.button,
          actedOnPress: false,
        })
      )
        return;
      actedOnPress.current = true;
      action();
    },
    onPointerCancel: () => {
      actedOnPress.current = false;
    },
    onClick: (event: MouseEvent<HTMLButtonElement>) => {
      const again =
        event.detail === 0 ||
        runControlAction({
          kind: 'click',
          button: 0,
          actedOnPress: actedOnPress.current,
        });
      actedOnPress.current = false;
      if (again) action();
    },
  };
}

export function Button({
  children,
  className = '',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> }) {
  return (
    <button className={buttonClasses(className)} {...props}>
      {children}
    </button>
  );
}
// A form's text controls are the design library's bare control, its selects the library's select; FIELD_BLOCK takes
// the whole width.
export const FIELD = controlClass();
export const FIELD_BLOCK = controlClass({ block: true });
export const CHOICE = selectClass();
// A settings page's parts are the design library's sections, and a setting its settings row.
export const SECTION = sectionClass();
// A part that stands apart on its own ground, such as a connection's state.
export const BLOCK = sectionClass({ block: true });
export const SETTING = settingClass();
// The shared design library's buttons at the compact sizes of the workbench's bars and rows.
export const ICON_BUTTON = iconBtnClass({ size: 'sm' });
// A stack of cards, one under another: the design library's card stack, the side column of its board, which stands
// alone here.
export const CARD_STACK = CARD_PARTS.boardSide;
// Empty states: a whole page's centred; a pane's centred and compact. The old names stay as hooks for placement.
export const EMPTY_STATE = emptyClass({ center: true });
export const PANE_EMPTY = emptyClass({ center: true, compact: true });
// A button's look is in its class names: primary, danger or ghost; anything else is a plain
// (secondary) button. Other names (a place's own, such as github-try) stay on the element.
// A look the design library wrote out whole (a banner's action, bannerActionClass()) is
// used as it is.
const LOOKS = ['primary', 'danger', 'ghost'];
function buttonClasses(className: string): string {
  const names = className.split(/\s+/).filter(Boolean);
  if (names.includes('ch-btn')) return names.join(' ');
  const variant: ButtonVariant = names.includes('primary')
    ? 'primary'
    : names.includes('danger')
      ? 'danger'
      : names.includes('ghost')
        ? 'ghost'
        : 'secondary';
  const own = names.filter((name) => !LOOKS.includes(name));
  return [btnClass({ variant, size: 'sm' }), ...own].join(' ');
}
export function IconButton({
  label,
  tipOpen,
  children,
  ref,
  className = '',
  look,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string;
  /** The button's own look in place of the small icon button's, as the copy button has. */
  look?: string;
  /** Set to force the tip open or closed. Omit it to follow hover and focus. */
  tipOpen?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  const [hovered, setHovered] = useState(false);
  const actedOnPress = useRef(false);
  useEffect(() => {
    if (tipOpen === false) setHovered(false);
  }, [tipOpen]);
  // `tipOpen` forces the tip. Otherwise hover and focus decide, including after a
  // forced close, so the same button can show a tip again.
  const shown = tipOpen === true ? true : tipOpen === false ? false : hovered;
  return (
    <Tooltip.Root
      open={shown}
      onOpenChange={(next) => {
        if (tipOpen === undefined) setHovered(next);
      }}
    >
      <Tooltip.Trigger asChild>
        <button
          ref={ref}
          className={[
            look ?? ICON_BUTTON,
            ...className.split(/\s+/).filter(Boolean),
          ].join(' ')}
          aria-label={label}
          {...props}
          onPointerDown={(event) => {
            // A press can hide this still-mounted button before its click arrives.
            // A later press is a new action, even when the old click never came.
            if (event.button === 0) actedOnPress.current = false;
            props.onPointerDown?.(event);
            if (!shown) return;
            if (
              !runControlAction({
                kind: 'press',
                button: event.button,
                actedOnPress: false,
              })
            )
              return;
            actedOnPress.current = true;
            props.onClick?.(event as unknown as MouseEvent<HTMLButtonElement>);
          }}
          onFocus={(event) => {
            props.onFocus?.(event);
            // The tip shows on focus for who comes by keyboard. A press, or code after one, would leave it open.
            if (!event.currentTarget.matches(':focus-visible'))
              event.preventDefault();
          }}
          onPointerCancel={(event) => {
            actedOnPress.current = false;
            props.onPointerCancel?.(event);
          }}
          onClick={(event) => {
            const again =
              event.detail === 0 ||
              runControlAction({
                kind: 'click',
                button: 0,
                actedOnPress: actedOnPress.current,
              });
            actedOnPress.current = false;
            if (again) props.onClick?.(event);
          }}
        >
          {children}
        </button>
      </Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content className={tooltipClass()} sideOffset={7}>
          {label}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
/** What a dialog gives its confirmation: the title, and the id that says what happens, which describes the dialog. */
const ConfirmContext = createContext({ title: '', consequences: '' });
/** A confirmation's main row: its icon, then the dialog's title and what happens. */
export function ConfirmMain({
  icon,
  children,
}: {
  icon: ReactNode;
  children: ReactNode;
}) {
  const { title, consequences } = useContext(ConfirmContext);
  return (
    <div className={CONFIRM_PARTS.main}>
      <span className={CONFIRM_PARTS.icon} aria-hidden="true">
        {icon}
      </span>
      <div className={CONFIRM_PARTS.text}>
        <Dialog.Title className={DIALOG_PARTS.title}>{title}</Dialog.Title>
        <div className={CONFIRM_PARTS.desc} id={consequences}>
          {children}
        </div>
      </div>
    </div>
  );
}
export function Modal({
  open,
  onOpenChange,
  title,
  description,
  children,
  wide = false,
  long = false,
  className = '',
  restoreFocus = false,
  dismissOutside = true,
  onCloseAutoFocus,
  onEscapeKeyDown,
  parts = false,
  confirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  wide?: boolean;
  /** A body that scrolls under a hairline below the title: the library's long dialog. */
  long?: boolean;
  /**
   * The children are the dialog's parts: its body (DIALOG_PARTS.body) and, for its
   * actions, its foot (DIALOG_PARTS.foot), which stays in view while the body scrolls.
   * A form may wrap the two. Otherwise the children are the body.
   */
  parts?: boolean;
  /**
   * A confirmation before an action that cannot be undone or that affects others: the
   * library's small card with no head. The children are ConfirmMain, which carries the
   * title, and the foot. danger for an action that cannot be undone.
   */
  confirm?: { tone?: 'danger' };
  className?: string;
  /** Restore the focused control when this dialog closes, even outside another dialog. */
  restoreFocus?: boolean;
  dismissOutside?: boolean;
  onCloseAutoFocus?: (event: Event) => void;
  /** Called before `esc` closes the dialog; `preventDefault` keeps it open. */
  onEscapeKeyDown?: (event: KeyboardEvent) => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  const consequences = useId();
  const confirmation = useMemo(
    () => ({ title, consequences }),
    [title, consequences],
  );
  const interactedField = useRef<HTMLElement | null>(null);
  const rememberField = (target: EventTarget | null) => {
    if (
      target instanceof HTMLElement &&
      target.matches('input, textarea, select, [contenteditable="true"]')
    )
      interactedField.current = target;
  };

  // A nested dialog, or one that opts in, returns the keyboard to its opener.
  const opener = useRef<HTMLElement | null>(null);
  // An autofocus field can take focus during mounting, before Radix reports that the
  // dialog opened. Remember the last outside focus while the dialog is closed.
  const lastOutsideFocus = useRef<HTMLElement | null>(null);
  // A temporary search dialog can open this one and then disappear. Keep the last
  // control in the window as a fallback when that dialog's opener is gone.
  const lastWindowFocus = useRef<HTMLElement | null>(null);
  const openNow = useRef(open);
  openNow.current = open;
  useEffect(() => {
    if (!restoreFocus) return;
    const remember = (target: EventTarget | null) => {
      if (
        !openNow.current &&
        target instanceof HTMLElement &&
        target !== document.body &&
        !content.current?.contains(target)
      ) {
        lastOutsideFocus.current = target;
        if (!target.closest('[role="dialog"]'))
          lastWindowFocus.current = target;
      }
    };
    const onFocus = (event: FocusEvent) => remember(event.target);
    remember(document.activeElement);
    document.addEventListener('focusin', onFocus, true);
    return () => document.removeEventListener('focusin', onFocus, true);
  }, [restoreFocus]);
  useEffect(() => {
    if (!open) {
      interactedField.current = null;
      return;
    }
    // A menu that opened the dialog restores its trigger in a timeout. A nested
    // timeout runs after that, so the field keeps the focus and the keystrokes.
    let nested = 0;
    const timer = window.setTimeout(() => {
      nested = window.setTimeout(() => {
        if (content.current)
          focusDialogField(content.current, interactedField.current);
      }, 0);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(nested);
    };
  }, [open, title]);
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className={`${DIALOG_PARTS.scrim} dialog-overlay`} />
        <Dialog.Content
          ref={content}
          onPointerDownOutside={(event) => {
            if (!dismissOutside) event.preventDefault();
          }}
          className={[
            dialogClass({
              size: wide ? 'lg' : confirm ? 'sm' : undefined,
              long,
            }),
            confirm && confirmClass(confirm),
            'dialog-content',
            className,
          ]
            .filter(Boolean)
            .join(' ')}
          onCloseAutoFocus={(event) => {
            onCloseAutoFocus?.(event);
            if (event.defaultPrevented) {
              opener.current = null;
              return;
            }
            // React's autofocus can skip Radix's open event entirely.
            const original =
              opener.current ??
              (restoreFocus ? lastOutsideFocus.current : null);
            opener.current = null;
            const target = original?.isConnected
              ? original
              : restoreFocus
                ? lastWindowFocus.current
                : null;
            // A dialog that was already open can still be underneath this one even
            // when it had not yet focused a control when the settings menu was used.
            // Keep the keyboard in that dialog rather than trying to focus the
            // now-inert window behind it.
            const underneath = restoreFocus
              ? [...document.querySelectorAll<HTMLElement>('[role="dialog"]')]
                  .filter((dialog) => dialog !== content.current)
                  .at(-1)
              : undefined;
            if (
              underneath &&
              (!target?.isConnected || !underneath.contains(target))
            ) {
              event.preventDefault();
              if (!underneath.contains(document.activeElement))
                underneath.focus({ preventScroll: true });
              return;
            }
            if (!target?.isConnected) return;
            // Return the keyboard to the control that opened this dialog.
            event.preventDefault();
            target.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={onEscapeKeyDown}
          aria-describedby={
            confirm
              ? consequences
              : description
                ? 'dialog-description'
                : undefined
          }
          onOpenAutoFocus={(event) => {
            const active = document.activeElement;
            if (
              active instanceof HTMLElement &&
              active !== document.body &&
              !content.current?.contains(active) &&
              (restoreFocus || active.closest('[role="dialog"]'))
            )
              opener.current = active;
            else
              opener.current = restoreFocus ? lastOutsideFocus.current : null;
            // The close button is the first tab stop. Leaving focus there drops
            // keystrokes, and the composer behind the dialog receives them.
            event.preventDefault();
            if (event.currentTarget instanceof Element)
              focusMarkedField(event.currentTarget, event);
          }}
          onInputCapture={(event) => rememberField(event.target)}
          onPointerDownCapture={(event) => rememberField(event.target)}
          onKeyDownCapture={(event) => rememberField(event.target)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape') event.stopPropagation();
          }}
        >
          {!confirm && (
            <div className={DIALOG_PARTS.head}>
              <div className={DIALOG_PARTS.titles}>
                <Dialog.Title className={DIALOG_PARTS.title}>
                  {title}
                </Dialog.Title>
                {description && (
                  <Dialog.Description
                    id="dialog-description"
                    className={DIALOG_PARTS.sub}
                  >
                    {description}
                  </Dialog.Description>
                )}
              </div>
              <Dialog.Close asChild>
                <button className={ICON_BUTTON} aria-label={t('close dialog')}>
                  <X size={17} />
                </button>
              </Dialog.Close>
            </div>
          )}
          <ConfirmContext.Provider value={confirmation}>
            {parts || confirm ? (
              children
            ) : (
              <div className={DIALOG_PARTS.body}>{children}</div>
            )}
          </ConfirmContext.Provider>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
// The shared design library's tones for the badge colours used here.
const BADGE_TONE = {
  neutral: undefined,
  green: 'pass',
  amber: 'warn',
  blue: 'info',
} as const;
export function Badge({
  children,
  tone = 'neutral',
}: {
  children: ReactNode;
  tone?: 'neutral' | 'green' | 'amber' | 'blue';
}) {
  const shared = BADGE_TONE[tone];
  return (
    <span className={badgeClass({ tone: shared })}>
      <span className={dotClass({ tone: shared })} aria-hidden="true" />
      {children}
    </span>
  );
}
const NOTICE_ICONS = {
  neutral: Info,
  info: Info,
  warn: TriangleAlert,
  fail: CircleAlert,
  pass: CircleCheck,
} as const;

/** A message that stays where it was raised, drawn as the Circle design
 * library's banner: the tone colours the band and its icon. page: the band
 * across the whole width of a view, square, a hairline under it. */
export function Notice({
  tone = 'neutral',
  title,
  actions,
  role,
  page,
  className,
  children,
}: {
  tone?: BannerTone;
  title?: ReactNode;
  actions?: ReactNode;
  role?: 'alert' | 'status';
  page?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const Icon = NOTICE_ICONS[tone];
  return (
    <div
      className={`${bannerClass({ tone, page })}${className ? ` ${className}` : ''}`}
      role={role}
    >
      <div className={BANNER_PARTS.in}>
        <Icon className={BANNER_PARTS.icon} size={16} aria-hidden="true" />
        <p className={BANNER_PARTS.body}>
          {title != null && (
            <>
              <strong className={BANNER_PARTS.title}>{title}</strong>{' '}
            </>
          )}
          <span className={BANNER_PARTS.text}>{children}</span>
        </p>
        {actions != null && (
          <div className={BANNER_PARTS.actions}>{actions}</div>
        )}
      </div>
    </div>
  );
}

/** One option of a group, as the design library's radio or checkbox row: the
 * control, its words, a hint under them. */
/**
 * An option of a question the card asks, as the design library's question card draws it:
 * the whole row is the target, a drawn mark (round for one answer, square with a check for
 * several) beside the label and what it does.
 */
export function AskOption({
  type,
  label,
  hint,
  hintId,
  ...input
}: {
  type: 'radio' | 'checkbox';
  label: ReactNode;
  hint?: ReactNode;
  hintId?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  return (
    <label className={ASK_PARTS.opt}>
      <input type={type} {...input} />
      <span className={ASK_PARTS.mark}>
        {type === 'checkbox' && (
          <Check size={12} className={BASE.icon} aria-hidden="true" />
        )}
      </span>
      <span className={ASK_PARTS.text}>
        <span className={ASK_PARTS.label}>{label}</span>
        {hint != null && hint !== '' && (
          <span className={ASK_PARTS.desc} id={hintId}>
            {hint}
          </span>
        )}
      </span>
    </label>
  );
}
export function OptionRow({
  type,
  label,
  hint,
  hintId,
  ...input
}: {
  type: 'radio' | 'checkbox';
  label: ReactNode;
  hint?: ReactNode;
  hintId?: string;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const words = (
    <>
      {hint != null && hint !== '' && (
        <span
          className={type === 'radio' ? RADIO_PARTS.hint : CHECK_PARTS.hint}
          id={hintId}
        >
          {hint}
        </span>
      )}
    </>
  );
  if (type === 'checkbox')
    return (
      <label className={checkClass()}>
        <span className={CHECK_PARTS.box}>
          <input type="checkbox" {...input} />
          <svg viewBox={CHECK_MARKS.viewBox} aria-hidden="true">
            <path className={CHECK_PARTS.tick} d={CHECK_MARKS.tick} />
            <path className={CHECK_PARTS.dash} d={CHECK_MARKS.dash} />
          </svg>
        </span>
        <span className={CHECK_PARTS.text}>
          {label}
          {words}
        </span>
      </label>
    );
  return (
    <label className={radioClass()}>
      <input type="radio" {...input} />
      <span className={RADIO_PARTS.text}>
        <span className={RADIO_PARTS.title}>{label}</span>
        {words}
      </span>
    </label>
  );
}

/** Things folded away for troubleshooting (a call's arguments and output, an error's
 * text), as the design library's technical details: a quiet summary with its chevron,
 * the content on a sunken ground under it. */
export function TechDetails({
  summary,
  className,
  open,
  onSummaryClick,
  children,
}: {
  summary: ReactNode;
  className?: string;
  open?: boolean;
  onSummaryClick?: (event: MouseEvent<HTMLElement>) => void;
  children: ReactNode;
}) {
  return (
    <details
      className={className ? `${techClass()} ${className}` : techClass()}
      open={open}
    >
      <summary onClick={onSummaryClick}>
        <ChevronRight
          size={12}
          className={`${BASE.icon} ${TECH_PARTS.chev}`}
          aria-hidden="true"
        />
        {summary}
      </summary>
      <div className={TECH_PARTS.body}>{children}</div>
    </details>
  );
}

/** Raw text in technical details: kept to a few lines' height, as written. */
export const TECH_PRE = TECH_PARTS.pre;

/** A drawer mode with nothing yet, as the Circle design library's empty state in a
 * pane: the mode's line icon, its name and one line under it. */
export function PaneEmpty({
  icon: Icon,
  title,
  text,
  className,
}: {
  icon: ComponentType<{
    size?: number;
    strokeWidth?: number;
    className?: string;
  }>;
  title?: string;
  text?: string;
  className?: string;
}) {
  return (
    <div
      className={`${PANE_EMPTY} pane-empty${className ? ` ${className}` : ''}`}
      role="status"
    >
      <Icon size={22} className={BASE.icon} />
      {title && <h3 className={EMPTY_PARTS.title}>{title}</h3>}
      {text && <p className={EMPTY_PARTS.text}>{text}</p>}
    </div>
  );
}
export function EmptyState({
  title,
  children,
  icon,
}: {
  title: string;
  children?: ReactNode;
  icon?: ReactNode;
}) {
  return (
    <div className={`${EMPTY_STATE} empty-state`}>
      <span className={EMPTY_PARTS.art}>{icon ?? <Search size={25} />}</span>
      <h3 className={EMPTY_PARTS.title}>{title}</h3>
      {children && <p className={EMPTY_PARTS.text}>{children}</p>}
    </div>
  );
}
export function PermissionState() {
  return (
    <div className={`${EMPTY_STATE} empty-state permission-state`}>
      <span className={EMPTY_PARTS.art}>
        <ShieldAlert size={28} />
      </span>
      <h2 className={EMPTY_PARTS.title}>{t('permission required')}</h2>
      <p className={EMPTY_PARTS.text}>
        {t('This view requires access from a connected runtime.')}
      </p>
    </div>
  );
}
/**
 * The one copy button: the same icon everywhere, a check for a moment once the text is
 * copied, and the notice line where a runtime shows one. A copy button sits on the text it
 * copies (CopyableText), or at the right end of a row's head when that text is folded.
 */
export function CopyButton({
  text,
  label = t('copy'),
  code = false,
  xs = false,
}: {
  text: string | (() => string);
  label?: string;
  /** In a code block's tools: the code block's own copy button. */
  code?: boolean;
  /** The 24-pixel compact size, for a message's footer row. */
  xs?: boolean;
}) {
  const notify = useNotify();
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = () =>
    copyText(typeof text === 'function' ? text() : text).then(
      () => {
        notify?.(t('copied'));
        setDone(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1200);
      },
      () => notify?.(t('clipboard unavailable')),
    );
  // Both marks are drawn; the library's copied state turns the copy mark into a check. A copy button never submits:
  // in a form, such as the ChatGPT sign-in's, an untyped one would be the form's default button, and Enter in a field
  // would copy over the clipboard.
  return code ? (
    <IconButton
      type="button"
      className={`${CODE_PARTS.copy}${done ? ' is-copied' : ''}`}
      label={label}
      onClick={copy}
    >
      <Copy size={14} className={`${BASE.icon} is-idle`} aria-hidden />
      <Check size={14} className={`${BASE.icon} is-done`} aria-hidden />
    </IconButton>
  ) : (
    <IconButton
      type="button"
      look={copyClass(xs ? { xs: true } : undefined)}
      label={label}
      data-state={done ? 'copied' : undefined}
      onClick={copy}
    >
      <span className={COPY_PARTS.marks}>
        <Copy
          size={14}
          className={`${BASE.icon} ${COPY_PARTS.idle}`}
          aria-hidden
        />
        <Check
          size={14}
          className={`${BASE.icon} ${COPY_PARTS.done}`}
          aria-hidden
        />
      </span>
    </IconButton>
  );
}

/** Text that copies itself: its copy button in its top right corner, the text clear of it. */
export function CopyableText({
  text,
  copy,
  label,
  className,
  tabIndex,
  wrap,
  selectAll,
}: {
  text: string;
  /** What the button copies when it is not the text shown, such as a command without its `$`. */
  copy?: string;
  label?: string;
  className?: string;
  tabIndex?: number;
  wrap?: boolean;
  /** A click selects the whole text, for an address or a command copied as one. */
  selectAll?: boolean;
}) {
  return (
    <figure
      className={codeClass({ plain: true, wrap: wrap !== false, selectAll })}
    >
      <span className={CODE_PARTS.tools}>
        <CopyButton text={copy ?? text} label={label} code />
      </span>
      <CodeLines className={className} tabIndex={tabIndex} text={text} />
    </figure>
  );
}

/** Text in the design library's code block body: one span a line, a newline between
 * them so a copy keeps the lines. */
/** Text as it was written, in the design library's code body: a line a span, a newline between them, so it reads and
 *  copies exactly as it came. */
export function CodeLines({
  text,
  className,
  tabIndex,
}: {
  text: string;
  className?: string;
  tabIndex?: number;
}) {
  const lines = text.split('\n');
  // A last newline stays in the text (a copy or a reader gets it) without a line of its own.
  const trailing = lines.length > 1 && lines[lines.length - 1] === '';
  if (trailing) lines.pop();
  return (
    <pre
      className={
        className ? `${CODE_PARTS.body} ${className}` : CODE_PARTS.body
      }
      tabIndex={tabIndex}
    >
      <code>
        {lines.map((line, index) => (
          <Fragment key={index}>
            {index ? '\n' : null}
            <span className={CODE_PARTS.line}>{line}</span>
          </Fragment>
        ))}
        {trailing ? '\n' : null}
      </code>
    </pre>
  );
}

/**
 * A one-time code a person types on another site, as the GitHub and Hub cards show one:
 * the words that say where, the code, and its copy button beside it.
 */
export function DeviceCode({ prompt, code }: { prompt: string; code: string }) {
  return (
    <div className={`${COPY_PARTS.code} device-code`}>
      <p>{prompt}</p>
      <span className={`${COPY_PARTS.codeRow} device-code-row`}>
        <code className={COPY_PARTS.codeValue}>{code}</code>
        <CopyButton text={code} label={t('copy code')} />
      </span>
    </div>
  );
}

/**
 * A row's actions: icons at the right end of its head, never a row of buttons of their own.
 * They are the head's own children, as the design library writes a tool row's action and a
 * section item's button; a tool row marks its action with TOOLCALL_PARTS.act.
 */
export function RowActions({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

/**
 * A file named where it is shown, opened by its own name: a call's path, an approval's
 * target, a change, a plan. Nothing beside it opens it. Its name is what it shows, the
 * whole path its title.
 */
// A path that opens its file: the design library's quiet link, cut at the end of its room.
const PATH_LINK = linkClass({ quiet: true });
export function PathLink({
  path,
  onOpen,
  className,
  wrap = false,
  children,
}: {
  path: string;
  onOpen: () => void;
  className?: string;
  /** Wraps a long path over lines instead of cutting it: an approval's target, a plan's file. */
  wrap?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={`${PATH_LINK} path-link${className ? ` ${className}` : ''}`}
      data-wrap={wrap || undefined}
      title={path}
      onClick={(event) => {
        // A row that opens or folds on a click leaves this one to the link
        event.stopPropagation();
        onOpen();
      }}
    >
      {children ?? path}
    </button>
  );
}

/**
 * Opens a command in a terminal tab, from a tool call or a background job: busy while it
 * opens, and what went wrong handed to the row, which says it under itself.
 */
export function OpenInTerminalButton({
  open,
  onError,
  className,
}: {
  open: (trigger: HTMLElement) => Promise<unknown>;
  onError: (message: string) => void;
  /** The place's own part, such as a tool row's action. */
  className?: string;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <IconButton
      label={t('open in terminal')}
      className={className}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={async (event) => {
        const trigger = event.currentTarget;
        setBusy(true);
        onError('');
        try {
          await open(trigger);
        } catch (failure) {
          onError(
            failure instanceof Error
              ? failure.message
              : t('command terminal could not be opened; try again'),
          );
        } finally {
          setBusy(false);
        }
      }}
    >
      <SquareTerminal size={13} />
    </IconButton>
  );
}

/** A titled block of text that copies itself, as tool calls, approvals and pages show one. */
export function DataBlock({
  title,
  value,
  tabIndex,
  wrap,
  copy,
  copyLabel,
  className,
}: {
  title: string;
  value: unknown;
  tabIndex?: number;
  wrap?: boolean;
  /** What the button copies when it is not the text shown. */
  copy?: string;
  /** The button's name; `copy` when not given. */
  copyLabel?: string;
  /** A name the place gives the block, such as a hook for its checks. */
  className?: string;
}) {
  const text =
    typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return (
    // Named by its title alone: the caption also holds the copy button, whose name would
    // otherwise run into the figure's
    <figure
      className={`${codeClass({ plain: true, wrap: wrap !== false })} data-block${className ? ` ${className}` : ''}`}
      aria-label={title}
    >
      <figcaption className={CODE_PARTS.head}>
        <span className={CODE_PARTS.lang}>{title}</span>
        <span className={CODE_PARTS.tools}>
          <CopyButton text={copy ?? text} label={copyLabel} code />
        </span>
      </figcaption>
      <CodeLines text={text} tabIndex={tabIndex} />
    </figure>
  );
}

import { COMPOSER_PARTS } from 'circle-design/components/composer';
import {
  MODEL_PARTS,
  modelClass,
  modelMenuClass,
} from 'circle-design/components/model-picker';
import {
  MENU_PARTS,
  menuClass,
  menuItemClass,
} from 'circle-design/components/dropdown-menu';
import { BASE } from 'circle-design/base';
import { useRuntime } from '../app/context';
import { connectionState } from '../model/connection-state';
import { DropdownMenu } from 'radix-ui';
import {
  Check,
  ChevronDown,
  FileCheck,
  Hand,
  ListChecks,
  Zap,
} from 'lucide-react';
import type { Effort, Model, Session, SessionMode } from '../model/types';
import { modelNote } from '../model/opencode-text';
import { EFFORTS, MODES, sessionMode } from '../model/state';
import { t } from '../i18n';
import './composer.css';

export const MODE_TEXT: Record<
  SessionMode,
  { label: () => string; detail: () => string; icon: typeof Hand }
> = {
  manual: {
    label: () => t('manual'),
    detail: () => t('asks before each change and command'),
    icon: Hand,
  },
  'accept-edits': {
    label: () => t('accept edits'),
    detail: () =>
      t(
        'workspace edits and verified read-only commands run without asking; writes and deletes still ask',
      ),
    icon: FileCheck,
  },
  plan: {
    label: () => t('plan'),
    detail: () => t('read-only: researches and writes a plan, changes nothing'),
    icon: ListChecks,
  },
  auto: {
    label: () => t('auto'),
    // Shown when it is turned on: what it lets through
    detail: () =>
      t(
        'asks nothing: commands that delete, certificate warnings and uploads go ahead; use it only where that is safe',
      ),
    icon: Zap,
  },
};

type MenuPlacement = {
  /** Home opens downward; a session composer at the bottom of the window opens upward. */
  side?: 'top' | 'bottom';
  onCloseFocus?: () => void;
};

export function closeMenu(
  onCloseFocus?: () => void,
): (event: { preventDefault(): void }) => void {
  return (event) => {
    event.preventDefault();
    // Exit animations can finish after another overlay has already taken focus.
    if (
      document.querySelector(
        '[role="menu"][data-state="open"], [role="dialog"][data-state="open"]',
      )
    )
      return;
    onCloseFocus?.();
  };
}

/** How the session answers approvals: manual, accept edits, plan or auto. */
export function ModeMenu({
  session,
  onMode,
  side = 'top',
  onCloseFocus,
}: {
  session: Session;
  onMode: (mode: SessionMode) => void;
} & MenuPlacement) {
  const mode = sessionMode(session);
  const Icon = MODE_TEXT[mode].icon;
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          className={`${COMPOSER_PARTS.chip} ${COMPOSER_PARTS.mode} footbar-button mode-button`}
          data-mode={mode}
          aria-label={t('approval mode')}
          title={MODE_TEXT[mode].detail()}
          onMouseDown={(event) => event.preventDefault()}
        >
          <Icon size={13} className={BASE.icon} aria-hidden />
          {MODE_TEXT[mode].label()}
          <ChevronDown size={11} className={BASE.icon} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${menuClass()} composer-menu mode-menu${side === 'bottom' ? ' home-menu' : ''}`}
          side={side}
          // Home menus always open downward and scroll within the room below;
          // flipping would cover the composer they belong to.
          avoidCollisions={side !== 'bottom'}
          collisionPadding={8}
          align="start"
          sideOffset={7}
          onCloseAutoFocus={closeMenu(onCloseFocus)}
        >
          <DropdownMenu.RadioGroup value={mode}>
            {MODES.map((item) => {
              const ItemIcon = MODE_TEXT[item].icon;
              return (
                <DropdownMenu.RadioItem
                  key={item}
                  value={item}
                  className={menuItemClass({ tall: true })}
                  data-mode={item}
                  onSelect={() => onMode(item)}
                >
                  <ItemIcon size={14} className={BASE.icon} aria-hidden />
                  <span className={MENU_PARTS.text}>
                    <span className={MENU_PARTS.label}>
                      {MODE_TEXT[item].label()}
                    </span>
                    <span className={MENU_PARTS.desc}>
                      {MODE_TEXT[item].detail()}
                    </span>
                  </span>
                </DropdownMenu.RadioItem>
              );
            })}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

// How deep the model thinks, as the menu names the levels; the value stays the core's.
export const EFFORT_TEXT: Record<
  Effort,
  { label: () => string; detail: () => string }
> = {
  default: {
    label: () => t('default'),
    detail: () => t("the endpoint's usual depth"),
  },
  minimal: {
    label: () => t('minimal'),
    detail: () => t('shortest reasoning'),
  },
  low: {
    label: () => t('low'),
    detail: () => t('a little reasoning'),
  },
  medium: {
    label: () => t('medium'),
    detail: () => t('balanced, the usual default'),
  },
  high: {
    label: () => t('high'),
    detail: () => t('deeper reasoning for harder problems'),
  },
  xhigh: {
    label: () => t('very high'),
    detail: () => t('long reasoning, slower and uses more tokens'),
  },
  max: {
    label: () => t('maximum'),
    detail: () => t('the longest reasoning the endpoint allows'),
  },
};

/** The model of this session, chosen from the endpoint's models, as Claude's picker. */
export function ModelMenu({
  session,
  models,
  enabled,
  onModel,
  onManage,
  side = 'top',
  onCloseFocus,
}: {
  session: Session;
  models: Model[];
  enabled: string[];
  onModel: (id: string) => void;
  onManage: () => void;
} & MenuPlacement) {
  const shown = models.filter(
    (model) =>
      model.id !== 'not connected' &&
      (!enabled.length ||
        enabled.includes(model.id) ||
        model.id === session.model),
  );
  const { runtime, snapshot, perform } = useRuntime();
  const connection = connectionState(runtime.mode, snapshot);
  // A stopped runtime has no model to choose: the same place starts it again.
  if (connection === 'stopped' || connection === 'restarting')
    return (
      <button
        className={`${modelClass({ attention: true })} footbar-button attention`}
        disabled={connection === 'restarting' || !runtime.restartRuntime}
        onClick={() => void perform(() => runtime.restartRuntime!())}
      >
        <i
          className={`${MODEL_PARTS.dot} model-status`}
          data-state={connection}
          aria-hidden="true"
        />
        <span>
          {connection === 'restarting'
            ? t('runtime restarting…')
            : runtime.restartRuntime
              ? t('runtime stopped · restart')
              : t('runtime stopped')}
        </span>
      </button>
    );
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          className={`${modelClass()} footbar-button`}
          aria-label={t('model')}
          onMouseDown={(event) => event.preventDefault()}
        >
          <i
            className={`${MODEL_PARTS.dot} model-status`}
            data-state={connection}
            aria-hidden="true"
          />
          <span
            className={`${MODEL_PARTS.name} footbar-model`}
            title={session.model}
          >
            {session.model}
          </span>
          <ChevronDown size={11} className={BASE.icon} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${menuClass()} ${modelMenuClass()} composer-menu footbar-menu model-menu${side === 'bottom' ? ' home-menu' : ''}`}
          side={side}
          // Home menus always open downward and scroll within the room below;
          // flipping would cover the composer they belong to.
          avoidCollisions={side !== 'bottom'}
          collisionPadding={8}
          align="end"
          sideOffset={7}
          onCloseAutoFocus={closeMenu(onCloseFocus)}
        >
          {shown.map((model) => (
            <DropdownMenu.Item
              key={model.id}
              onSelect={() => onModel(model.id)}
            >
              {model.name ? (
                // Its service has a name for it: the name, the id beside it and what to know of it
                <>
                  <span className={MENU_PARTS.text}>
                    <span className={MENU_PARTS.label}>{model.name}</span>
                    {model.note && (
                      <span className={MENU_PARTS.desc}>
                        {modelNote(model.note)}
                      </span>
                    )}
                  </span>
                  <span className={MENU_PARTS.meta} title={model.id}>
                    {model.id}
                  </span>
                </>
              ) : (
                <span title={model.id}>{model.id}</span>
              )}
              {model.id === session.model && <Check size={13} />}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={onManage}>
            {t('manage models…')}
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** The thinking depth of this session. */
export function EffortMenu({
  session,
  levels = EFFORTS,
  onEffort,
  side = 'top',
  onCloseFocus,
}: {
  session: Session;
  levels?: Effort[];
  onEffort: (effort: Effort) => void;
} & MenuPlacement) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          className={`${modelClass()} footbar-button`}
          aria-label={t('thinking depth')}
          onMouseDown={(event) => event.preventDefault()}
        >
          {EFFORT_TEXT[session.effort]?.label() ?? session.effort}
          <ChevronDown size={11} className={BASE.icon} aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className={`${menuClass()} ${modelMenuClass({ effort: true })} composer-menu footbar-menu effort-menu${side === 'bottom' ? ' home-menu' : ''}`}
          side={side}
          // Home menus always open downward and scroll within the room below;
          // flipping would cover the composer they belong to.
          avoidCollisions={side !== 'bottom'}
          collisionPadding={8}
          align="end"
          sideOffset={7}
          onCloseAutoFocus={closeMenu(onCloseFocus)}
        >
          <DropdownMenu.RadioGroup value={session.effort}>
            {(['default', ...levels] as Effort[]).map((effort) => (
              <DropdownMenu.RadioItem
                key={effort}
                value={effort}
                className={menuItemClass({ tall: true })}
                // Named by the depth; the line under it describes it.
                aria-label={EFFORT_TEXT[effort].label()}
                aria-description={EFFORT_TEXT[effort].detail()}
                onSelect={() => onEffort(effort)}
              >
                <span className={MENU_PARTS.text}>
                  <span className={`${MENU_PARTS.label} ${MODEL_PARTS.level}`}>
                    {EFFORT_TEXT[effort].label()}
                  </span>
                  <span className={MENU_PARTS.desc}>
                    {EFFORT_TEXT[effort].detail()}
                  </span>
                </span>
              </DropdownMenu.RadioItem>
            ))}
          </DropdownMenu.RadioGroup>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

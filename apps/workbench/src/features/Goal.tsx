import { btnClass } from 'circle-design/components/button';
import { goalClass, GOAL_PARTS } from 'circle-design/components/goal';
import { OVERVIEW_PARTS } from 'circle-design/components/overview-panel';
import {
  controlClass,
  fieldClass,
  FIELD_PARTS,
} from 'circle-design/components/text-field';
import { BASE } from 'circle-design/base';
import {
  CircleAlert,
  CircleDot,
  Pause,
  Pencil,
  Play,
  RotateCw,
  Trash2,
} from 'lucide-react';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useRuntimeActions } from '../app/context';
import { FIELD, IconButton } from '../components/common';
import { useSeconds } from '../components/Elapsed';
import { Item, Menu } from '../components/SessionMenus';
import { t } from '../i18n';
import { duration } from '../../../../src/session_automation_text';
import {
  editArgs,
  editStanding,
  goalActions,
  goalMs,
  goalRef,
  loopWords,
  nextRun,
  pausedWhy,
  waitsFor,
  stoppedItself,
  timed,
  typed,
  type EditRefused,
  type GoalAction,
  type GoalEdit,
} from '../model/goal';
import { useOwnerState } from '../model/owner-state';
import type { GoalState, LoopState, Session } from '../model/types';

// The conversation's goal and its loops, in one of two places: a card of the overview, or a row
// above the message box while the overview is not drawn. App decides which, in the render that
// opens or closes the overview, and gives both the same GoalControls: what the goal offers, a
// request under way and what is being typed belong to the conversation, not to the place. How it
// looks in both is the design library's goal.

/** What has the keyboard in the card or the row, to find it again when that is drawn anew. */
interface GoalFocus {
  /** Its `data-goal-focus`. */
  key: string;
  /** A field or a button of a form: it goes with the form to the other place. */
  form?: boolean;
  selection?: [number, number];
  /** It is asked to have the keyboard now, as the field of a form that opens. */
  wanted?: boolean;
  /** The keyboard goes back to the message box. */
  leave?: boolean;
}
/** The card's body or the row, or a menu that the row opened. */
const INSIDE = `.${goalClass()}, [role="menu"]`;
interface GoalMemory {
  edits: GoalEdit[];
  /** A request is under way. */
  busy?: boolean;
}
const NOTHING: GoalMemory = { edits: [] };

export interface GoalControls {
  goal?: GoalState;
  goalUnreadable?: string;
  writable: boolean;
  loops: LoopState[];
  /** What may be done here now; nothing in a conversation that is only read. */
  actions: GoalAction[];
  busy: boolean;
  /** The edit of the goal shown, and edits whose goal went away while words were typed. */
  edit?: GoalEdit;
  left: GoalEdit[];
  run: (action: GoalAction) => void;
  clearUnreadable: () => void;
  type: (edit: GoalEdit, change: Pick<GoalEdit, 'text' | 'budget'>) => void;
  save: (edit: GoalEdit) => void;
  close: (edit: GoalEdit) => void;
  toDraft: (edit: GoalEdit) => void;
  focus: RefObject<GoalFocus | undefined>;
}
/** Whether there is anything for the card or the row. */
export const showsGoal = ({
  goal,
  goalUnreadable,
  loops,
  left,
}: GoalControls): boolean =>
  !!goal || !!goalUnreadable || loops.length > 0 || left.length > 0;

/**
 * The goal of the conversation on screen, for the card and the row. `lost`: what had the keyboard
 * there is gone and nothing of the goal takes it.
 */
export function useGoal(session: Session, lost: () => void): GoalControls {
  const { runtime, perform } = useRuntimeActions();
  const [memory, remember] = useOwnerState(session.id, NOTHING);
  const sending = useRef(new Set<string>());
  const focus = useRef<GoalFocus>(undefined);
  const { goal, goalUnreadable, loops = [] } = session;
  const writable =
    !session.archivedAt &&
    session.lifecycle !== 'deleting' &&
    !session.occupied;
  // A form that nobody typed in closes with the goal it was for, and when that goes on
  const edits = memory.edits.filter(
    (edit) => editStanding(edit, goal) === 'open' || typed(edit),
  );
  const stale = edits.length < memory.edits.length;
  useEffect(() => {
    if (stale) remember((now) => ({ ...now, edits }));
  }, [stale]);
  const put = (edit: GoalEdit, next?: GoalEdit) =>
    remember((now) => ({
      ...now,
      edits: now.edits.flatMap((one) =>
        one.of.id !== edit.of.id ? [one] : next ? [next] : [],
      ),
    }));
  // One request at a time: a second press while it is under way does nothing
  const send = (args: string, edit?: GoalEdit) => {
    if (!goal || sending.current.has(session.id)) return;
    sending.current.add(session.id);
    remember((now) => ({ ...now, busy: true }));
    perform(async () => {
      try {
        const { notice, automationNotice } = await runtime.command(
          'goal',
          args,
          session.id,
          goalRef(goal),
        );
        // Said by its line in the conversation. The card or the row shows what became of the
        // goal, so no toast says it a third time
        if (notice) runtime.appendNotice(session.id, notice, automationNotice);
        if (edit) saved(edit);
      } catch (error) {
        if (!edit) throw error;
        // Said in the form, beside the words it is about, and not in the conversation as well
        runtime.dismissActionError?.(session.id);
        put(edit, {
          ...edit,
          error: {
            words: error instanceof Error ? error.message : t('action failed'),
          },
        });
      } finally {
        sending.current.delete(session.id);
        remember((now) => ({ ...now, busy: false }));
      }
    });
  };
  const saved = (edit: GoalEdit) => {
    const now = runtime
      .getSnapshot()
      .sessions.find((row) => row.id === session.id)?.goal;
    // Raised, and spent all the same: resuming is still refused, so the form stays
    if (edit.budget !== undefined && now?.outOfBudget)
      return put(edit, {
        of: goalRef(now),
        budget: edit.budget,
        error: {
          words: t('the goal has used that many tokens already'),
          field: 'budget',
        },
      });
    if (focus.current?.form) focus.current = { key: 'main', wanted: true };
    put(edit);
  };
  const lostNow = useRef(lost);
  lostNow.current = lost;
  // After the card and the row had their turn (useGoalPlace): what had the keyboard is gone
  useLayoutEffect(() => {
    const at = focus.current;
    if (!at) return;
    const active = document.activeElement;
    if (!at.leave && active && active !== document.body) {
      if (!active.closest(INSIDE)) focus.current = undefined;
      return;
    }
    focus.current = undefined;
    lostNow.current();
  });
  return {
    goal,
    goalUnreadable,
    writable,
    loops,
    actions: goal && writable ? goalActions(goal) : [],
    busy: memory.busy === true,
    ...(writable
      ? {
          edit: edits.find((edit) => edit.of.id === goal?.id),
          left: edits.filter((edit) => edit.of.id !== goal?.id),
        }
      : { left: [] }),
    clearUnreadable: () => {
      if (!goalUnreadable || !writable || sending.current.has(session.id))
        return;
      sending.current.add(session.id);
      remember((now) => ({ ...now, busy: true }));
      perform(async () => {
        try {
          const { notice, automationNotice } = await runtime.command(
            'goal',
            'clear',
            session.id,
          );
          if (notice)
            runtime.appendNotice(session.id, notice, automationNotice);
        } finally {
          sending.current.delete(session.id);
          remember((now) => ({ ...now, busy: false }));
        }
      });
    },
    run: (action) => {
      if (!goal) return;
      if (action !== 'edit' && action !== 'raise') return send(action);
      focus.current = {
        key: `${goal.id}:${action === 'raise' ? 'budget' : 'text'}`,
        wanted: true,
      };
      remember((now) => ({
        ...now,
        edits: [
          ...now.edits.filter((edit) => edit.of.id !== goal.id),
          { of: goalRef(goal) },
        ],
      }));
    },
    type: (edit, change) => put(edit, { ...edit, ...change, error: undefined }),
    save: (edit) => {
      if (!goal) return;
      let args: string;
      try {
        args = editArgs(edit, goal);
      } catch (error) {
        const { message, field } = error as EditRefused;
        put(edit, { ...edit, error: { words: message, field } });
        return;
      }
      if (args) send(args, edit);
      else saved(edit);
    },
    close: (edit) => {
      if (focus.current?.form) focus.current = { key: 'edit', wanted: true };
      put(edit);
    },
    toDraft: (edit) => {
      const now = runtime
        .getSnapshot()
        .sessions.find((row) => row.id === session.id);
      runtime.updateSessionView(session.id, {
        draft: [now?.draft, edit.text].filter(Boolean).join('\n'),
      });
      focus.current = { key: '', leave: true };
      put(edit);
    },
    focus,
  };
}

/**
 * Keeps the keyboard where it was in the card or the row, through a button that another one takes
 * the place of, a form that opens or closes, and a form that goes to the other place.
 */
function useGoalPlace({ focus }: GoalControls, place: 'card' | 'row') {
  const box = useRef<HTMLDivElement>(null);
  const settled = useRef(false);
  const pressed = useRef<EventTarget>(undefined);
  useLayoutEffect(() => {
    const at = focus.current;
    const first = !settled.current;
    settled.current = true;
    if (!at || at.leave || !box.current) return;
    if (!at.wanted) {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      // Only a form goes from one place to the other. A button there is another button
      if (first && !at.form) return;
    }
    const find = (key: string) =>
      box.current!.querySelector<HTMLElement>(
        `[data-goal-focus="${CSS.escape(key)}"]`,
      );
    const target = find(at.key) ?? find('main');
    if (!target) return;
    target.focus({ preventScroll: true });
    if (at.selection && target instanceof HTMLTextAreaElement)
      target.setSelectionRange(...at.selection);
    else if (target instanceof HTMLTextAreaElement)
      target.setSelectionRange(target.value.length, target.value.length);
    else if (target instanceof HTMLInputElement && at.wanted) target.select();
  });
  return {
    ref: box,
    className: goalClass({ above: place === 'row' }),
    // A key held down acts once, where it went down. Its repeats would press the button that took
    // the place of the one pressed, such as resume after pause or save, choose what a menu that
    // just opened has first, or stop the turn after esc closed a form. Only a text that enter or
    // space was pressed in goes on taking it.
    onKeyDownCapture: (event: KeyboardEvent<HTMLElement>) => {
      const { key, target } = event;
      if (!event.repeat) pressed.current = target;
      if (!event.repeat || !['Enter', ' ', 'Escape'].includes(key)) return;
      if (
        key !== 'Escape' &&
        target === pressed.current &&
        target instanceof HTMLTextAreaElement
      )
        return;
      event.preventDefault();
      event.stopPropagation();
    },
    // React hears of no focus while it takes elements away, so what was removed is still known here
    onFocus: ({ target }: FocusEvent<HTMLElement>) => {
      focus.current = {
        key:
          target.closest<HTMLElement>('[data-goal-focus]')?.dataset.goalFocus ??
          '',
        form: !!target.closest('form'),
      };
    },
    onBlur: ({ target, relatedTarget }: FocusEvent<HTMLElement>) => {
      // The window lost the keyboard, not this; or a window that got narrow hides the card's
      // column at once, and the row is drawn after that
      if (
        document.activeElement === target ||
        !target.checkVisibility({ visibilityProperty: true })
      )
        return;
      if (!(relatedTarget as Element | null)?.closest(INSIDE))
        focus.current = undefined;
    },
  };
}

/** How long the goal has been active, counted here once a second while it is. */
function GoalClock({ goal }: { goal: GoalState }) {
  const ms = goalMs(goal, Date.now());
  useSeconds(goal.status === 'active' ? ms : undefined);
  if (!timed(goal)) return null;
  return (
    <span className={BASE.num} data-testid="goal-clock">
      {duration(ms, t)}
    </span>
  );
}
/** How many loops there are and when the next one runs, said anew when that time has come. */
function LoopWords({ loops }: { loops: LoopState[] }) {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  const next = nextRun(loops, now);
  useEffect(() => {
    if (next === undefined) return;
    const wait = Math.min(next - Date.now() + 10, 2_147_483_647);
    const timer = setTimeout(tick, wait);
    return () => clearTimeout(timer);
  }, [next]);
  return <>{loopWords(loops, now)}</>;
}
/** The state and the time of the goal, or the loops, at the right end of the card's head. */
export function GoalSummary({ goal, goalUnreadable, loops }: GoalControls) {
  if (goal)
    return (
      <span>
        {goal.status === 'active'
          ? t('active', undefined, 'goal')
          : t('paused')}
        {timed(goal) && ' · '}
        <GoalClock goal={goal} />
      </span>
    );
  if (goalUnreadable) return <span>{t('unreadable')}</span>;
  return loops.length ? (
    <span>
      <LoopWords loops={loops} />
    </span>
  ) : null;
}

/** What a button does, once: the second click of a double one could land on what took its place, such as resume on pause. */
const once =
  (action: () => void) =>
  ({ detail }: { detail: number }) => {
    if (detail < 2) action();
  };
/** A small button of the card or a form. While a request runs it does nothing, and it keeps the keyboard. */
function GoalButton({
  controls,
  onPress,
  focus,
  submit,
  children,
}: {
  controls: GoalControls;
  onPress?: () => void;
  focus?: string;
  submit?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type={submit ? 'submit' : 'button'}
      className={btnClass({ size: 'xs' })}
      data-goal-focus={focus}
      aria-disabled={controls.busy || undefined}
      onClick={onPress && once(() => (controls.busy ? undefined : onPress()))}
    >
      {children}
    </button>
  );
}
function actionWord(action: GoalAction): string {
  switch (action) {
    case 'pause':
      return t('pause');
    case 'resume':
      return t('resume');
    case 'raise':
      return t('raise budget…');
    case 'edit':
      return t('edit', undefined, 'goal');
    case 'clear':
      return t('clear');
  }
}

/** A text of the person's or an error: a few lines, and all of it on request. */
function LongText({ text, part }: { text: string; part: 'text' | 'note' }) {
  const box = useRef<HTMLParagraphElement>(null);
  const [whole, setWhole] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node || whole) return;
    const measure = () => setLong(node.scrollHeight > node.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [text, whole]);
  return (
    <>
      <p ref={box} className={`${GOAL_PARTS[part]}${whole ? ' is-whole' : ''}`}>
        {text}
      </p>
      {long && (
        <button
          type="button"
          className={`${OVERVIEW_PARTS.more} overview-more`}
          aria-expanded={whole}
          onClick={() => setWhole((on) => !on)}
        >
          {whole ? t('show less') : t('show more')}
        </button>
      )}
    </>
  );
}

/** The goal's text and budget, as a queued message is edited in its panel. */
function GoalForm({
  controls,
  edit,
}: {
  controls: GoalControls;
  edit: GoalEdit;
}) {
  const { goal, busy, focus } = controls;
  const text = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(
    () => () => {
      // It is taken away: the caret goes with the words, should they be drawn in the other place
      const field = text.current;
      const at = focus.current;
      if (field && at && at.key === field.dataset.goalFocus)
        at.selection = [field.selectionStart, field.selectionEnd];
    },
    [],
  );
  const standing = editStanding(edit, goal);
  const now = standing === 'apart' ? edit.of : goal!;
  const budget =
    edit.budget !== undefined ||
    (standing !== 'apart' && now.budget !== undefined);
  const key = (field: string) => `${edit.of.id}:${field}`;
  const why = useId();
  const wrong = (field: 'text' | 'budget') =>
    edit.error?.field === field && {
      'aria-invalid': true,
      'aria-describedby': why,
    };
  return (
    <form
      className={GOAL_PARTS.form}
      aria-label={t('edit goal')}
      // What is wrong is said here, in the window's language, and not in the browser's bubble
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && (standing === 'open' || standing === 'changed'))
          controls.save(edit);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        // Never the window's too, where esc stops a turn: neither the one that closes the form
        // nor the one with which an input method drops what is being composed
        event.stopPropagation();
        if (event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (!busy) controls.close(edit);
      }}
    >
      {/* With little room above the message box this scrolls, and never the error or the buttons */}
      <div className={GOAL_PARTS.fields}>
        {standing === 'apart' ? (
          <p className={GOAL_PARTS.note} role="status">
            {goal
              ? t('another goal took its place; your edit is preserved')
              : t('the goal is gone; your edit is preserved')}
          </p>
        ) : standing === 'active' ? (
          <p className={GOAL_PARTS.note} role="status">
            {t('the goal is active again; pause it to save your edit')}
          </p>
        ) : (
          standing === 'changed' && (
            <div role="status">
              <LongText
                part="note"
                text={[
                  t('the goal was changed meanwhile'),
                  ...(now.objective === edit.of.objective
                    ? []
                    : [now.objective]),
                  ...(now.budget === edit.of.budget
                    ? []
                    : [`${t('token budget')} ${now.budget ?? t('none')}`]),
                ].join(' · ')}
              />
            </div>
          )
        )}
        <textarea
          ref={text}
          className={controlClass({ block: true, grow: true })}
          data-goal-focus={key('text')}
          aria-label={t('goal')}
          {...wrong('text')}
          readOnly={busy}
          value={edit.text ?? now.objective}
          onChange={(event) =>
            controls.type(edit, { text: event.target.value })
          }
        />
        {budget && (
          <label className={fieldClass({ short: true })}>
            <span className={FIELD_PARTS.label}>{t('token budget')}</span>
            <input
              type="number"
              min={1}
              step={1}
              className={FIELD}
              data-goal-focus={key('budget')}
              {...wrong('budget')}
              readOnly={busy}
              value={edit.budget ?? String(now.budget ?? '')}
              // Scrolling the card over the field must not count it up or down
              onWheel={(event) => event.currentTarget.blur()}
              onChange={(event) =>
                controls.type(edit, { budget: event.target.value })
              }
            />
          </label>
        )}
      </div>
      {edit.error && (
        <p id={why} className={FIELD_PARTS.error} role="alert">
          <CircleAlert size={13} className={BASE.icon} aria-hidden />
          {edit.error.words}
        </p>
      )}
      <div className={BASE.actions}>
        {standing === 'apart' ? (
          edit.text !== undefined && (
            <GoalButton
              controls={controls}
              focus={key('main')}
              onPress={() => controls.toDraft(edit)}
            >
              {t('return edit to draft')}
            </GoalButton>
          )
        ) : standing === 'active' ? (
          <GoalButton
            controls={controls}
            focus={key('main')}
            onPress={() => controls.run('pause')}
          >
            {t('pause')}
          </GoalButton>
        ) : (
          <GoalButton controls={controls} focus={key('main')} submit>
            {t('save')}
          </GoalButton>
        )}
        <GoalButton
          controls={controls}
          focus={key('close')}
          onPress={() => controls.close(edit)}
        >
          {standing === 'apart' ? t('dismiss') : t('cancel')}
        </GoalButton>
      </div>
    </form>
  );
}

/** The body of the overview's card: the goal with its buttons or its form, then the loops. */
export function GoalBody({ controls }: { controls: GoalControls }) {
  const { goal, goalUnreadable, writable, loops, edit, left, actions } =
    controls;
  const place = useGoalPlace(controls, 'card');
  return (
    <div {...place}>
      {!goal && goalUnreadable && (
        <div className={GOAL_PARTS.about}>
          <LongText
            key={goalUnreadable}
            part="note"
            text={`${t('goal unreadable')} · ${goalUnreadable}`}
          />
          {writable && (
            <div className={BASE.actions}>
              <GoalButton
                focus="main"
                controls={controls}
                onPress={controls.clearUnreadable}
              >
                {t('clear')}
              </GoalButton>
            </div>
          )}
        </div>
      )}
      {goal &&
        (edit ? (
          <GoalForm key={goal.id} controls={controls} edit={edit} />
        ) : (
          <div key={goal.id} className={GOAL_PARTS.about}>
            <LongText key={goal.objective} part="text" text={goal.objective} />
            {goal.pause && (
              <LongText
                key={goal.pause.reason}
                part="note"
                text={pausedWhy(goal)}
              />
            )}
            {goal.waits && <p className={GOAL_PARTS.note}>{waitsFor(goal)}</p>}
            {actions.length > 0 && (
              <div className={BASE.actions}>
                {actions.map((action, index) => (
                  // The first is one button whose word changes, so the keyboard stays on it
                  <GoalButton
                    key={index ? action : 'main'}
                    focus={index ? action : 'main'}
                    controls={controls}
                    onPress={() => controls.run(action)}
                  >
                    {actionWord(action)}
                  </GoalButton>
                ))}
              </div>
            )}
          </div>
        ))}
      {left.map((one) => (
        <GoalForm key={one.of.id} controls={controls} edit={one} />
      ))}
      {loops.length > 0 &&
        (goal || left.length > 0 ? (
          <div className={OVERVIEW_PARTS.row}>
            <RotateCw size={16} className={BASE.icon} aria-hidden />
            <span className={OVERVIEW_PARTS.name}>
              <LoopWords loops={loops} />
            </span>
          </div>
        ) : (
          <div className={GOAL_PARTS.list}>
            {loops.map((loop) => (
              <div
                key={loop.id}
                className={OVERVIEW_PARTS.row}
                title={loop.prompt}
              >
                <RotateCw size={16} className={BASE.icon} aria-hidden />
                <span className={OVERVIEW_PARTS.name}>{loop.prompt}</span>
              </div>
            ))}
          </div>
        ))}
    </div>
  );
}

/** The row above the message box, while the overview is not drawn. */
export function GoalRow({ controls }: { controls: GoalControls }) {
  const { goal, goalUnreadable, writable, loops, edit, left, actions, busy } =
    controls;
  const place = useGoalPlace(controls, 'row');
  if (!showsGoal(controls)) return null;
  const [main, ...others] = actions;
  const Glyph = main === 'pause' ? Pause : Play;
  const why = !goal
    ? ''
    : stoppedItself(goal)
      ? pausedWhy(goal)
      : waitsFor(goal);
  return (
    <div {...place}>
      {left.map((one) => (
        <section
          key={one.of.id}
          className={GOAL_PARTS.panel}
          aria-label={t('goal')}
        >
          <GoalForm controls={controls} edit={one} />
        </section>
      ))}
      {edit ? (
        <section key="form" className={GOAL_PARTS.panel} aria-label={t('goal')}>
          <GoalForm controls={controls} edit={edit} />
        </section>
      ) : goal ? (
        <section
          key="line"
          className={GOAL_PARTS.line}
          aria-label={t('goal')}
          data-state={goal.status}
          title={goal.objective}
        >
          <CircleDot
            size={14}
            className={`${BASE.icon} ${GOAL_PARTS.mark}`}
            aria-hidden
          />
          <strong className={GOAL_PARTS.state}>
            {goal.status === 'active' ? t('goal active') : t('goal paused')}
          </strong>
          <span className={GOAL_PARTS.time}>
            <GoalClock goal={goal} />
          </span>
          <span className={GOAL_PARTS.title} aria-hidden>
            {goal.title || goal.objective}
          </span>
          <span className={BASE.visuallyHidden}>{goal.objective}</span>
          {why && (
            <span className={GOAL_PARTS.why} title={why}>
              {why}
            </span>
          )}
          <span className={GOAL_PARTS.loops}>
            {loops.length > 0 && (
              <span>
                <RotateCw size={12} className={BASE.icon} aria-hidden />
                <LoopWords loops={loops} />
              </span>
            )}
          </span>
          {main === 'raise' ? (
            <GoalButton
              controls={controls}
              focus="main"
              onPress={() => controls.run(main)}
            >
              {actionWord(main)}
            </GoalButton>
          ) : (
            main && (
              <IconButton
                label={main === 'pause' ? t('pause goal') : t('resume goal')}
                data-goal-focus="main"
                aria-disabled={busy || undefined}
                onClick={once(() => controls.run(main))}
              >
                <Glyph
                  size={14}
                  className={`${BASE.icon} ${GOAL_PARTS.glyph}`}
                  aria-hidden
                />
              </IconButton>
            )
          )}
          {others.length > 0 && (
            <Menu side="top" label={t('goal actions')}>
              {others.map((action) => (
                <Item
                  key={action}
                  icon={action === 'edit' ? Pencil : Trash2}
                  label={actionWord(action)}
                  disabled={busy}
                  onSelect={() => controls.run(action)}
                />
              ))}
            </Menu>
          )}
        </section>
      ) : goalUnreadable ? (
        <section
          key="unreadable"
          className={GOAL_PARTS.line}
          aria-label={t('goal')}
          data-state="unreadable"
          title={goalUnreadable}
        >
          <CircleAlert
            size={14}
            className={`${BASE.icon} ${GOAL_PARTS.mark}`}
            aria-hidden
          />
          <strong className={GOAL_PARTS.state}>{t('goal unreadable')}</strong>
          <span className={GOAL_PARTS.why} title={goalUnreadable}>
            {goalUnreadable}
          </span>
          {writable && (
            <GoalButton
              controls={controls}
              focus="main"
              onPress={controls.clearUnreadable}
            >
              {t('clear')}
            </GoalButton>
          )}
        </section>
      ) : (
        loops.length > 0 && (
          <section
            key="loops"
            className={GOAL_PARTS.line}
            aria-label={t('loops')}
            title={loops.map((loop) => loop.prompt).join('\n')}
          >
            <RotateCw size={14} className={BASE.icon} aria-hidden />
            <span className={GOAL_PARTS.time}>
              <LoopWords loops={loops} />
            </span>
          </section>
        )
      )}
    </div>
  );
}

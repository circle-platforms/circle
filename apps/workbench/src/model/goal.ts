import {
  clockTime,
  pauseReason,
  waitWords,
} from '../../../../src/session_automation_text';
import {
  AutomationRefused,
  checkObjective,
  parseGoalCommand,
  pausedItself,
} from '../../../../src/session_goal';
import { t, tn } from '../i18n';
import type { GoalState, LoopState } from './types';

// What the goal's card in the overview and its row above the message box have in common: which
// actions a goal offers now, what an edit of it sends, and the words for it. Features draw it.

/** `raise` opens the edit at the budget: resuming is refused until that is higher. */
export type GoalAction = 'pause' | 'resume' | 'raise' | 'edit' | 'clear';
/** What a goal offers as it is now, the one that moves it on first. Only a paused one is changed. */
export function goalActions(
  goal: Pick<GoalState, 'status' | 'outOfBudget'>,
): GoalAction[] {
  return goal.status === 'active'
    ? ['pause', 'clear']
    : [goal.outOfBudget ? 'raise' : 'resume', 'edit', 'clear'];
}
export type GoalRef = Pick<GoalState, 'id' | 'objective' | 'budget'>;
export const goalRef = ({ id, objective, budget }: GoalState): GoalRef => ({
  id,
  objective,
  ...(budget === undefined ? {} : { budget }),
});

/** An edit under way. A field that was not typed in follows the goal. */
export interface GoalEdit {
  /** The goal as it was when the form opened. */
  of: GoalRef;
  text?: string;
  budget?: string;
  /** Why it was not saved, and the field that is wrong when it is one of them. */
  error?: { words: string; field?: GoalField };
}
type GoalField = 'text' | 'budget';
/** An edit that cannot be saved as it was typed. */
export class EditRefused extends AutomationRefused {
  constructor(
    message: string,
    readonly field: GoalField,
  ) {
    super(message);
  }
}
const newText = ({ of, text }: GoalEdit) =>
  text !== undefined && text.trim() !== of.objective;
const newBudget = ({ of, budget }: GoalEdit) =>
  budget !== undefined && budget.trim() !== String(of.budget ?? '');
/** Something was typed that the goal did not have. */
export const typed = (edit: GoalEdit): boolean =>
  newText(edit) || newBudget(edit);
/**
 * How an edit stands to the goal of the conversation: it can be saved (`open`), also over a
 * change made elsewhere, which the form shows (`changed`); the goal is active again and has to
 * be paused first (`active`); or its goal is gone or another one is there (`apart`).
 */
export function editStanding(
  edit: GoalEdit,
  goal: GoalState | undefined,
): 'open' | 'changed' | 'active' | 'apart' {
  if (!goal || goal.id !== edit.of.id) return 'apart';
  if (goal.status === 'active') return 'active';
  return (newText(edit) && goal.objective !== edit.of.objective) ||
    (newBudget(edit) && goal.budget !== edit.of.budget)
    ? 'changed'
    : 'open';
}
/**
 * What follows `/goal` to save an edit: only what was typed and differs from the goal now, or ''
 * for nothing. A text or a budget that cannot be is refused here (`EditRefused`).
 */
export function editArgs(edit: GoalEdit, goal: GoalRef): string {
  const args = ['edit'];
  if (newBudget(edit)) {
    const budget = Number(edit.budget);
    if (
      !/^\d+$/.test(edit.budget!.trim()) ||
      !Number.isSafeInteger(budget) ||
      budget < 1
    )
      throw new EditRefused(
        t('a budget is a whole number of tokens'),
        'budget',
      );
    if (budget !== goal.budget) args.push('--budget', String(budget));
  }
  if (newText(edit)) {
    const text = edit.text!.trim();
    if (!text) throw new EditRefused(t('a goal cannot be empty'), 'text');
    try {
      checkObjective(text);
    } catch (error) {
      throw new EditRefused(t((error as Error).message), 'text');
    }
    // After `--` a text that begins with a dash or an option is still text
    if (text !== goal.objective) args.push('--', text);
  }
  return args.length > 1 ? args.join(' ') : '';
}

/** How long a goal has been active, in milliseconds. */
export const goalMs = ({ since, ms = 0 }: GoalState, now: number): number =>
  since === undefined ? ms : Math.max(0, now - since);
/** Whether it is known how long: the record of a version before 1.28 has no time. */
export const timed = (goal: GoalState): boolean =>
  goal.status === 'active' || goalMs(goal, 0) >= 1000;
/** Why a goal is paused, in the words of the conversation. */
export const pausedWhy = ({ pause }: GoalState): string =>
  pause ? pauseReason(pause, t) : '';
/** Which background jobs an active goal waits for, and when it looks at them next. */
export const waitsFor = ({ waits }: GoalState): string =>
  waits ? waitWords(waits, t) : '';
/** Whether what follows `/goal` holds words of the person's: a text or a budget, also one that is not understood. */
export function holdsWords(args: string): boolean {
  try {
    return ['set', 'edit'].includes(parseGoalCommand(args).do);
  } catch {
    return true;
  }
}
/** One line says no more of a pause that the person made. */
export const stoppedItself = ({ pause }: GoalState): boolean =>
  pausedItself(pause);
/** When the next of the loops runs. None while all of them run or are due. */
export function nextRun(
  loops: readonly LoopState[],
  now: number,
): number | undefined {
  const next = loops.map((loop) => loop.next).filter((at) => at > now);
  return next.length ? Math.min(...next) : undefined;
}
/** `loop active · next 15:52` / `2 loops active · next 15:52` */
export function loopWords(loops: readonly LoopState[], now: number): string {
  const next = nextRun(loops, now);
  return [
    tn(loops.length, 'loop active', '{n} loops active'),
    next === undefined
      ? t('due now')
      : t('next {time}', { time: clockTime(next, now) }),
  ].join(' · ');
}

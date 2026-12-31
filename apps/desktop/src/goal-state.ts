import type { AutomationView } from '../../../src/session_automation.js';
import { PAUSE_REASONS } from '../../../src/session_goal.js';
import type { Session } from '../../workbench/src/model/types';

type Shown = Pick<Session, 'goal' | 'goalUnreadable' | 'loops'>;

/**
 * What the window shows of a conversation's goal and loops. An active goal comes with the time its
 * clock counts from, not with the time so far: the window counts, and nothing is sent for it. With
 * it comes the time that is saved (`savedMs`), for when the runtime stops.
 */
export function goalAndLoops(
  view: AutomationView,
  savedMs = 0,
  now = Date.now(),
): Shown {
  const { goal, unreadableGoal, loops } = view;
  return {
    ...(goal
      ? {
          goal: {
            id: goal.id,
            objective: goal.objective,
            title: goal.title,
            status: goal.status,
            ...(goal.pause
              ? { pause: { by: goal.pause.by, reason: goal.pause.reason } }
              : {}),
            ...(goal.budget === undefined ? {} : { budget: goal.budget }),
            ...(goal.outOfBudget ? { outOfBudget: true as const } : {}),
            ...(goal.waits ? { waits: goal.waits } : {}),
            ...(goal.status === 'active'
              ? { since: now - goal.ms, ms: savedMs }
              : { ms: goal.ms }),
          },
        }
      : unreadableGoal
        ? { goalUnreadable: unreadableGoal }
        : {}),
    ...(loops.length
      ? { loops: loops.map(({ id, prompt, next }) => ({ id, prompt, next })) }
      : {}),
  };
}
/** The same once the runtime that drove them has ended, as asked or not: the loops ended with it, and the goal waits as the next runtime finds it, with the time that was saved. */
export function afterRuntime(shown: Shown, by: 'closed' | 'crashed'): Shown {
  const { goal, goalUnreadable } = shown;
  if (goal?.status !== 'active')
    return {
      goal,
      ...(goalUnreadable ? { goalUnreadable } : {}),
      loops: undefined,
    };
  const { since: _since, waits: _waits, ...rest } = goal;
  return {
    goal: {
      ...rest,
      status: 'paused',
      pause: { by, reason: PAUSE_REASONS[by] },
    },
    ...(goalUnreadable ? { goalUnreadable } : {}),
    loops: undefined,
  };
}
/** Whether a command that the card or the row sent is about the goal as it is now. */
export function meansGoal(goal: AutomationView['goal'], meant: unknown) {
  const { id, objective, budget } = (meant ?? {}) as Record<string, unknown>;
  return (
    goal !== undefined &&
    goal.id === id &&
    goal.objective === objective &&
    goal.budget === budget
  );
}

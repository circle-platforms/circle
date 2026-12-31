import type { Session } from './types';

type Work = Pick<Session, 'state' | 'compaction' | 'goal'>;
/** Whether a turn, a command of the person's or a compaction runs in the conversation. */
export const runs = ({ state, compaction }: Work): boolean =>
  state === 'waiting' || compaction?.status === 'running';
/** Whether an active goal is at work: a turn, a review, or waiting for background jobs. */
export const goalGoesOn = ({ goal }: Work): boolean =>
  goal?.status === 'active';
/** Whether a key belongs to an input method that composes, as Esc does that drops what it had. */
export const composes = ({
  isComposing,
  keyCode,
}: Pick<KeyboardEvent, 'isComposing' | 'keyCode'>): boolean =>
  isComposing || keyCode === 229;
/**
 * Whether a press of the key that stops a turn does so. One press does one thing: where it closed
 * a panel, find or a list, cleared the draft or belongs to an input method, that was all.
 */
export const stopsTurn = (
  event: Pick<KeyboardEvent, 'defaultPrevented' | 'isComposing' | 'keyCode'>,
  session: Work,
): boolean =>
  !event.defaultPrevented &&
  !composes(event) &&
  (runs(session) || goalGoesOn(session));
